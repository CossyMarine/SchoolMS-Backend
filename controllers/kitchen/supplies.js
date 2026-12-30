// Regular supplies
import { KitchenItem, KitchenMove, KitchenSupply } from "../../models/KitchenRecords.js";
import { fail, handle, tx, log, checkId, text, positive, timeOf, originOf, today } from "./shared.js";
import { post } from "./ledger.js";

const supplyData = async (b) => {
  const item = await KitchenItem.findOne({ _id: checkId(b.item), isActive: true });
  if (!item) fail("Food not found", 404);
  const days = [...new Set((Array.isArray(b.days) ? b.days : []).map(Number))]
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  if (!days.length) fail("Choose the delivery days");
  return {
    item: item._id, days, qty: positive(b.qty), time: timeOf(b.time),
    origin: originOf(b.origin),
    source: text(b.source, "who it comes from"), paused: b.paused === true,
  };
};

export const listSupplies = handle(async (req, res) =>
  res.json({ supplies: await KitchenSupply.find().populate("item", "name unit").sort({ time: 1 }).lean() }));

export const addSupply = handle(async (req, res) =>
  res.status(201).json({ supply: await KitchenSupply.create(await supplyData(req.body)) }));

export const updateSupply = handle(async (req, res) => {
  const supply = await KitchenSupply.findByIdAndUpdate(
    checkId(req.params.id), await supplyData(req.body), { new: true });
  if (!supply) fail("Supply not found", 404);
  res.json({ supply });
});

export const deleteSupply = handle(async (req, res) => {
  await KitchenSupply.deleteOne({ _id: checkId(req.params.id) });
  res.json({ ok: true });
});

export const receiveSupply = handle(async (req, res) => {
  const id = checkId(req.params.id);
  const qty = positive(req.body.qty);
  const date = today();
  const move = await tx(async (s) => {
    const supply = await KitchenSupply.findById(id).session(s);
    if (!supply) fail("Supply not found", 404);
    if (await KitchenMove.exists({ supply: id, date, reversedAt: null }).session(s))
      fail("Already received today", 409);
    // writing to the supply makes two simultaneous taps conflict, so only one saves
    supply.skipped = supply.skipped.filter((d) => d !== date);
    supply.increment();
    await supply.save({ session: s });
    return post(req, s, {
      item: supply.item, type: "receive", qty, origin: supply.origin || "bought",
      supplier: supply.source, supply: supply._id, date,
    });
  });
  await log(req, "SUPPLY_RECEIVED", "KitchenMove", move._id, { qty });
  res.status(201).json({ move });
});

export const skipSupply = handle(async (req, res) => {
  const update = req.body.undo === true
    ? { $pull: { skipped: today() } }
    : { $addToSet: { skipped: today() } };
  const supply = await KitchenSupply.findByIdAndUpdate(checkId(req.params.id), update, { new: true });
  if (!supply) fail("Supply not found", 404);
  await log(req, req.body.undo ? "SUPPLY_SKIP_UNDONE" : "SUPPLY_NOT_RECEIVED", "KitchenSupply", supply._id);
  res.json({ supply });
});
