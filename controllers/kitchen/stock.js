// Receive, issue, waste, count and undo
import mongoose from "mongoose";
import { KitchenItem, KitchenMove, KitchenMeal, KitchenSupply } from "../../models/KitchenRecords.js";
import {
  fail, handle, tx, log, checkId, round, text, optional, positive, zeroUp,
  today, dateOf, groupOf, originOf, weekday, range,
} from "./shared.js";
import { headcount, studentsIn } from "./headcount.js";
import { post, reverseOne, unitPrice, readLines } from "./ledger.js";

export const receive = handle(async (req, res) => {
  const date = dateOf(req.body.date);
  if (date > today()) fail("The date can't be in the future");
  const origin = originOf(req.body.origin);
  const supplier = optional(req.body.supplier, 80);
  const lines = await readLines(req.body.lines);
  const batch = new mongoose.Types.ObjectId();
  await tx(async (s) => {
    for (const l of lines) {
      // cost is what was actually paid, after any discount; free food never has a cost
      const cost = origin === "bought" ? zeroUp(l.cost) : 0;
      const discount = origin === "bought" ? zeroUp(l.discount) : 0;
      // if this delivery was expected on that day, tick it off so it isn't received twice
      const due = await KitchenSupply.findOne({
        item: l.item, paused: false, days: weekday(date),
        origin: origin === "bought" ? { $in: ["bought", null] } : origin,
      }).session(s);
      const taken = due && (await KitchenMove.exists({ supply: due._id, date, reversedAt: null }).session(s));
      await post(req, s, {
        item: l.item, type: "receive", qty: l.qty, cost,
        note: discount ? `Discount KES ${discount}` : undefined,
        supply: due && !taken ? due._id : undefined,
        expiry: l.expiry ? dateOf(l.expiry) : undefined, origin, supplier, date, batch,
      });
    }
  });
  await log(req, "DELIVERY_RECEIVED", "KitchenMove", batch, { origin, supplier, lines: lines.length });
  res.status(201).json({ batch });
});

export const issue = handle(async (req, res) => {
  const date = dateOf(req.body.date);
  if (date > today()) fail("The date can't be in the future");
  const meal = await KitchenMeal.findById(checkId(req.body.mealId));
  if (!meal) fail("Choose a meal", 404);

  const counts = await headcount();
  // "none" is a staff-only meal
  const group = req.body.group === "none" ? "none"
    : counts.mode === "both" ? groupOf(req.body.group) : "all";
  const classes = (Array.isArray(req.body.classes) ? req.body.classes : []).map((id) => String(checkId(id)));
  const students = studentsIn(counts, group, classes);
  const staff = Math.floor(zeroUp(req.body.staff));
  const extras = Math.floor(zeroUp(req.body.extras));
  const away = Math.floor(zeroUp(req.body.away));
  const eaters = students + staff + extras - away;
  if (eaters <= 0) fail("No one is down to eat this meal");

  const service = {
    meal: meal.name, group, classes, students, staff, extras, away, eaters,
    issuedTo: optional(req.body.issuedTo, 80),
  };
  const lines = await readLines(req.body.lines);
  const batch = new mongoose.Types.ObjectId();
  await tx(async (s) => {
    // one-tap issue: stops two people issuing the same meal twice
    if (req.body.once === true) {
      // writing to the meal makes two simultaneous taps conflict, so only one saves
      await KitchenMeal.updateOne({ _id: meal._id }, { $inc: { __v: 1 } }, { session: s });
      const already = await KitchenMove.exists({
        type: "issue", date, "service.meal": meal.name, reversedAt: null,
      }).session(s);
      if (already) fail(`${meal.name} has already been issued`, 409);
    }
    for (const l of lines) {
      const cost = round((await unitPrice(l.item, s)) * l.qty);
      await post(req, s, { item: l.item, type: "issue", qty: -l.qty, cost, date, service, batch });
    }
  });
  await log(req, "FOOD_ISSUED", "KitchenMove", batch, { meal: meal.name, group, eaters, staff, date });
  res.status(201).json({ batch, service });
});

export const waste = handle(async (req, res) => {
  const id = new mongoose.Types.ObjectId(checkId(req.params.id));
  const qty = positive(req.body.qty);
  const note = text(req.body.reason, "the reason", 200);
  const move = await tx(async (s) => post(req, s, {
    item: id, type: "waste", qty: -qty, cost: round((await unitPrice(id, s)) * qty), note,
  }));
  await log(req, "FOOD_LOST", "KitchenMove", move._id, { qty, note });
  res.status(201).json({ move });
});

export const count = handle(async (req, res) => {
  const id = checkId(req.params.id);
  const counted = zeroUp(req.body.counted);
  const note = text(req.body.reason, "the reason", 200);
  const move = await tx(async (s) => {
    const item = await KitchenItem.findById(id).session(s);
    if (!item) fail("Food not found", 404);
    const diff = round(counted - item.stock);
    if (!diff) fail("The store already shows that amount");
    return post(req, s, { item: item._id, type: "count", qty: diff, note });
  });
  await log(req, "STOCK_COUNTED", "KitchenMove", move._id, { counted, note });
  res.status(201).json({ move });
});

export const reverseMove = handle(async (req, res) => {
  const id = checkId(req.params.id);
  const reason = text(req.body.reason, "the reason", 200);
  await tx(async (s) => {
    const move = await KitchenMove.findById(id).session(s);
    if (!move) fail("Record not found", 404);
    await reverseOne(req, s, move, reason);
  });
  await log(req, "RECORD_REVERSED", "KitchenMove", id, { reason });
  res.json({ ok: true });
});

// undo a whole issue or delivery in one tap
export const reverseBatch = handle(async (req, res) => {
  const batch = checkId(req.params.batch);
  const reason = optional(req.body.reason) || "Undone";
  await tx(async (s) => {
    const moves = await KitchenMove.find({
      batch, type: { $in: ["issue", "receive"] }, reversedAt: null,
    }).session(s);
    if (!moves.length) fail("Nothing left to undo", 404);
    for (const move of moves) await reverseOne(req, s, move, reason);
  });
  await log(req, "BATCH_REVERSED", "KitchenMove", batch, { reason });
  res.json({ ok: true });
});

export const listMoves = handle(async (req, res) => {
  const { from, to } = range(req.query);
  const filter = { date: { $gte: from, $lte: to } };
  if (req.query.type) filter.type = String(req.query.type);
  if (req.query.item) filter.item = checkId(req.query.item);
  res.json({ moves: await KitchenMove.find(filter).populate("item", "name unit")
    .sort({ date: -1, createdAt: -1 }).limit(1000).lean() });
});
