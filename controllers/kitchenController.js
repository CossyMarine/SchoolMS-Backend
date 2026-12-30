// controllers/kitchenController.js
import mongoose from "mongoose";
import User from "../models/User.js";
import School from "../models/School.js";
import Student from "../models/Student.js";
import "../models/Class.js";
import AuditLog, { logAction } from "../models/AuditLog.js";
import { schoolModeOf } from "../utils/dormAllocation.js";
import {
  GROUPS, ORIGINS, STAFF_MODES,
  KitchenItem, KitchenMove, KitchenMeal, KitchenDish, KitchenMenu, KitchenSupply,
} from "../models/KitchenRecords.js";
import { SupportStaff, StaffMealPref } from "../models/SupportStaff.js";

/* ---------- ACCESS ---------- */
const SWITCHERS = ["teacher", "moderator"];
const STAFF_ROLES = ["admin", "teacher", "librarian", "moderator", "kitchen", "gate"];
export const isKitchenStaff = (u) =>
  u.role === "admin" || u.role === "kitchen" ||
  (SWITCHERS.includes(u.role) && u.extraRoles?.includes("kitchen"));

/* ---------- HELPERS ---------- */
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "Already recorded. Refresh and check" });
    const bad = ["ValidationError", "CastError"].includes(err.name);
    const status = err.status || (bad ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: err.status ? err.message : bad ? "Check the details" : "Kitchen request failed" });
  }
};
const tx = async (fn) => {
  let out;
  await mongoose.connection.transaction(async (s) => { out = await fn(s); });
  return out;
};
const log = (req, action, targetType, targetId, details) =>
  logAction({ actor: req.user, req, action: `KITCHEN_${action}`, targetType, targetId, details });

const checkId = (id) => (mongoose.isValidObjectId(id) ? id : fail("Invalid id"));
const round = (n) => Math.round(n * 1000) / 1000;
const text = (v, label, max = 80) => {
  const s = String(v ?? "").trim();
  return s && s.length <= max ? s : fail(`Enter ${label}`);
};
const optional = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const positive = (v, label = "a quantity above zero") => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 1e9 ? round(n) : fail(`Enter ${label}`);
};
const zeroUp = (v = 0) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1e9 ? round(n) : fail("Numbers can't be negative");
};
const schoolDay = (d = new Date()) =>
  d.toLocaleDateString("en-CA", { timeZone: process.env.SCHOOL_TZ || "Africa/Nairobi" });
const today = () => schoolDay();
const dateOf = (v, fallback = today()) => {
  const s = v || fallback;
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : fail("Invalid date");
};
const timeOf = (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : fail("Invalid time"));
const groupOf = (v) => (GROUPS.includes(v) ? v : fail("Choose who is eating"));
const originOf = (v) => (ORIGINS.includes(v || "bought") ? v || "bought" : fail("Choose where the food is from"));
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();

/* ---------- WHO IS EATING ---------- */
async function headcount() {
  const school = await School.findOne().select("admissionSettings").lean();
  const mode = schoolModeOf(school?.admissionSettings);
  const rows = await Student.aggregate([
    { $match: { status: "active" } },
    { $group: {
      _id: { class: "$class", boarding: "$boardingStatus", dorm: { $gt: ["$dorm", null] } },
      n: { $sum: 1 },
    } },
  ]);
  const classes = new Map();
  for (const { _id, n } of rows) {
    const key = String(_id.class);
    const c = classes.get(key) || { classId: key, boarder: 0, day: 0, unmarked: 0 };
    const group = mode === "day" ? "day"
      : mode === "boarding" ? "boarder"
      : _id.boarding || (_id.dorm ? "boarder" : "unmarked");
    c[group] += n;
    classes.set(key, c);
  }
  return { mode, classes: [...classes.values()] };
}

const studentsIn = ({ classes }, group, classIds = []) =>
  classes
    .filter((c) => !classIds.length || classIds.includes(c.classId))
    .reduce((sum, c) => sum + (
      group === "all" ? c.boarder + c.day + c.unmarked
        : group === "none" ? 0 : c[group]), 0);

// everyone on the staff eats unless switched off under Staff meals
async function staffHeadcount() {
  const [users, support, prefs] = await Promise.all([
    User.find({ role: { $in: STAFF_ROLES }, isActive: true }).select("_id").lean(),
    SupportStaff.find({ isActive: true }).select("_id").lean(),
    StaffMealPref.find().lean(),
  ]);
  const byPerson = new Map(prefs.map((p) => [String(p.person), p]));
  const people = [...users, ...support].map((p) => byPerson.get(String(p._id)));
  return {
    total: people.length,
    of: (mealId) => people.filter((p) =>
      !p?.offAll && !p?.off?.some((id) => String(id) === String(mealId))).length,
  };
}

// default group for a meal on a date; single-mode schools have nothing to choose
function groupFor(mode, meal, date) {
  const g = [0, 6].includes(weekday(date)) ? meal.weekendGroup : meal.group;
  if (mode === "day") return g === "boarder" || g === "none" ? "none" : "all";
  if (mode === "boarding") return g === "day" || g === "none" ? "none" : "all";
  return g;
}

/* ---------- MEALS AND MENU ---------- */
async function activeMeals() {
  if (!(await KitchenMeal.exists({}))) {
    await KitchenMeal.insertMany([
      { name: "Breakfast", time: "07:00", group: "boarder" },
      { name: "Tea break", time: "10:00", group: "all", weekendGroup: "boarder" },
      { name: "Lunch", time: "13:00", group: "all" },
      { name: "Supper", time: "18:30", group: "boarder" },
    ], { ordered: false }).catch((e) => { if (e.code !== 11000) throw e; });
  }
  return KitchenMeal.find({ isActive: true }).sort({ time: 1 }).lean();
}

// a choice for one date wins over the weekly repeat
function entryOn(entries, mealId, date) {
  const mine = entries.filter((e) => String(e.meal) === String(mealId));
  const one = mine.find((e) => e.date === date);
  if (one) return one;
  const rule = mine.find((e) => e.weekday === weekday(date));
  return rule && !rule.paused && date >= rule.from ? rule : null;
}

async function week(from) {
  const [meals, entries, dishes, counts, staff] = await Promise.all([
    activeMeals(),
    KitchenMenu.find().lean(),
    KitchenDish.find({ isActive: true }).populate("per100.item", "name unit stock").lean(),
    headcount(),
    staffHeadcount(),
  ]);
  const byId = new Map(dishes.map((d) => [String(d._id), d]));
  const dishOf = (id) => byId.get(String(id)) || null;
  return Array.from({ length: 7 }, (_, i) => {
    const date = addDays(from, i);
    return {
      date,
      meals: meals.map((m) => {
        const group = groupFor(counts.mode, m, date);
        const entry = entryOn(entries, m._id, date);
        const staffMode = entry?.staffMode || "same";
        const staffCount = staff.of(m._id);
        return {
          mealId: m._id, name: m.name, time: m.time, group,
          eaters: studentsIn(counts, group), // students only
          dish: dishOf(entry?.dish),
          staffMode,
          staffDish: staffMode === "own" ? dishOf(entry?.staffDish) : null,
          staffCount,
          staffEaters: staffMode === "none" ? 0 : staffCount,
        };
      }),
    };
  });
}

// shared food is one pot; "own" means a second dish for staff
const platesOf = ({ dish, staffDish, staffMode, eaters, staffEaters }) =>
  staffMode === "own"
    ? [[dish, eaters], [staffDish, staffEaters]]
    : [[dish, eaters + staffEaters]];

function shortages(days) {
  const need = new Map();
  for (const day of days.filter((d) => d.date >= today()))
    for (const meal of day.meals)
      for (const [dish, people] of platesOf(meal))
        for (const { item, qty } of dish?.per100 || []) {
          if (!item) continue;
          const row = need.get(String(item._id)) || { item, need: 0 };
          row.need += (qty * people) / 100;
          need.set(String(item._id), row);
        }
  return [...need.values()]
    .filter((r) => r.need > r.item.stock)
    .map((r) => ({ item: r.item, need: round(r.need), short: round(r.need - r.item.stock) }));
}

/* ---------- LEDGER ---------- */
async function post(req, s, data) {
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
async function reverseOne(req, s, move, reason) {
  if (move.reversedAt || move.type === "reversal") fail("This record can't be reversed");
  const ownToday = String(move.by) === String(req.user._id) && schoolDay(move.createdAt) === today();
  if (req.user.role !== "admin" && !ownToday)
    fail("Ask an admin to reverse older records or another person's", 403);
  await post(req, s, { item: move.item, type: "reversal", qty: -move.qty, note: reason, reversalOf: move._id });
  move.reversedAt = new Date();
  await move.save({ session: s });
}

// average price paid, ignoring free supplies and reversed receipts
async function unitPrice(item, s) {
  const [r] = await KitchenMove.aggregate([
    { $match: { item: item, type: "receive", cost: { $gt: 0 }, reversedAt: null } },
    { $group: { _id: null, qty: { $sum: "$qty" }, cost: { $sum: "$cost" } } },
  ]).session(s);
  return r ? r.cost / r.qty : 0;
}

// lines: [{ item, qty, pack? }]. pack = pack name, so qty counts packs
async function readLines(lines) {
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

/* ---------- STORE ---------- */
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

const range = (q) => {
  const to = dateOf(q.to);
  const from = dateOf(q.from, addDays(to, -29));
  return { from, to };
};

export const listMoves = handle(async (req, res) => {
  const { from, to } = range(req.query);
  const filter = { date: { $gte: from, $lte: to } };
  if (req.query.type) filter.type = String(req.query.type);
  if (req.query.item) filter.item = checkId(req.query.item);
  res.json({ moves: await KitchenMove.find(filter).populate("item", "name unit")
    .sort({ date: -1, createdAt: -1 }).limit(1000).lean() });
});

/* ---------- HEADCOUNT, MEALS ---------- */
export const getHeadcount = handle(async (req, res) => {
  const date = dateOf(req.query.date);
  const [counts, meals, classes] = await Promise.all([
    headcount(),
    activeMeals(),
    mongoose.model("Class").find().select("name order").sort({ order: 1, name: 1 }).lean(),
  ]);
  const names = new Map(classes.map((c) => [String(c._id), c.name]));
  res.json({
    mode: counts.mode,
    showChooser: counts.mode === "both",
    totals: {
      all: studentsIn(counts, "all"),
      boarder: counts.mode === "day" ? 0 : studentsIn(counts, "boarder"),
      day: counts.mode === "boarding" ? 0 : studentsIn(counts, "day"),
      unmarked: counts.classes.reduce((a, c) => a + c.unmarked, 0),
    },
    classes: classes
      .map((c) => counts.classes.find((x) => x.classId === String(c._id)))
      .filter(Boolean)
      .map((c) => ({ ...c, name: names.get(c.classId) })),
    meals: meals.map((m) => {
      const group = groupFor(counts.mode, m, date);
      return { ...m, defaultGroup: group, eaters: studentsIn(counts, group) };
    }),
  });
});

const mealData = (b) => ({
  name: text(b.name, "the meal name", 40),
  time: timeOf(b.time),
  group: groupOf(b.group),
  weekendGroup: groupOf(b.weekendGroup),
});

export const addMeal = handle(async (req, res) => {
  const data = mealData(req.body);
  const old = await KitchenMeal.findOne({ name: data.name, isActive: false })
    .collation({ locale: "en", strength: 2 });
  const meal = old
    ? await old.set({ ...data, isActive: true }).save()
    : await KitchenMeal.create(data);
  await log(req, "MEAL_ADDED", "KitchenMeal", meal._id, { name: meal.name });
  res.status(201).json({ meal });
});

export const updateMeal = handle(async (req, res) => {
  const meal = await KitchenMeal.findById(checkId(req.params.id));
  if (!meal) fail("Meal not found", 404);
  Object.assign(meal, mealData({ ...meal.toObject(), ...req.body }));
  if (typeof req.body.isActive === "boolean") meal.isActive = req.body.isActive;
  await meal.save();
  await log(req, "MEAL_UPDATED", "KitchenMeal", meal._id, { name: meal.name });
  res.json({ meal });
});

/* ---------- DISHES, MENU ---------- */
const dishData = async (b) => ({
  name: text(b.name, "the dish name"),
  per100: (await readLines(b.per100)).map(({ item, qty }) => ({ item, qty })),
});

export const listDishes = handle(async (req, res) =>
  res.json({ dishes: await KitchenDish.find({ isActive: true })
    .populate("per100.item", "name unit stock").sort({ name: 1 }).lean() }));

export const addDish = handle(async (req, res) => {
  const dish = await KitchenDish.create(await dishData(req.body));
  res.status(201).json({ dish });
});

export const updateDish = handle(async (req, res) => {
  const id = checkId(req.params.id);
  const data = req.body.isActive === false ? { isActive: false } : await dishData(req.body);
  const dish = await KitchenDish.findByIdAndUpdate(id, data, { new: true, runValidators: true });
  if (!dish) fail("Dish not found", 404);
  res.json({ dish });
});

export const getMenu = handle(async (req, res) => {
  const days = await week(dateOf(req.query.from));
  const rules = await KitchenMenu.find({ weekday: { $ne: null } }).lean();
  res.json({ days, rules, shortages: shortages(days) });
});

// { mealId, date, dishId, staffMode, staffDishId, repeat }
export const setMenu = handle(async (req, res) => {
  const meal = checkId(req.body.mealId);
  const date = dateOf(req.body.date);
  const staffMode = STAFF_MODES.includes(req.body.staffMode) ? req.body.staffMode : "same";
  const dish = req.body.dishId ? checkId(req.body.dishId) : null;
  const staffDish = staffMode === "own" && req.body.staffDishId ? checkId(req.body.staffDishId) : null;
  if (!(await KitchenMeal.exists({ _id: meal }))) fail("Meal not found", 404);
  for (const id of [dish, staffDish])
    if (id && !(await KitchenDish.exists({ _id: id, isActive: true }))) fail("Dish not found", 404);
  if (staffMode === "own" && !staffDish) fail("Choose the staff dish");

  const choice = { dish, staffMode, staffDish };
  if (req.body.repeat) {
    if (!dish && !staffDish && staffMode !== "none") fail("Choose a dish");
    await KitchenMenu.findOneAndUpdate(
      { meal, weekday: weekday(date), date: null },
      { ...choice, from: date, paused: false },
      { upsert: true }
    );
    await KitchenMenu.deleteOne({ meal, date });
  } else {
    await KitchenMenu.findOneAndUpdate({ meal, date, weekday: null }, choice, { upsert: true });
  }
  res.json({ ok: true });
});

export const updateRule = handle(async (req, res) => {
  const rule = await KitchenMenu.findByIdAndUpdate(checkId(req.params.id),
    { paused: req.body.paused === true }, { new: true });
  if (!rule) fail("Repeat not found", 404);
  res.json({ rule });
});

export const deleteRule = handle(async (req, res) => {
  await KitchenMenu.deleteOne({ _id: checkId(req.params.id), weekday: { $ne: null } });
  res.json({ ok: true });
});

export const pauseRepeats = handle(async (req, res) => {
  const paused = req.body.paused === true;
  await KitchenMenu.updateMany({ weekday: { $ne: null } }, { paused });
  await log(req, paused ? "MENU_PAUSED" : "MENU_RESUMED", "KitchenMenu");
  res.json({ ok: true });
});

/* ---------- REGULAR SUPPLIES ---------- */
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

/* ---------- OVERVIEW, REPORT ---------- */
export const overview = handle(async (req, res) => {
  const date = today();
  const [days, items, dishes, supplies, received, expiring, counts, issues, staff] = await Promise.all([
    week(date),
    KitchenItem.find({ isActive: true }).lean(),
    KitchenDish.find({ isActive: true }).populate("per100.item", "name unit stock").lean(),
    KitchenSupply.find({ paused: false, days: weekday(date) }).populate("item", "name unit").lean(),
    KitchenMove.find({ date, supply: { $ne: null }, reversedAt: null }).distinct("supply"),
    KitchenMove.find({ type: "receive", reversedAt: null, expiry: { $ne: null, $lte: addDays(date, 7) } })
      .populate("item", "name unit stock").sort({ expiry: 1 }).lean(),
    headcount(),
    KitchenMove.find({ date, type: "issue", reversedAt: null })
      .select("service batch createdAt").sort({ createdAt: 1 }).lean(),
    staffHeadcount(),
  ]);
  const done = new Set(received.map(String));
  const students = studentsIn(counts, "all");
  const everyone = students + staff.total;
  // latest batch per meal, so the Today screen can show "Issued" and undo it
  const issued = new Map();
  for (const m of issues) {
    const eaters = Math.max(issued.get(m.service.meal)?.eaters || 0, m.service.eaters);
    issued.set(m.service.meal, { batch: m.batch, eaters, at: m.createdAt });
  }
  res.json({
    date,
    students,
    staff: staff.total,
    meals: days[0].meals.map((m) => ({ ...m, issued: issued.get(m.name) || null })),
    foods: items.length,
    low: items.filter((i) => i.stock <= i.reorderLevel),
    expiring: expiring.filter((m) => m.item?.stock > 0),
    due: supplies.filter((s) => !done.has(String(s._id)) && !s.skipped.includes(date)),
    canFeed: dishes.flatMap((d) => {
      const lines = d.per100.filter((l) => l.item && l.qty > 0);
      if (!lines.length) return [];
      const [first] = lines
        .map((l) => ({ name: l.item.name, servings: Math.floor((l.item.stock * 100) / l.qty + 1e-9) }))
        .sort((a, b) => a.servings - b.servings);
      return [{ dish: d.name, servings: first.servings, runsOutFirst: first.name,
        schoolMeals: everyone ? round(first.servings / everyone) : 0 }];
    }),
    shortages: shortages(days),
  });
});

export const report = handle(async (req, res) => {
  const { from, to } = range(req.query);
  const moves = await KitchenMove.find({ date: { $gte: from, $lte: to }, reversedAt: null })
    .populate("item", "name unit").lean();
  const meals = new Map(); // a top-up issue must not count the same meal twice
  const staffMeals = new Map();
  const foods = new Map();
  let foodCost = 0, spent = 0;
  for (const m of moves) {
    if (m.type === "receive") spent += m.cost;
    if (m.type === "issue") {
      foodCost += m.cost;
      const key = `${m.date}|${m.service.meal}`;
      meals.set(key, Math.max(meals.get(key) || 0, m.service.eaters));
      staffMeals.set(key, Math.max(staffMeals.get(key) || 0, m.service.staff || 0));
    }
    if (["receive", "issue", "waste"].includes(m.type) && m.item) {
      const key = String(m.item._id);
      const row = foods.get(key) || {
        name: m.item.name, unit: m.item.unit, receive: 0, issue: 0, waste: 0, free: {},
      };
      row[m.type] = round(row[m.type] + Math.abs(m.qty));
      if (m.type === "receive" && m.origin && m.origin !== "bought")
        row.free[m.origin] = round((row.free[m.origin] || 0) + m.qty);
      foods.set(key, row);
    }
  }
  const served = [...meals.values()].reduce((a, b) => a + b, 0);
  const staffServed = [...staffMeals.values()].reduce((a, b) => a + b, 0);
  res.json({
    from, to, served, staffServed, spent: round(spent), foodCost: round(foodCost),
    costPerMeal: served ? round(foodCost / served) : 0,
    foods: [...foods.values()].sort((a, b) => a.name.localeCompare(b.name)),
  });
});

/* ---------- ACCESS, SWITCH, ACTIVITY ---------- */
export const listStaff = handle(async (req, res) =>
  res.json({ staff: await User.find({ role: { $in: [...SWITCHERS, "kitchen"] }, isActive: true })
    .select("fullName role moderatorTitle extraRoles").sort({ fullName: 1 }).lean() }));

export const setKitchenAccess = handle(async (req, res) => {
  const on = req.body.kitchen === true;
  const user = await User.findOneAndUpdate(
    { _id: checkId(req.params.userId), role: { $in: SWITCHERS } },
    on ? { $addToSet: { extraRoles: "kitchen" } } : { $pull: { extraRoles: "kitchen" } },
    { new: true }
  );
  if (!user) fail("Staff member not found", 404);
  await log(req, on ? "ACCESS_GRANTED" : "ACCESS_REMOVED", "User", user._id, { name: user.fullName });
  res.json({ user });
});

export const logSwitch = handle(async (req, res) => {
  await log(req, "DASHBOARD_SWITCH", "User", req.user._id, { to: optional(req.body.to, 20) || "kitchen" });
  res.json({ ok: true });
});

export const listActivity = handle(async (req, res) =>
  res.json({ logs: await AuditLog.find({ action: /^KITCHEN_/ }).sort({ createdAt: -1 }).limit(500).lean() }));
