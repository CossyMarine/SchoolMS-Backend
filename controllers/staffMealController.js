// controllers/staffMealController.js
import mongoose from "mongoose";
import User from "../models/User.js";
import { logAction } from "../models/AuditLog.js";
import { KitchenMeal } from "../models/KitchenRecords.js";
import { SupportStaff, StaffMealPref } from "../models/SupportStaff.js";

const STAFF_ROLES = ["admin", "teacher", "librarian", "moderator", "kitchen", "gate"];

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    const bad = ["ValidationError", "CastError"].includes(err.name);
    const status = err.status || (bad ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: err.status ? err.message : bad ? "Check the details" : "Staff request failed" });
  }
};
const checkId = (id) => (mongoose.isValidObjectId(id) ? id : fail("Invalid id"));
const clean = (v, max) => String(v ?? "").trim().slice(0, max);

/* ---------- SUPPORT STAFF ---------- */
const supportData = (b) => ({
  fullName: clean(b.fullName, 80) || fail("Enter the name"),
  jobTitle: clean(b.jobTitle, 60) || fail("Enter the job"),
  phone: clean(b.phone, 20),
});

export const listSupport = handle(async (req, res) =>
  res.json({ staff: await SupportStaff.find().sort({ isActive: -1, fullName: 1 }).lean() }));

export const addSupport = handle(async (req, res) => {
  const person = await SupportStaff.create(supportData(req.body));
  await logAction({
    actor: req.user, req, action: "SUPPORT_STAFF_ADDED", targetType: "SupportStaff",
    targetId: person._id, details: { name: person.fullName },
  });
  res.status(201).json({ person });
});

export const updateSupport = handle(async (req, res) => {
  const person = await SupportStaff.findById(checkId(req.params.id));
  if (!person) fail("Staff member not found", 404);
  Object.assign(person, supportData({ ...person.toObject(), ...req.body }));
  if (typeof req.body.isActive === "boolean") person.isActive = req.body.isActive;
  await person.save();
  await logAction({
    actor: req.user, req, action: "SUPPORT_STAFF_UPDATED", targetType: "SupportStaff",
    targetId: person._id, details: { name: person.fullName, isActive: person.isActive },
  });
  res.json({ person });
});

/* ---------- STAFF MEALS ---------- */
async function eatingList() {
  const [users, support, meals, prefs] = await Promise.all([
    User.find({ role: { $in: STAFF_ROLES }, isActive: true }).select("fullName role moderatorTitle").lean(),
    SupportStaff.find({ isActive: true }).lean(),
    KitchenMeal.find({ isActive: true }).sort({ time: 1 }).select("name time").lean(),
    StaffMealPref.find().lean(),
  ]);
  const byPerson = new Map(prefs.map((p) => [String(p.person), p]));
  const row = (p, title) => {
    const pref = byPerson.get(String(p._id));
    const off = new Set((pref?.off || []).map(String));
    return {
      _id: p._id,
      fullName: p.fullName,
      title,
      on: pref?.offAll ? [] : meals.map((m) => String(m._id)).filter((id) => !off.has(id)),
    };
  };
  const staff = [
    ...users.map((u) => row(u, u.role === "moderator" ? u.moderatorTitle || "Moderator" : u.role)),
    ...support.map((s) => row(s, s.jobTitle)),
  ].sort((a, b) => a.fullName.localeCompare(b.fullName));
  return { meals, staff };
}

export const listStaffMeals = handle(async (req, res) => res.json(await eatingList()));

// { on: [mealId] } = the meals this person eats
export const setStaffMeals = handle(async (req, res) => {
  const person = checkId(req.params.id);
  const known = (await User.exists({ _id: person, role: { $in: STAFF_ROLES } }))
    || (await SupportStaff.exists({ _id: person }));
  if (!known) fail("Staff member not found", 404);

  const on = new Set((Array.isArray(req.body.on) ? req.body.on : []).map(String));
  const meals = await KitchenMeal.find({ isActive: true }).select("_id").lean();
  const off = meals.map((m) => m._id).filter((id) => !on.has(String(id)));
  const offAll = meals.length > 0 && off.length === meals.length;

  await StaffMealPref.findOneAndUpdate({ person }, { off, offAll }, { upsert: true });
  await logAction({
    actor: req.user, req, action: "KITCHEN_STAFF_MEALS_SET", targetType: "StaffMealPref",
    targetId: person, details: { mealsOn: meals.length - off.length },
  });
  res.json({ ok: true });
});
