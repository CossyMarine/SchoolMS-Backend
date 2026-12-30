// Items and stock history
import { SportItem, SportMove } from "../../models/SportsRecords.js";
import { fail, handle, tx, log, checkId, whole, money, need } from "./shared.js";
import { stock, move } from "./ledger.js";

export const listItems = handle(async (req, res) =>
  res.json({ items: await SportItem.find().sort({ category: 1, name: 1, size: 1 }).lean() }));

export const addStock = handle(async (req, res) => {
  const name = need(req.body.name, "Item name is required");
  const size = String(req.body.size || "").trim();
  const qty = whole(req.body.qty, 1);
  const item = await tx(async (s) => {
    let found = await SportItem.findOne({ nameKey: name.toLowerCase(), size }).session(s);
    if (!found) {
      [found] = await SportItem.create([{
        name, nameKey: name.toLowerCase(), size,
        category: req.body.category || undefined, unit: req.body.unit || undefined,
        fineAmount: money(req.body.fineAmount), replacementQty: whole(req.body.replacementQty),
      }], { session: s });
    }
    const updated = await stock(s, found._id, { inStore: qty });
    await move(req, s, updated, "received", qty, { note: req.body.note });
    return updated;
  });
  await log(req, "STOCK_RECEIVED", "SportItem", item._id, { name, size, qty });
  res.status(201).json({ item });
});

export const updateItem = handle(async (req, res) => {
  checkId(req.params.id);
  const item = await SportItem.findById(req.params.id);
  if (!item) fail("Item not found", 404);
  const before = { fineAmount: item.fineAmount, replacementQty: item.replacementQty, category: item.category };
  if (req.body.fineAmount !== undefined) item.fineAmount = money(req.body.fineAmount);
  if (req.body.replacementQty !== undefined) item.replacementQty = whole(req.body.replacementQty);
  if (req.body.category) item.category = req.body.category;
  await item.save();
  await log(req, "ITEM_UPDATED", "SportItem", item._id, { before, changes: req.body });
  res.json({ item });
});

export const adjustItem = handle(async (req, res) => {
  checkId(req.params.id);
  const qty = whole(req.body.qty, 1);
  const note = need(req.body.reason, "Give a reason");
  const { action, from = "inStore" } = req.body;
  if (!["repaired", "written_off"].includes(action)) fail("Invalid action");
  if (!["inStore", "damaged"].includes(from)) fail("Invalid source");
  const source = action === "repaired" ? "damaged" : from;
  const inc = action === "repaired" ? { damaged: -qty, inStore: qty } : { [source]: -qty };
  const item = await tx(async (s) => {
    const updated = await stock(s, req.params.id, inc, { [source]: { $gte: qty } });
    await move(req, s, updated, action, qty, { note });
    return updated;
  });
  await log(req, action.toUpperCase(), "SportItem", item._id, { qty, note });
  res.json({ item });
});

export const listMoves = handle(async (req, res) => {
  const filter = {};
  for (const key of ["item", "issue"]) {
    if (!req.query[key]) continue;
    checkId(req.query[key]);
    filter[key] = req.query[key];
  }
  res.json({ moves: await SportMove.find(filter).sort({ createdAt: -1 }).limit(500).lean() });
});
