// Overview and report
import { KitchenItem, KitchenDish, KitchenSupply, KitchenMove } from "../../models/KitchenRecords.js";
import { handle, round, today, addDays, weekday, range } from "./shared.js";
import { headcount, studentsIn, staffHeadcount } from "./headcount.js";
import { week, shortages } from "./planner.js";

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
