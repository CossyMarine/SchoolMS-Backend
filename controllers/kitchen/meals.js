// Headcount and meals
import mongoose from "mongoose";
import "../../models/Class.js"; // registers the "Class" model used below
import { KitchenMeal } from "../../models/KitchenRecords.js";
import { fail, handle, log, checkId, text, timeOf, groupOf, dateOf } from "./shared.js";
import { headcount, studentsIn, groupFor } from "./headcount.js";
import { activeMeals } from "./planner.js";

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
