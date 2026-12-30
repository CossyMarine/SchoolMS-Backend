// Who is eating
import User from "../../models/User.js";
import School from "../../models/School.js";
import Student from "../../models/Student.js";
import { SupportStaff, StaffMealPref } from "../../models/SupportStaff.js";
import { schoolModeOf } from "../../utils/dormAllocation.js";
import { weekday } from "./shared.js";

const STAFF_ROLES = ["admin", "teacher", "librarian", "moderator", "kitchen", "gate"];

export async function headcount() {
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

export const studentsIn = ({ classes }, group, classIds = []) =>
  classes
    .filter((c) => !classIds.length || classIds.includes(c.classId))
    .reduce((sum, c) => sum + (
      group === "all" ? c.boarder + c.day + c.unmarked
        : group === "none" ? 0 : c[group]), 0);

// everyone on the staff eats unless switched off under Staff meals
export async function staffHeadcount() {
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
export function groupFor(mode, meal, date) {
  const g = [0, 6].includes(weekday(date)) ? meal.weekendGroup : meal.group;
  if (mode === "day") return g === "boarder" || g === "none" ? "none" : "all";
  if (mode === "boarding") return g === "day" || g === "none" ? "none" : "all";
  return g;
}
