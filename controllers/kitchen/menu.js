// Dishes, menu and weekly repeats
import { KitchenMeal, KitchenDish, KitchenMenu, STAFF_MODES } from "../../models/KitchenRecords.js";
import { fail, handle, log, checkId, text, dateOf, weekday } from "./shared.js";
import { readLines } from "./ledger.js";
import { week, shortages } from "./planner.js";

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
