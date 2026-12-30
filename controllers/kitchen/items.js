// Store foods
import { KitchenItem, KitchenMove } from "../../models/KitchenRecords.js";
import { fail, handle, tx, log, checkId, text, optional, positive, zeroUp } from "./shared.js";
import { post } from "./ledger.js";

const image = (b) => {
  const url = String(b?.imageUrl || "");
  return url.startsWith("https://") && url.length <= 500
    ? { imageUrl: url, imagePublicId: optional(b.imagePublicId) }
    : { imageUrl: "", imagePublicId: "" };
};

// largest pack first: stock is shown in it and a delivery starts on it
function packsOf(list) {
  const packs = (Array.isArray(list) ? list : [])
    .filter((p) => p?.name || p?.size)
    .map((p) => ({
      name: text(p.name, "a name for every pack", 30),
      size: positive(p.size, "the units inside each pack"),
      price: p.price ? zeroUp(p.price) : 0,
      ...image(p),
    }));
  if (packs.length > 15) fail("A food can have up to 15 packs");
  if (new Set(packs.map((p) => p.name.toLowerCase())).size !== packs.length) fail("Pack names must be different");
  return packs.sort((a, b) => b.size - a.size);
}

const itemData = (body) => ({
  name: text(body.name, "the food name"),
  unit: text(body.unit, "the unit", 20),
  reorderLevel: zeroUp(body.reorderLevel),
  packs: packsOf(body.packs),
  ...image(body),
});

export const uploadItemImage = handle(async (req, res) => {
  if (!req.file) fail("Choose a photo");
  res.status(201).json({ url: req.file.path, publicId: req.file.filename });
});

export const listItems = handle(async (req, res) =>
  res.json({ items: await KitchenItem.find(req.query.all ? {} : { isActive: true }).sort({ name: 1 }).lean() }));

// openingStock is food already on the shelf: recorded as a count, not a delivery, so no cost
export const addItem = handle(async (req, res) => {
  const data = itemData(req.body);
  const opening = zeroUp(req.body.openingStock);
  const item = await tx(async (s) => {
    const [created] = await KitchenItem.create([data], { session: s });
    if (opening)
      await post(req, s, { item: created._id, type: "count", qty: opening, note: "Opening stock" });
    return KitchenItem.findById(created._id).session(s);
  });
  await log(req, "FOOD_ADDED", "KitchenItem", item._id, { name: item.name, openingStock: opening });
  res.status(201).json({ item });
});

export const updateItem = handle(async (req, res) => {
  const item = await KitchenItem.findById(checkId(req.params.id));
  if (!item) fail("Food not found", 404);
  const data = itemData({ ...item.toObject(), ...req.body });
  if (data.unit !== item.unit && (await KitchenMove.exists({ item: item._id })))
    fail("The unit can't change once stock has been recorded");
  if (req.body.isActive === false && item.stock > 0) fail("Use up or write off the stock first");
  Object.assign(item, data, typeof req.body.isActive === "boolean" ? { isActive: req.body.isActive } : {});
  await item.save();
  await log(req, "FOOD_UPDATED", "KitchenItem", item._id, { name: item.name });
  res.json({ item });
});
