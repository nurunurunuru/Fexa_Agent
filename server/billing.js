/**
 * Lead-quota billing (manual bKash / Nagad / Rocket verification).
 *
 * Model:
 *  - প্রতিটি agent এর একটা cumulative `quota` থাকে (কতগুলো lead দেখতে পারবে)।
 *  - Lead সবসময় save হয় (customer এর lead হারাবে না), কিন্তু quota ছাড়ালে
 *    সবচেয়ে নতুন lead গুলো "locked" থাকে (নাম/ফোন/ইমেইল/transcript লুকানো)।
 *  - Customer dashboard থেকে plan বেছে TrxID জমা দেয় -> request "pending"।
 *  - আপনি (super admin) যাচাই করে approve করলে quota বাড়ে, locked lead গুলো খুলে যায়।
 */

const crypto = require("crypto");
const { getDB } = require("./mongodb");

const LEADS_COLLECTION = "agent_leads";
const BILLING_COLLECTION = "agent_billing";
const PAYMENTS_COLLECTION = "agent_payments";

const PLANS = {
  basic: { id: "basic", name: "Basic", leads: 500, price: 500 },
  premium: { id: "premium", name: "Premium", leads: 1000, price: 1000 },
  platinum: { id: "platinum", name: "Platinum", leads: 1500, price: 1500 },
};

const CURRENCY = "BDT";

// নতুন agent কে কয়টা free lead দেখাবে। 0 দিলে free trial থাকবে না।
const parsedTrial = parseInt(process.env.TRIAL_LEADS, 10);
const TRIAL_LEADS = Number.isFinite(parsedTrial) && parsedTrial >= 0 ? parsedTrial : 10;

const METHODS = ["bkash", "nagad", "rocket"];

// Lead শেষ হলে agent বন্ধ হবে কিনা। টেস্টের সময় AUTO_SHUTOFF=false দিয়ে বন্ধ রাখা যায়।
const AUTO_SHUTOFF = String(process.env.AUTO_SHUTOFF || "true").toLowerCase() !== "false";

// প্রতিটি widget load / call এ DB hit এড়াতে ছোট cache
const activeCache = new Map(); // agentId -> { active, at }
const ACTIVE_TTL_MS = 15 * 1000;

function invalidate(agentId) {
  activeCache.delete(agentId);
}

/**
 * Agent চালু আছে কিনা: যতগুলো lead কেনা আছে (quota) তার চেয়ে কম lead পেলে চালু।
 * DB error হলে চালু ধরা হয় (সাময়িক সমস্যায় customer এর সার্ভিস যেন বন্ধ না হয়)।
 */
async function isAgentActive(agentId) {
  if (!AUTO_SHUTOFF || !agentId) return true;

  const hit = activeCache.get(agentId);
  if (hit && Date.now() - hit.at < ACTIVE_TTL_MS) return hit.active;

  try {
    const total = await getDB().collection(LEADS_COLLECTION).countDocuments({ agentId });
    const { quota } = await getQuota(agentId);
    const active = total < quota;
    activeCache.set(agentId, { active, at: Date.now() });
    return active;
  } catch (err) {
    console.error("[billing] active check failed:", err.message);
    return true;
  }
}

function payTo() {
  return {
    bkash: process.env.BKASH_NUMBER || "",
    nagad: process.env.NAGAD_NUMBER || "",
    rocket: process.env.ROCKET_NUMBER || "",
  };
}

function publicConfig() {
  return {
    currency: CURRENCY,
    plans: Object.values(PLANS),
    payTo: payTo(),
  };
}

let notifier = null;
function setNotifier(fn) {
  notifier = typeof fn === "function" ? fn : null;
}

async function initBilling() {
  const db = getDB();
  await db.collection(BILLING_COLLECTION).createIndex({ agentId: 1 }, { unique: true });
  await db.collection(PAYMENTS_COLLECTION).createIndex({ trxId: 1 }, { unique: true });
  await db.collection(PAYMENTS_COLLECTION).createIndex({ agentId: 1, createdAt: -1 });
  await db.collection(PAYMENTS_COLLECTION).createIndex({ id: 1 }, { unique: true });
}

/* ---------- quota math ---------- */

function alertLevel(remaining, quota) {
  if (remaining <= 0) return "exhausted";
  if (remaining <= Math.max(5, Math.ceil(quota * 0.05))) return "critical";
  if (remaining <= Math.ceil(quota * 0.2)) return "low";
  return "ok";
}

async function getQuota(agentId) {
  const doc = await getDB().collection(BILLING_COLLECTION).findOne({ agentId });
  return {
    doc,
    quota: doc && Number.isFinite(doc.quota) ? doc.quota : TRIAL_LEADS,
  };
}

async function summarize(agentId, totalLeads) {
  const { doc, quota } = await getQuota(agentId);
  const used = Math.min(totalLeads, quota);
  const remaining = Math.max(0, quota - totalLeads);
  return {
    quota,
    total: totalLeads,
    used,
    remaining,
    locked: Math.max(0, totalLeads - quota),
    planId: doc && doc.planId ? doc.planId : null,
    alert: alertLevel(quota - totalLeads, quota),
  };
}

/**
 * leadsNewestFirst: getLeads() এর output (নতুন আগে)।
 * পুরোনো lead গুলো আগে quota এর মধ্যে পড়ে; বাকি নতুন গুলো locked।
 * Locked lead এর কোনো ব্যক্তিগত তথ্য client এ পাঠানো হয় না।
 */
function applyLock(leadsNewestFirst, quota) {
  const n = leadsNewestFirst.length;
  return leadsNewestFirst.map((lead, idx) => {
    const rankFromOldest = n - 1 - idx;
    if (rankFromOldest < quota) return lead;
    return {
      locked: true,
      timestamp: lead.timestamp,
      name: "",
      phone: "",
      email: "",
      transcript: [],
    };
  });
}

/* ---------- alerts to the seller (Telegram) ---------- */

async function checkAfterLead(agentId) {
  invalidate(agentId); // নতুন lead এলে সাথে সাথে active/inactive আবার হিসাব হবে
  try {
    const db = getDB();
    const total = await db.collection(LEADS_COLLECTION).countDocuments({ agentId });
    const { quota } = await getQuota(agentId);
    const remaining = quota - total;
    const level = alertLevel(remaining, quota);
    if (level === "ok") return;

    try {
      await db.collection(BILLING_COLLECTION).updateOne(
        { agentId, alertsSent: { $ne: level } },
        { $addToSet: { alertsSent: level }, $setOnInsert: { quota } },
        { upsert: true }
      );
    } catch (err) {
      if (err && err.code === 11000) return; // এই level এর alert আগেই গেছে
      throw err;
    }

    if (notifier) {
      await notifier({ agentId, level, remaining: Math.max(0, remaining), quota, total });
    }
  } catch (err) {
    console.error("[billing] alert check failed:", err.message);
  }
}

/* ---------- payments (customer side) ---------- */

function cleanTrx(v) {
  return String(v || "").trim().toUpperCase();
}

async function createPayment(agentId, input) {
  const plan = PLANS[String(input.planId || "")];
  if (!plan) throw httpError(400, "Plan বেছে নিন।");

  const method = String(input.method || "").toLowerCase();
  if (!METHODS.includes(method)) throw httpError(400, "Payment method বেছে নিন।");

  const trxId = cleanTrx(input.trxId);
  if (!/^[A-Z0-9]{6,20}$/.test(trxId)) {
    throw httpError(400, "TrxID ঠিক নেই (৬–২০ অক্ষর/সংখ্যা হতে হবে)।");
  }

  const senderNumber = String(input.senderNumber || "").replace(/[\s-]/g, "");
  if (!/^(?:\+?88)?01[3-9]\d{8}$/.test(senderNumber)) {
    throw httpError(400, "যে নাম্বার থেকে টাকা পাঠিয়েছেন সেটা ঠিক নেই (যেমন 01XXXXXXXXX)।");
  }

  const col = getDB().collection(PAYMENTS_COLLECTION);

  const pendingCount = await col.countDocuments({ agentId, status: "pending" });
  if (pendingCount >= 3) {
    throw httpError(429, "আপনার ৩টি request এখনো যাচাই বাকি আছে। একটু অপেক্ষা করুন।");
  }

  const doc = {
    id: crypto.randomUUID(),
    agentId,
    planId: plan.id,
    planName: plan.name,
    leads: plan.leads,
    amount: plan.price,
    currency: CURRENCY,
    method,
    trxId,
    senderNumber,
    status: "pending",
    createdAt: new Date().toISOString(),
  };

  try {
    await col.insertOne(doc);
  } catch (err) {
    if (err && err.code === 11000) {
      throw httpError(409, "এই TrxID আগেই জমা দেওয়া হয়েছে।");
    }
    throw err;
  }
  return doc;
}

async function listPayments(agentId, limit = 10) {
  const docs = await getDB()
    .collection(PAYMENTS_COLLECTION)
    .find({ agentId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();
  // customer কে শুধু যা দরকার
  return docs.map((d) => ({
    id: d.id,
    planName: d.planName,
    leads: d.leads,
    amount: d.amount,
    method: d.method,
    trxId: d.trxId,
    status: d.status,
    createdAt: d.createdAt,
  }));
}

/* ---------- super admin ---------- */

async function overview() {
  const db = getDB();

  const agents = await db
    .collection("agents")
    .find({}, { projection: { agentId: 1, siteName: 1, websiteUrl: 1, _id: 0 } })
    .toArray();

  const counts = await db
    .collection(LEADS_COLLECTION)
    .aggregate([{ $group: { _id: "$agentId", n: { $sum: 1 } } }])
    .toArray();
  const countMap = new Map(counts.map((c) => [c._id, c.n]));

  const billingDocs = await db.collection(BILLING_COLLECTION).find({}).toArray();
  const billingMap = new Map(billingDocs.map((b) => [b.agentId, b]));

  const payments = await db
    .collection(PAYMENTS_COLLECTION)
    .find({})
    .sort({ createdAt: -1 })
    .limit(200)
    .toArray();

  const siteNames = new Map(agents.map((a) => [a.agentId, a.siteName || a.websiteUrl || a.agentId]));

  const rows = agents.map((a) => {
    const total = countMap.get(a.agentId) || 0;
    const b = billingMap.get(a.agentId);
    const quota = b && Number.isFinite(b.quota) ? b.quota : TRIAL_LEADS;
    return {
      agentId: a.agentId,
      siteName: a.siteName || a.websiteUrl || a.agentId,
      total,
      quota,
      remaining: Math.max(0, quota - total),
      locked: Math.max(0, total - quota),
      planId: b ? b.planId || null : null,
      alert: alertLevel(quota - total, quota),
    };
  });

  const order = { exhausted: 0, critical: 1, low: 2, ok: 3 };
  rows.sort((x, y) => order[x.alert] - order[y.alert] || y.total - x.total);

  return {
    agents: rows,
    payments: payments.map((p) => ({
      id: p.id,
      agentId: p.agentId,
      siteName: siteNames.get(p.agentId) || p.agentId,
      planName: p.planName,
      leads: p.leads,
      amount: p.amount,
      method: p.method,
      trxId: p.trxId,
      senderNumber: p.senderNumber,
      status: p.status,
      note: p.note || "",
      createdAt: p.createdAt,
      reviewedAt: p.reviewedAt || null,
    })),
    trialLeads: TRIAL_LEADS,
  };
}

async function approvePayment(id) {
  const db = getDB();
  // শুধু pending থাকলেই approve হবে -> দুইবার approve করে দুইবার quota যোগ হবে না
  const res = await db.collection(PAYMENTS_COLLECTION).findOneAndUpdate(
    { id, status: "pending" },
    { $set: { status: "approved", reviewedAt: new Date().toISOString() } },
    { returnDocument: "after" }
  );
  const payment = res && (res.value !== undefined ? res.value : res);
  if (!payment || !payment.id) throw httpError(404, "Pending request পাওয়া যায়নি (আগেই approve/reject হয়েছে?)।");

  await addQuota(payment.agentId, payment.leads, payment.planId);
  return payment;
}

async function rejectPayment(id, note) {
  const res = await getDB().collection(PAYMENTS_COLLECTION).findOneAndUpdate(
    { id, status: "pending" },
    {
      $set: {
        status: "rejected",
        note: String(note || "").slice(0, 200),
        reviewedAt: new Date().toISOString(),
      },
    },
    { returnDocument: "after" }
  );
  const payment = res && (res.value !== undefined ? res.value : res);
  if (!payment || !payment.id) throw httpError(404, "Pending request পাওয়া যায়নি।");
  return payment;
}

async function addQuota(agentId, leadsToAdd, planId) {
  invalidate(agentId); // payment approve হলেই agent আবার চালু
  const { quota } = await getQuota(agentId);
  // আগের quota (trial হলে TRIAL_LEADS) এর উপর যোগ হবে
  await getDB().collection(BILLING_COLLECTION).updateOne(
    { agentId },
    {
      $set: { quota: quota + leadsToAdd, alertsSent: [], updatedAt: new Date().toISOString(), ...(planId ? { planId } : {}) },
    },
    { upsert: true }
  );
}

async function grantLeads(agentId, n) {
  const count = parseInt(n, 10);
  if (!Number.isFinite(count) || count === 0 || Math.abs(count) > 100000) {
    throw httpError(400, "সংখ্যা ঠিক নেই।");
  }
  const agent = await getDB().collection("agents").findOne({ agentId }, { projection: { agentId: 1 } });
  if (!agent) throw httpError(404, "Agent পাওয়া যায়নি।");

  invalidate(agentId);
  const { quota } = await getQuota(agentId);
  const next = Math.max(0, quota + count);
  await getDB().collection(BILLING_COLLECTION).updateOne(
    { agentId },
    { $set: { quota: next, alertsSent: [], updatedAt: new Date().toISOString() } },
    { upsert: true }
  );
  return next;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

module.exports = {
  PLANS,
  publicConfig,
  initBilling,
  setNotifier,
  summarize,
  isAgentActive,
  AUTO_SHUTOFF,
  applyLock,
  checkAfterLead,
  createPayment,
  listPayments,
  overview,
  approvePayment,
  rejectPayment,
  grantLeads,
};
