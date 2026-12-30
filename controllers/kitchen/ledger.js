// Stock ledger
import { KitchenItem, KitchenMove } from "../../models/KitchenRecords.js";
import { fail, round, checkId, positive, today, schoolDay } from "./shared.js";

export async function post(req, s, data) {
  const item = await KitchenItem.findById(data.item).session(s);
  if (!item) fail("Food not found", 404);
  const next = round(item.stock + data.qty);
  if (next < 0) fail(`Only ${item.stock} ${item.unit} of ${item.name} in store`);
  item.stock = next;
  await item.save({ session: s });
  const [move] = await KitchenMove.create(
    [{ date: today(), ...data, by: req.user._id, byName: req.user.fullName }],
    { session: s }
  );
  return move;
}

// staff can undo their own records from today; admins can undo anything
export async function reverseOne(req, s, move, reason) {
  if (move.reversedAt || move.type === "reversal") fail("This record can't be reversed");
  const ownToday = String(move.by) === String(req.user._id) && schoolDay(move.createdAt) === today();
  if (req.user.role !== "admin" && !ownToday)
    fail("Ask an admin to reverse older records or another person's", 403);
  await post(req, s, { item: move.item, type: "reversal", qty: -move.qty, note: reason, reversalOf: move._id });
  move.reversedAt = new Date();
  await move.save({ session: s });
}

// average price paid, ignoring free supplies and reversed receipts
export async function unitPrice(item, s) {
  const [r] = await KitchenMove.aggregate([
    { $match: { item: item, type: "receive", cost: { $gt: 0 }, reversedAt: null } },
    { $group: { _id: null, qty: { $sum: "$qty" }, cost: { $sum: "$cost" } } },
  ]).session(s);
  return r ? r.cost / r.qty : 0;
}

// lines: [{ item, qty, pack? }]. pack = pack name, so qty counts packs
export async function readLines(lines) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 100) fail("Add at least one food");
  const items = await KitchenItem.find({ _id: { $in: lines.map((l) => checkId(l.item)) }, isActive: true });
  const byId = new Map(items.map((i) => [String(i._id), i]));
  return lines.map((l) => {
    const item = byId.get(String(l.item));
    if (!item) fail("Food not found", 404);
    const pack = l.pack ? item.packs.find((p) => p.name === l.pack) : null;
    if (l.pack && !pack) fail(`Unknown pack for ${item.name}`);
    return { ...l, item: item._id, qty: positive(positive(l.qty) * (pack?.size || 1)) };
  });
}
