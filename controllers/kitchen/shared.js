import mongoose from "mongoose";
import { logAction } from "../../models/AuditLog.js";
import { GROUPS, ORIGINS } from "../../models/KitchenRecords.js";

/* ---------- ACCESS ---------- */
export const SWITCHERS = ["teacher", "moderator"];
export const isKitchenStaff = (u) =>
  u.role === "admin" || u.role === "kitchen" ||
  (SWITCHERS.includes(u.role) && u.extraRoles?.includes("kitchen"));

/* ---------- HELPERS ---------- */
export const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
export const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "Already recorded. Refresh and check" });
    const bad = ["ValidationError", "CastError"].includes(err.name);
    const status = err.status || (bad ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: err.status ? err.message : bad ? "Check the details" : "Kitchen request failed" });
  }
};
export const tx = async (fn) => {
  let out;
  await mongoose.connection.transaction(async (s) => { out = await fn(s); });
  return out;
};
export const log = (req, action, targetType, targetId, details) =>
  logAction({ actor: req.user, req, action: `KITCHEN_${action}`, targetType, targetId, details });

export const checkId = (id) => (mongoose.isValidObjectId(id) ? id : fail("Invalid id"));
export const round = (n) => Math.round(n * 1000) / 1000;
export const text = (v, label, max = 80) => {
  const s = String(v ?? "").trim();
  return s && s.length <= max ? s : fail(`Enter ${label}`);
};
export const optional = (v, max = 200) => String(v ?? "").trim().slice(0, max);
export const positive = (v, label = "a quantity above zero") => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 1e9 ? round(n) : fail(`Enter ${label}`);
};
export const zeroUp = (v = 0) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1e9 ? round(n) : fail("Numbers can't be negative");
};
export const schoolDay = (d = new Date()) =>
  d.toLocaleDateString("en-CA", { timeZone: process.env.SCHOOL_TZ || "Africa/Nairobi" });
export const today = () => schoolDay();
export const dateOf = (v, fallback = today()) => {
  const s = v || fallback;
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : fail("Invalid date");
};
export const timeOf = (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : fail("Invalid time"));
export const groupOf = (v) => (GROUPS.includes(v) ? v : fail("Choose who is eating"));
export const originOf = (v) => (ORIGINS.includes(v || "bought") ? v || "bought" : fail("Choose where the food is from"));
export const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
export const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();

export const range = (q) => {
  const to = dateOf(q.to);
  const from = dateOf(q.from, addDays(to, -29));
  return { from, to };
};
