// models/LedgerBlock.js — hash chain over money events
import crypto from "crypto";
import mongoose from "mongoose";

const blockSchema = new mongoose.Schema({
  index: { type: Number, required: true, unique: true },
  action: { type: String, required: true },
  payload: { type: String, required: true },
  actorName: String,
  at: { type: String, required: true },
  prevHash: { type: String, default: "" },
  hash: { type: String, required: true },
});

const headSchema = new mongoose.Schema({ _id: String, index: Number, hash: String });
export const LedgerHead = mongoose.model("LedgerHead", headSchema);
const LedgerBlock = mongoose.model("LedgerBlock", blockSchema);

export const hashBlock = (b) =>
  crypto
    .createHash("sha256")
    .update([b.prevHash, b.index, b.action, b.payload, b.at, b.actorName].join("|"))
    .digest("hex");

// call inside a transaction so the block and the money change succeed or fail together
export async function appendBlock({ action, payload, actorName = "", session }) {
  const head = await LedgerHead.findOneAndUpdate(
    { _id: "fees" },
    { $inc: { index: 1 } },
    { upsert: true, new: true, session }
  );
  const block = {
    index: head.index,
    action,
    payload: JSON.stringify(payload),
    actorName,
    at: new Date().toISOString(),
    prevHash: head.hash || "",
  };
  block.hash = hashBlock(block);
  await LedgerBlock.create([block], { session });
  await LedgerHead.updateOne({ _id: "fees" }, { hash: block.hash }, { session });
}

export default LedgerBlock;
