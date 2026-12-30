// Meals, weekly menu and shortages
import { KitchenMeal, KitchenDish, KitchenMenu } from "../../models/KitchenRecords.js";
import { today, addDays, weekday, round } from "./shared.js";
import { headcount, studentsIn, staffHeadcount, groupFor } from "./headcount.js";

export async function activeMeals() {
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

export async function week(from) {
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

export function shortages(days) {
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
