// server/index.js
require("dotenv").config();

const express = require("express");
const http = require("http");
const path = require("path");
const { WebSocketServer } = require("ws");
const { v4: uuidv4 } = require("uuid");

const { crawlWebsite, chunkText } = require("./scraper");
const { embedBatch } = require("./embeddings");
const vectorStore = require("./vectorStore");
const { startBridge } = require("./liveSession");
const leads = require("./leads");
const billing = require("./billing");
const crm = require("./crm");
const crypto = require("crypto");
const messagingReply = require("./messagingReply");

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL =
  process.env.GEMINI_LIVE_MODEL || "gemini-3.1-flash-live-preview";
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim());

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

async function sendTelegramNotification(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;

  try {
    await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text,
          parse_mode: "HTML",
        }),
      }
    );
  } catch (err) {
    console.error("[telegram] notification পাঠাতে ব্যর্থ:", err.message);
  }
}

// Render/Vercel এর মতো proxy র পিছনে req.protocol "http" দেখায়; asol scheme নিতে x-forwarded-proto
function baseUrl(req) {
  const proto = String(req.get("x-forwarded-proto") || req.protocol || "http").split(",")[0].trim();
  return `${proto}://${req.get("host")}`;
}

function escapeHtml(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Lead quota প্রায় শেষ হলে আপনাকে Telegram এ reminder
billing.setNotifier(async ({ agentId, level, remaining, quota, total }) => {
  const store = vectorStore.loadStore(agentId);
  const name = escapeHtml((store && store.siteName) || agentId);
  const head =
    level === "exhausted"
      ? "🔴 <b>Lead quota শেষ — agent বন্ধ হয়ে গেছে</b>"
      : level === "critical"
      ? "🟠 <b>Lead quota প্রায় শেষ</b>"
      : "🟡 <b>Lead quota কমে আসছে</b>";
  await sendTelegramNotification(
    `${head}\nSite: ${name}\nব্যবহার: ${total}/${quota} · বাকি: ${remaining}\n\nCustomer কে purchase করতে মনে করিয়ে দিন।`
  );
});

if (!API_KEY) {
  console.warn("⚠️  GEMINI_API_KEY সেট করা নেই। .env ফাইলে সেট করুন।");
}

// --- CORS (widget.js এবং /api/train কে যেকোনো ক্লায়েন্ট ওয়েবসাইট থেকে কল করার অনুমতি) ---
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes("*") || (origin && ALLOWED_ORIGINS.includes(origin))) {
    res.header("Access-Control-Allow-Origin", origin || "*");
  }
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use("/widget.js", express.static(path.join(__dirname, "..", "public", "widget.js")));
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/", (_req, res) => {
  res.send("Realtime Voice Agent server running ✅");
});

/**
 * POST /api/train
 * body: { websiteUrl, siteName?, maxPages?, systemPrompt? }
 * -> নতুন agentId বানায়, ওয়েবসাইট ক্রল করে, chunk+embed করে vector store এ সেভ করে।
 * -> রেসপন্সে agentId + embed script স্নিপেট রিটার্ন করে।
 */
app.post("/api/train", async (req, res) => {
  try {
    if (!API_KEY) return res.status(500).json({ error: "Server GEMINI_API_KEY missing" });

    const body = req.body || {};

    // ---- আগের agent রিফ্রেশ (একই agentId, তাই ক্লায়েন্টের সাইটের embed snippet বদলাতে হয় না) ----
    // body: { agentId, adminKey }  (websiteUrl/phone/... না দিলে আগেরগুলোই থাকবে)
    let existing = null;

    if (body.agentId) {
      const wantedId = String(body.agentId);

      if (!/^[0-9a-fA-F-]{36}$/.test(wantedId)) {
        return res.status(400).json({ error: "agentId ঠিক নেই" });
      }

      existing = vectorStore.loadStore(wantedId);

      if (!existing) {
        return res.status(404).json({ error: "agent পাওয়া যায়নি" });
      }

      if (!body.adminKey || body.adminKey !== existing.adminKey) {
        return res.status(401).json({ error: "ভুল বা মিসিং adminKey" });
      }
    }

    const pick = (v, old, fallback = "") =>
      v !== undefined && v !== null && v !== "" ? v : (old ?? fallback);

    const websiteUrl = pick(body.websiteUrl, existing && existing.siteUrl);
    const phone = pick(body.phone, existing && existing.contactInfo && existing.contactInfo.phone);
    const email = pick(body.email, existing && existing.contactInfo && existing.contactInfo.email);
    const address = pick(body.address, existing && existing.contactInfo && existing.contactInfo.address);
    const siteName = pick(body.siteName, existing && existing.siteName);
    const representativeName = pick(body.representativeName, existing && existing.representativeName);
    const systemPrompt = pick(body.systemPrompt, existing && existing.systemPrompt);
    const { maxPages, maxDepth } = body;

    if (!websiteUrl) return res.status(400).json({ error: "websiteUrl আবশ্যক" });

    const agentId = existing ? existing.agentId : uuidv4();
    const adminKey = existing ? existing.adminKey : crypto.randomBytes(16).toString("hex");
    console.log(`[train] শুরু: ${websiteUrl} -> agentId ${agentId}${existing ? " (refresh)" : ""}`);

    // maxPages না দিলে scraper এর default (১০০ পেজ) ব্যবহার হবে
    const { pages } = await crawlWebsite(websiteUrl, { maxPages, maxDepth });
    if (!pages.length) {
      return res.status(422).json({ error: "কোনো কনটেন্ট বের করা গেল না, URL চেক করুন" });
    }

    const rawChunks = [];
    for (const page of pages) {
      const parts = chunkText(page.text);

      // ছোট পেজ (যেমন কয়েক লাইনের Contact পেজ) থেকে chunk না হলেও পেজটা রাখা হয়,
      // নইলে agent ওই পেজ চিনতে বা খুলে দিতে পারত না।
      if (parts.length === 0 && page.text && page.text.trim()) {
        parts.push(page.text.trim());
      }

      for (const text of parts) {
        rawChunks.push({ url: page.url, title: page.title, text });
      }
    }
    console.log(`[train] ${pages.length} পেজ থেকে ${rawChunks.length} chunk তৈরি হয়েছে, embedding শুরু...`);

    const embeddings = await embedBatch(
  API_KEY,
  rawChunks.map((c) => c.text),
  {
    batchSize: 50,
  }
);

    const chunks = rawChunks.map((c, i) => ({
      id: uuidv4(),
      url: c.url,
      title: c.title,
      text: c.text,
      embedding: embeddings[i],
    }));

    await vectorStore.saveStore(agentId, {
      agentId,
      siteName: siteName || new URL(websiteUrl).hostname,
      representativeName: representativeName || "Faisal",

      contactInfo: {
    phone: phone || "",
    email: email || "",
    address: address || "",
  },

  
      siteUrl: websiteUrl,
      systemPrompt: systemPrompt || "",
      createdAt: new Date().toISOString(),
      pageCount: pages.length,
      adminKey,
      chunks,
    });

    console.log(`[train] ✅ শেষ। agentId=${agentId}`);

    const base = baseUrl(req);
    const embedSnippet = `<script src="${base}/widget.js" data-agent-id="${agentId}" data-server="${base}" async></script>`;
    const adminUrl = `${base}/admin.html?agentId=${agentId}&key=${adminKey}`;

    res.json({
      agentId,
      refreshed: !!existing,
      pagesTrained: pages.length,
      pageList: pages.map((p) => p.url),
      chunksCreated: chunks.length,
      embedSnippet,
      adminUrl,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ট্রেইনিং স্ট্যাটাস চেক করার জন্য (ঐচ্ছিক)
app.get("/api/agent/:agentId", (req, res) => {
  const store = vectorStore.loadStore(req.params.agentId);
  if (!store) return res.status(404).json({ error: "agent পাওয়া যায়নি" });
  res.json({
    agentId: store.agentId,
    siteName: store.siteName,
    siteUrl: store.siteUrl,
    createdAt: store.createdAt,
    pageCount: store.pageCount,
    chunkCount: store.chunks.length,
  });
});

/**
 * GET /api/agent/:agentId/leads?key=ADMIN_KEY
 * -> ওই agent এর সাথে কথা বলা customer দের list (নাম/ফোন/ইমেইল/সময়)
 * -> শুধু সঠিক adminKey দিলেই দেখা যাবে (train করার সময় পাওয়া key)
 */
app.get("/api/agent/:agentId/leads", async (req, res) => {
  try {
    const store = vectorStore.loadStore(req.params.agentId);

    if (!store) {
      return res.status(404).json({
        error: "agent পাওয়া যায়নি",
      });
    }

    const key = req.query.key;

    if (!key || key !== store.adminKey) {
      return res.status(401).json({
        error: "ভুল বা মিসিং admin key",
      });
    }

    // মুছে ফেলা lead ও গণনায় থাকে (tombstone), শুধু দেখানো হয় না
    const allLeads = await leads.getLeads(store.agentId);
    const info = await billing.summarize(store.agentId, allLeads.length);

    res.json({
      agentId: store.agentId,
      siteName: store.siteName,
      // quota ছাড়ানো lead এর ব্যক্তিগত তথ্য এখানেই কেটে দেওয়া হয়
      leads: billing.applyLock(allLeads, info.quota).filter((l) => !l.deleted),
      billing: info,
      payments: await billing.listPayments(store.agentId),
      config: billing.publicConfig(),
      crm: { statuses: await crm.getStatuses(store.agentId) },
    });
  } catch (error) {
    console.error("Leads fetch error:", error);

    res.status(500).json({
      error: "Failed to load leads",
    });
  }
});

/**
 * GET /api/agent/:agentId/status
 * widget.js এটা দেখে: lead শেষ হয়ে গেলে widget নিজেকে লুকিয়ে ফেলে।
 */
app.get("/api/agent/:agentId/status", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!vectorStore.agentExists(req.params.agentId)) {
    return res.status(404).json({ error: "agent পাওয়া যায়নি" });
  }
  res.json({ active: await billing.isAgentActive(req.params.agentId) });
});

/**
 * POST /api/agent/:agentId/leads/delete   body: { key, ids: [leadId, ...] }
 * ব্যক্তিগত তথ্য মুছে যায়, কিন্তু usage গণনায় থাকে।
 */
app.post("/api/agent/:agentId/leads/delete", async (req, res) => {
  try {
    const store = vectorStore.loadStore(req.params.agentId);
    if (!store) return res.status(404).json({ error: "agent পাওয়া যায়নি" });

    const body = req.body || {};
    if (!body.key || body.key !== store.adminKey) {
      return res.status(401).json({ error: "ভুল বা মিসিং admin key" });
    }

    const deleted = await leads.deleteLeads(store.agentId, body.ids);
    res.json({ ok: true, deleted });
  } catch (error) {
    console.error("Lead delete error:", error);
    res.status(500).json({ error: "Could not delete" });
  }
});

/**
 * POST /api/agent/:agentId/leads/update   body: { key, ids: [leadId...], patch: { name, phone, email, status, note, followUp, read } }
 */
app.post("/api/agent/:agentId/leads/update", async (req, res) => {
  try {
    const store = vectorStore.loadStore(req.params.agentId);
    if (!store) return res.status(404).json({ error: "agent পাওয়া যায়নি" });

    const body = req.body || {};
    if (!body.key || body.key !== store.adminKey) {
      return res.status(401).json({ error: "ভুল বা মিসিং admin key" });
    }

    const modified = await leads.updateLeads(store.agentId, body.ids, body.patch);
    res.json({ ok: true, modified });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error("Lead update error:", error);
    res.status(500).json({ error: "Could not save" });
  }
});

/**
 * POST /api/agent/:agentId/crm/statuses   body: { key, statuses: [{id?, name, color}] }
 */
app.post("/api/agent/:agentId/crm/statuses", async (req, res) => {
  try {
    const store = vectorStore.loadStore(req.params.agentId);
    if (!store) return res.status(404).json({ error: "agent পাওয়া যায়নি" });

    const body = req.body || {};
    if (!body.key || body.key !== store.adminKey) {
      return res.status(401).json({ error: "ভুল বা মিসিং admin key" });
    }

    const statuses = await crm.saveStatuses(store.agentId, body.statuses);
    res.json({ ok: true, statuses });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error("Status save error:", error);
    res.status(500).json({ error: "Could not save statuses" });
  }
});

/**
 * POST /api/agent/:agentId/payment
 * body: { key, planId, method, trxId, senderNumber }
 * Customer টাকা পাঠিয়ে TrxID জমা দেয় -> "pending" request তৈরি হয়।
 */
app.post("/api/agent/:agentId/payment", async (req, res) => {
  try {
    const store = vectorStore.loadStore(req.params.agentId);
    if (!store) return res.status(404).json({ error: "agent পাওয়া যায়নি" });

    const body = req.body || {};
    if (!body.key || body.key !== store.adminKey) {
      return res.status(401).json({ error: "ভুল বা মিসিং admin key" });
    }

    const payment = await billing.createPayment(store.agentId, body);

    sendTelegramNotification(
      `💳 <b>নতুন payment request</b>\n` +
        `Site: ${escapeHtml(store.siteName || store.agentId)}\n` +
        `Plan: ${escapeHtml(payment.planName)} (${payment.leads} lead) — ৳${payment.amount}\n` +
        `${escapeHtml(payment.method)} · TrxID: <code>${escapeHtml(payment.trxId)}</code>\n` +
        `Sender: ${escapeHtml(payment.senderNumber)}\n\n` +
        `Super admin panel থেকে যাচাই করে Approve করুন।`
    );

    res.json({ ok: true, payments: await billing.listPayments(store.agentId) });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error("Payment submit error:", error);
    res.status(500).json({ error: "Request জমা দেওয়া যায়নি" });
  }
});

// ---------------- Super admin (শুধু আপনি, SUPER_ADMIN_KEY দিয়ে) ----------------
const superFails = new Map(); // ip -> { n, until }

function superAuth(req, res, next) {
  const expected = process.env.SUPER_ADMIN_KEY;
  if (!expected) {
    return res.status(503).json({ error: "SUPER_ADMIN_KEY সার্ভারে সেট করা নেই" });
  }

  const ip = req.ip || "unknown";
  const rec = superFails.get(ip);
  if (rec && rec.n >= 10 && Date.now() < rec.until) {
    return res.status(429).json({ error: "অনেকবার ভুল হয়েছে, কিছুক্ষণ পরে চেষ্টা করুন" });
  }

  const given = Buffer.from(String(req.get("x-super-key") || ""));
  const want = Buffer.from(expected);
  const ok = given.length === want.length && crypto.timingSafeEqual(given, want);

  if (!ok) {
    const n = rec && Date.now() < rec.until ? rec.n + 1 : 1;
    superFails.set(ip, { n, until: Date.now() + 15 * 60 * 1000 });
    return res.status(401).json({ error: "ভুল super admin key" });
  }

  superFails.delete(ip);
  next();
}

function superHandler(fn) {
  return async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      console.error("Super admin error:", error);
      res.status(500).json({ error: "Something went wrong" });
    }
  };
}

app.get(
  "/api/superadmin/overview",
  superAuth,
  superHandler((req) => {
    const meta = vectorStore.listAgents().map((id) => {
      const st = vectorStore.loadStore(id) || {};
      return {
        agentId: id,
        siteName: st.siteName,
        siteUrl: st.siteUrl,
        contactInfo: st.contactInfo,
        createdAt: st.createdAt,
        adminKey: st.adminKey,
      };
    });
    return billing.overview(meta, baseUrl(req));
  })
);

app.post(
  "/api/superadmin/agents/:agentId/payment",
  superAuth,
  superHandler(async (req) => {
    const p = await billing.createManualPayment(req.params.agentId, req.body || {});
    return { ok: true, payment: p.id };
  })
);

app.post(
  "/api/superadmin/agents/:agentId/note",
  superAuth,
  superHandler(async (req) => {
    await billing.setNote(req.params.agentId, (req.body || {}).note);
    return { ok: true };
  })
);

app.post(
  "/api/superadmin/payments/:id/approve",
  superAuth,
  superHandler(async (req) => {
    const p = await billing.approvePayment(req.params.id);
    return { ok: true, payment: p.id };
  })
);

app.post(
  "/api/superadmin/payments/:id/reject",
  superAuth,
  superHandler(async (req) => {
    const p = await billing.rejectPayment(req.params.id, (req.body || {}).note);
    return { ok: true, payment: p.id };
  })
);

app.post(
  "/api/superadmin/agents/:agentId/grant",
  superAuth,
  superHandler(async (req) => {
    const quota = await billing.grantLeads(req.params.agentId, (req.body || {}).leads);
    return { ok: true, quota };
  })
);

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: "/ws/voice",
  // Lead শেষ হয়ে গেলে নতুন voice call শুরুই হতে দেওয়া হয় না (চলমান call এর resume ছাড়া)
  verifyClient: (info, cb) => {
    try {
      const u = new URL(info.req.url, "http://localhost");
      const id = u.searchParams.get("agentId");
      if (u.searchParams.get("resume") === "1") return cb(true);
      billing
        .isAgentActive(id)
        .then((ok) => (ok ? cb(true) : cb(false, 403, "agent_inactive")))
        .catch(() => cb(true));
    } catch (_e) {
      cb(true);
    }
  },
});

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const agentId = url.searchParams.get("agentId");
  const customerName = url.searchParams.get("name") || "";
  const customerPhone = url.searchParams.get("phone") || "";
  const customerEmail = url.searchParams.get("email") || "";

  // Page navigation / auto-resume এর জন্য widget যা পাঠায়:
  //   sid    = একটা call এর unique id (পেজ বদলালেও একই থাকে)
  //   page   = customer এখন ব্রাউজারে যে URL দেখছে
  //   resume = "1" হলে এটা আগের call এরই continuation (পেজ খোলার পর reconnect)
  //   nav    = "agent" (agent পেজ খুলেছে) | "manual" (customer নিজে অন্য পেজে গেছে)
  const sessionId = (url.searchParams.get("sid") || "").slice(0, 64);
  const currentPage = (url.searchParams.get("page") || "").slice(0, 500);
  const isResume = url.searchParams.get("resume") === "1";
  const navReason = url.searchParams.get("nav") === "manual" ? "manual" : "agent";

  if (!agentId || !vectorStore.agentExists(agentId)) {
    ws.send(JSON.stringify({ type: "error", message: "Invalid or missing agentId" }));
    ws.close();
    return;
  }
  if (!API_KEY) {
    ws.send(JSON.stringify({ type: "error", message: "Server not configured" }));
    ws.close();
    return;
  }

  const store = vectorStore.loadStore(agentId);
  const siteName = store?.siteName || agentId;

  // customer er lead ekhon call SHESH hole (transcript soho) save hoy,
  // eijonyo liveSession.js e customer info pathiye dicchi
  // resume হলে (পেজ খোলার পর reconnect) একই কলের জন্য আবার notification পাঠানো হয় না
  if (!isResume) sendTelegramNotification(
    `🔔 <b>নতুন কল শুরু হয়েছে</b>\n` +
    `🌐 সাইট: ${siteName}\n` +
    `👤 নাম: ${customerName || "N/A"}\n` +
    `📞 ফোন: ${customerPhone || "N/A"}\n` +
    `📧 ইমেইল: ${customerEmail || "N/A"}\n` +
    `🕒 সময়: ${new Date().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })}`
  );

  startBridge(ws, {
    agentId,
    apiKey: API_KEY,
    model: MODEL,
    customerName,
    customerPhone,
    customerEmail,
    sessionId,
    currentPage,
    isResume,
    navReason,
  });
});

// ============================================================
// FACEBOOK MESSENGER + INSTAGRAM DM (ManyChat এর মাধ্যমে)
// ============================================================

/**
 * ManyChat এর "External Request" ফিচার থেকে কল হবে (Meta App লাগবে না)।
 * URL: https://apnar-domain.com/api/manychat-reply?agentId=xxxxx
 */
app.post("/api/manychat-reply", messagingReply.handleManyChatRequest);

async function startServer() {
  try {
    await vectorStore.initVectorStore();
    await leads.initLeads();
    await billing.initBilling();
    await crm.initCrm();

    server.listen(PORT, "0.0.0.0", () => {
      console.log(`🚀 Server চলছে: http://localhost:${PORT}`);
      console.log(`   Train:  POST http://localhost:${PORT}/api/train`);
      console.log(`   Widget: GET  http://localhost:${PORT}/widget.js`);
      console.log(`   Voice:  WS   ws://localhost:${PORT}/ws/voice?agentId=...`);
    });
  } catch (error) {
    console.error("❌ Server startup failed:", error);
    process.exit(1);
  }
}

startServer();
