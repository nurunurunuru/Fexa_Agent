const fs = require("fs");
const path = require("path");

const { ObjectId } = require("mongodb");
const { connectMongoDB, getDB } = require("./mongodb");

const billing = require("./billing");

const LEADS_COLLECTION = "agent_leads";

// প্রতি agent এ সর্বোচ্চ কয়টা lead রাখা হবে (Platinum = 1500 এর চেয়ে বেশি রাখতে হবে)।
const MAX_LEADS_PER_AGENT = parseInt(process.env.MAX_LEADS_PER_AGENT, 10) || 5000;

const LEADS_DIR = path.join(
  __dirname,
  "..",
  "data",
  "leads"
);

if (!fs.existsSync(LEADS_DIR)) {
  fs.mkdirSync(LEADS_DIR, { recursive: true });
}

async function initLeads() {
  await connectMongoDB();

  const collection = getDB().collection(LEADS_COLLECTION);

  await collection.createIndex({
    agentId: 1,
    timestamp: -1,
  });

  await collection.createIndex({
    agentId: 1,
    sessionId: 1,
  });

  // পুরোনো local lead files migrate করার চেষ্টা।
  const files = fs
    .readdirSync(LEADS_DIR)
    .filter((file) => file.endsWith(".json"));

  for (const file of files) {
    const filePath = path.join(LEADS_DIR, file);
    const agentId = path.basename(file, ".json");

    try {
      const oldLeads = JSON.parse(
        fs.readFileSync(filePath, "utf-8")
      );

      if (!Array.isArray(oldLeads) || oldLeads.length === 0) {
        continue;
      }

      const existingCount = await collection.countDocuments({
        agentId,
      });

      if (existingCount > 0) {
        continue;
      }

      const documents = oldLeads.slice(0, 500).map((lead) => ({
        agentId,
        name: lead.name || "",
        phone: lead.phone || "",
        email: lead.email || "",
        sessionId: lead.sessionId || "",
        transcript: Array.isArray(lead.transcript)
          ? lead.transcript
          : [],
        timestamp:
          lead.timestamp || new Date().toISOString(),
        ...(lead.updatedAt
          ? { updatedAt: lead.updatedAt }
          : {}),
      }));

      await collection.insertMany(documents);

      console.log(
        `✅ Migrated ${documents.length} leads for ${agentId}`
      );
    } catch (error) {
      console.error(
        `⚠️ Lead migration failed for ${agentId}:`,
        error.message
      );
    }
  }
}

async function addLead(agentId, lead) {
  const collection = getDB().collection(LEADS_COLLECTION);

  const transcript = Array.isArray(lead.transcript)
    ? lead.transcript
    : [];

  if (lead.sessionId) {
    const existing = await collection.findOne({
      agentId,
      sessionId: lead.sessionId,
    });

    if (existing) {
      await collection.updateOne(
        { _id: existing._id },
        {
          $push: {
            transcript: { $each: transcript },
          },
          $set: {
            updatedAt: new Date().toISOString(),
          },
        }
      );

      return;
    }
  }

  await collection.insertOne({
    agentId,
    name: lead.name || "",
    phone: lead.phone || "",
    email: lead.email || "",
    sessionId: lead.sessionId || "",
    transcript,
    timestamp: new Date().toISOString(),
  });

  // সর্বোচ্চ MAX_LEADS_PER_AGENT টি lead রাখা।
  const oldLeads = await collection
    .find({ agentId })
    .sort({ timestamp: -1 })
    .skip(MAX_LEADS_PER_AGENT)
    .project({ _id: 1 })
    .toArray();

  if (oldLeads.length > 0) {
    await collection.deleteMany({
      _id: {
        $in: oldLeads.map((leadItem) => leadItem._id),
      },
    });
  }

  // quota প্রায় শেষ হলে seller কে alert (background এ, lead save আটকাবে না)
  billing.checkAfterLead(agentId).catch(() => {});
}

async function getLeads(agentId) {
  const collection = getDB().collection(LEADS_COLLECTION);

  const documents = await collection
    .find({ agentId })
    .sort({ timestamp: -1 })
    .limit(MAX_LEADS_PER_AGENT)
    .toArray();

  // id: dashboard এ delete / summary র জন্য। deleted: মুছে ফেলা lead (শুধু গণনার জন্য রাখা)।
  return documents.map(({ _id, agentId: storedAgentId, ...lead }) => ({ id: String(_id), ...lead }));
}

/**
 * Lead "delete": ব্যক্তিগত তথ্য (নাম/ফোন/ইমেইল/chat) সম্পূর্ণ মুছে ফেলা হয়, কিন্তু খালি
 * একটা tombstone রেখে দেওয়া হয়। কারণ কেনা package এর lead গণনা (usage) যেন
 * delete করে ফিরিয়ে নেওয়া না যায়।
 */
async function deleteLeads(agentId, ids) {
  const objectIds = (Array.isArray(ids) ? ids : [])
    .filter((id) => /^[a-f0-9]{24}$/i.test(String(id)))
    .slice(0, 500)
    .map((id) => new ObjectId(String(id)));

  if (!objectIds.length) return 0;

  const result = await getDB().collection(LEADS_COLLECTION).updateMany(
    { agentId, _id: { $in: objectIds }, deleted: { $ne: true } },
    {
      $set: {
        deleted: true,
        deletedAt: new Date().toISOString(),
        name: "",
        phone: "",
        email: "",
        sessionId: "",
        transcript: [],
      },
      $unset: { crm: "" }, // note / status / follow-up ও মুছে যায়
    }
  );
  return result.modifiedCount || 0;
}

/* ---------- lead update (contact info + CRM: status, note, follow-up, read) ---------- */

const SOCIAL_NAME = /(facebook|instagram|manychat)/i; // Messenger lead চেনার জন্য ব্যবহৃত হয়

function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

function cleanText(v, max, keepNewlines) {
  let t = String(v == null ? "" : v);
  t = keepNewlines ? t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "") : t.replace(/[\u0000-\u001F]/g, " ");
  return t.trim().slice(0, max);
}

function sanitizePatch(patch) {
  if (!patch || typeof patch !== "object") throw badRequest("Nothing to update");
  const out = {};

  if (patch.name !== undefined) {
    const name = cleanText(patch.name, 120);
    if (SOCIAL_NAME.test(name)) throw badRequest("Please use a different name");
    out.name = name;
  }
  if (patch.phone !== undefined) {
    if (String(patch.phone == null ? "" : patch.phone).trim().length > 40) throw badRequest("Phone number is too long");
    const phone = cleanText(patch.phone, 40);
    if (!/^[0-9+\-\s().]*$/.test(phone)) throw badRequest("Phone number looks invalid");
    out.phone = phone;
  }
  if (patch.email !== undefined) {
    if (String(patch.email == null ? "" : patch.email).trim().length > 160) throw badRequest("Email is too long");
    const email = cleanText(patch.email, 160);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest("Email looks invalid");
    out.email = email;
  }
  if (patch.status !== undefined) {
    const st = String(patch.status || "");
    if (st && !/^[a-z0-9_-]{1,40}$/i.test(st)) throw badRequest("Invalid status");
    out["crm.status"] = st;
  }
  if (patch.note !== undefined) {
    out["crm.note"] = cleanText(patch.note, 5000, true);
  }
  if (patch.followUp !== undefined) {
    const f = String(patch.followUp || "");
    if (f) {
      const d = new Date(f + "T00:00:00Z");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || isNaN(d.getTime())) throw badRequest("Invalid follow-up date");
    }
    out["crm.followUp"] = f;
  }
  if (patch.read !== undefined) {
    if (patch.read === "read") out["crm.readAt"] = new Date().toISOString();
    else if (patch.read === "unread") out["crm.readAt"] = "1970-01-01T00:00:00.000Z";
    else throw badRequest("Invalid read state");
  }

  if (!Object.keys(out).length) throw badRequest("Nothing to update");
  return out;
}

async function updateLeads(agentId, ids, patch) {
  const set = sanitizePatch(patch);
  const objectIds = (Array.isArray(ids) ? ids : [])
    .filter((id) => /^[a-f0-9]{24}$/i.test(String(id)))
    .slice(0, 500)
    .map((id) => new ObjectId(String(id)));
  if (!objectIds.length) throw badRequest("No leads selected");

  const filter = { agentId, _id: { $in: objectIds }, deleted: { $ne: true } };
  // Messenger/Instagram lead এর নাম/ফোন/ইমেইল বদলানো যাবে না (নাম দিয়েই source চেনা হয়)
  if ("name" in set || "phone" in set || "email" in set) filter.name = { $not: SOCIAL_NAME };

  set["crm.updatedAt"] = new Date().toISOString();

  const result = await getDB().collection(LEADS_COLLECTION).updateMany(filter, { $set: set });
  return result.modifiedCount || 0;
}

module.exports = {
  initLeads,
  addLead,
  getLeads,
  deleteLeads,
  updateLeads,
  sanitizePatch,
};