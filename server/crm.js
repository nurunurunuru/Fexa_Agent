/**
 * Lead CRM settings: প্রতিটি agent এর নিজের "status" list (custom status সহ)।
 * Lead এর status / note / follow-up / read-unread নিজে lead document এ থাকে (leads.js)।
 */
const crypto = require("crypto");
const { getDB } = require("./mongodb");

const COLLECTION = "agent_crm";
const COLORS = ["green", "blue", "amber", "rose", "violet", "teal", "orange", "gray"];
const MAX_STATUSES = 30;

const DEFAULT_STATUSES = [
  { id: "followup", name: "Follow up", color: "amber" },
  { id: "contacted", name: "Contacted", color: "blue" },
  { id: "interested", name: "Interested", color: "green" },
  { id: "noanswer", name: "Phone not received", color: "rose" },
  { id: "callback", name: "Callback requested", color: "violet" },
  { id: "won", name: "Converted", color: "teal" },
  { id: "lost", name: "Not interested", color: "gray" },
];

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function initCrm() {
  await getDB().collection(COLLECTION).createIndex({ agentId: 1 }, { unique: true });
}

async function getStatuses(agentId) {
  const doc = await getDB().collection(COLLECTION).findOne({ agentId });
  return doc && Array.isArray(doc.statuses) ? doc.statuses : DEFAULT_STATUSES.map((s) => ({ ...s }));
}

function slug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
}

function sanitizeStatuses(list) {
  if (!Array.isArray(list)) throw httpError(400, "Statuses must be a list");
  const out = [];
  const names = new Set();
  const ids = new Set();

  for (const raw of list.slice(0, MAX_STATUSES)) {
    const name = String((raw && raw.name) || "").replace(/[\u0000-\u001F]/g, "").trim().slice(0, 30);
    if (!name) continue;
    const key = name.toLowerCase();
    if (names.has(key)) continue; // একই নাম দুইবার না
    names.add(key);

    let id = String((raw && raw.id) || "");
    if (!/^[a-z0-9_-]{1,40}$/i.test(id) || ids.has(id)) {
      id = (slug(name) || "status") + "-" + crypto.randomBytes(2).toString("hex");
    }
    ids.add(id);

    const color = COLORS.includes(raw && raw.color) ? raw.color : "gray";
    out.push({ id, name, color });
  }
  return out;
}

async function saveStatuses(agentId, list) {
  const statuses = sanitizeStatuses(list);
  await getDB().collection(COLLECTION).updateOne(
    { agentId },
    { $set: { statuses, updatedAt: new Date().toISOString() } },
    { upsert: true }
  );
  return statuses;
}

module.exports = { initCrm, getStatuses, saveStatuses, sanitizeStatuses, DEFAULT_STATUSES, COLORS };
