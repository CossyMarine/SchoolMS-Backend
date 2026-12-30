import mongoose from "mongoose";
import { logAction } from "../models/AuditLog.js";
import { SportItem, SportMove } from "../models/SportsRecords.js";

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "That is already recorded. Check the name and size" });
    const bad = ["ValidationError", "CastError"].includes(err.name);
    const status = err.status || (bad ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: err.status ? err.message : bad ? "Check the details" : "Sports request failed" });
  }
};
const tx = async (fn) => {
  let out;
  await mongoose.connection.transaction(async (s) => { out = await fn(s); });
  return out;
};
const log = (req, action, targetType, targetId, details) =>
  logAction({ actor: req.user, req, action: `SPORTS_${action}`, targetType, targetId, details });

const checkId = (id) => (mongoose.isValidObjectId(id) ? id : fail("Invalid id"));
const clean = (v, max = 80) => String(v ?? "").trim().slice(0, max);
const need = (v, message) => clean(v) || fail(message);
const whole = (v, min = 0) => {
  const n = Number(v || 0);
  return Number.isInteger(n) && n >= min && n <= 1e6 ? n : fail("Quantities must be whole numbers");
};
const money = (v) => {
  const n = Number(v || 0);
  return Number.isFinite(n) && n >= 0 && n <= 1e9 ? Math.round(n * 100) / 100 : fail("Invalid amount");
};
const schoolDay = (d = new Date()) =>
  d.toLocaleDateString("en-CA", { timeZone: process.env.SCHOOL_TZ || "Africa/Nairobi" });

const details = (b) => {
  const packs = (Array.isArray(b.packs) ? b.packs : []).map((p) => ({
    name: need(p.name, "Name every pack"),
    size: whole(p.size, 2),
  }));
  if (new Set(packs.map((p) => p.name.toLowerCase())).size !== packs.length) fail("Pack names must be different");
  const url = String(b.imageUrl || "");
  const image = url.startsWith("https://") && url.length <= 500;
  return {
    category: clean(b.category) || "General",
    unit: clean(b.unit, 20) || "piece",
    lowLevel: whole(b.lowLevel),
    fineAmount: money(b.fineAmount),
    replacementQty: whole(b.replacementQty),
    packs,
    imageUrl: image ? url : "",
    imagePublicId: image ? clean(b.imagePublicId, 200) : "",
  };
};

const record = (req, s, item, type, qty, extra) =>
  SportMove.create([{
    item: item._id, itemName: item.name, type, qty,
    balance: { inStore: item.inStore, issuedOut: item.issuedOut, damaged: item.damaged },
    by: req.user._id, byName: req.user.fullName, ...extra,
  }], { session: s });

export const uploadImage = handle(async (req, res) => {
  if (!req.file) fail("Choose a photo");
  res.status(201).json({ url: req.file.path, publicId: req.file.filename });
});

// one item per size, with whatever is already on the shelf
export const createItems = handle(async (req, res) => {
  const name = need(req.body.name, "Item name is required");
  const data = details(req.body);
  const sizes = Array.isArray(req.body.sizes) && req.body.sizes.length ? req.body.sizes : [{}];
  if (sizes.length > 30) fail("Too many sizes");
  const batch = new mongoose.Types.ObjectId();
  await tx(async (s) => {
    for (const row of sizes) {
      const size = clean(row.size, 20);
      const qty = whole(row.qty);
      if (await SportItem.exists({ nameKey: name.toLowerCase(), size }).session(s))
        fail(`${name} ${size} is already in the store. Use Add stock`, 409);
      const [item] = await SportItem.create(
        [{ ...data, name, nameKey: name.toLowerCase(), size, inStore: qty }], { session: s });
      if (qty) await record(req, s, item, "received", qty, { batch, origin: "opening", date: schoolDay() });
    }
  });
  await log(req, "ITEM_ADDED", "SportItem", batch, { name, sizes: sizes.length });
  res.status(201).json({ batch });
});

export const updateItem = handle(async (req, res) => {
  const item = await SportItem.findById(checkId(req.params.id));
  if (!item) fail("Item not found", 404);
  const merged = { ...item.toObject(), ...req.body };
  const name = need(merged.name, "Item name is required");
  Object.assign(item, details(merged), { name, nameKey: name.toLowerCase(), size: clean(merged.size, 20) });
  await item.save();
  await log(req, "ITEM_UPDATED", "SportItem", item._id, { changes: req.body });
  res.json({ item });
});

// lines: [{ item, qty, pack?, cost?, discount? }]. qty counts packs when pack is given
export const receive = handle(async (req, res) => {
  const date = req.body.date || schoolDay();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > schoolDay()) fail("Check the date");
  const origin = ["bought", "government", "donation"].includes(req.body.origin)
    ? req.body.origin : fail("Choose where it is from");
  const supplier = clean(req.body.supplier);
  const note = clean(req.body.note, 200);
  const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
  if (!lines.length || lines.length > 100) fail("Add at least one item");
  const batch = new mongoose.Types.ObjectId();

  await tx(async (s) => {
    for (const l of lines) {
      const found = await SportItem.findById(checkId(l.item)).session(s);
      if (!found) fail("Item not found", 404);
      const pack = l.pack ? found.packs.find((p) => p.name === l.pack) : null;
      if (l.pack && !pack) fail(`Unknown pack for ${found.name}`);
      const units = whole(l.qty, 1) * (pack?.size || 1);
      const cost = origin === "bought" ? money(l.cost) : 0;
      const discount = origin === "bought" ? money(l.discount) : 0;
      const item = await SportItem.findByIdAndUpdate(found._id, {
        $inc: { inStore: units },
        ...(cost > 0 && { $set: { lastCost: money(cost / units) } }),
      }, { new: true, session: s });
      await record(req, s, item, "received", units, { batch, origin, supplier, note, cost, discount, date });
    }
  });
  await log(req, "STOCK_RECEIVED", "SportMove", batch, { origin, supplier, lines: lines.length });
  res.status(201).json({ batch });
});

export const listDeliveries = handle(async (req, res) => {
  const moves = await SportMove.find({ type: "received" }).sort({ createdAt: -1 }).limit(200).lean();
  const reversed = new Set((await SportMove.find({ reverses: { $in: moves.map((m) => m._id) } })
    .distinct("reverses")).map(String));
  res.json({ moves: moves.map((m) => ({ ...m, reversed: reversed.has(String(m._id)) })) });
});

// undo a delivery: staff their own from today, admins any
export const undoDelivery = handle(async (req, res) => {
  const id = checkId(req.params.id);
  const reason = clean(req.body.reason, 200) || "Delivery undone";
  await tx(async (s) => {
    const moves = await SportMove.find({ type: "received", $or: [{ batch: id }, { _id: id }] }).session(s);
    const done = new Set((await SportMove.find({ reverses: { $in: moves.map((m) => m._id) } })
      .session(s)).map((m) => String(m.reverses)));
    const open = moves.filter((m) => !done.has(String(m._id)));
    if (!open.length) fail("Nothing left to undo", 404);
    for (const m of open) {
      const own = String(m.by) === String(req.user._id) && schoolDay(m.createdAt) === schoolDay();
      if (req.user.role !== "admin" && !own) fail("Ask an admin to undo this delivery", 403);
      const item = await SportItem.findOneAndUpdate(
        { _id: m.item, inStore: { $gte: m.qty } }, { $inc: { inStore: -m.qty } }, { new: true, session: s });
      if (!item) fail(`Some of the ${m.itemName} has left the store. Get it back first`, 409);
      await record(req, s, item, "reversal", m.qty, { reverses: m._id, note: reason });
    }
  });
  await log(req, "DELIVERY_UNDONE", "SportMove", id, { reason });
  res.json({ ok: true });
});
