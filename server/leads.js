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
    }
  );
  return result.modifiedCount || 0;
}

module.exports = {
  initLeads,
  addLead,
  getLeads,
  deleteLeads,
};