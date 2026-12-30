import mongoose from "mongoose";
import { logAction } from "../../models/AuditLog.js";

/* ---------- ACCESS ---------- */
export const STAFF = ["teacher", "moderator", "librarian"];
export const isSportsStaff = (u) =>
  u.role === "admin" || (STAFF.includes(u.role) && u.extraRoles?.includes("sports"));
export const isFinance = (u) =>
  u.role === "admin" || (u.role === "moderator" && u.permissions?.fees);

/* ---------- HELPERS ---------- */
export const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
export const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "Already recorded. Refresh and check" });
    const bad = ["ValidationError", "CastError"].includes(err.name);
    const status = err.status || (bad ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: err.status ? err.message : bad ? "Check the details" : "Sports request failed" });
  }
};
export const tx = async (fn) => {
  let out;
  await mongoose.connection.transaction(async (s) => { out = await fn(s); });
  return out;
};
export const log = (req, action, targetType, targetId, details) =>
  logAction({ actor: req.user, req, action: `SPORTS_${action}`, targetType, targetId, details });

export const checkId = (id) => mongoose.isValidObjectId(id) || fail("Invalid id");
export const whole = (v, min = 0) => {
  const n = Number(v ?? 0);
  return Number.isInteger(n) && n >= min ? n : fail("Quantities must be whole numbers");
};
export const money = (v) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : fail("Invalid amount");
};
export const need = (v, message) => String(v ?? "").trim() || fail(message);
