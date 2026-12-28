import { EventEmitter } from "node:events";
import mongoose from "mongoose";
import { logAction } from "../models/AuditLog.js";

export const deskBus = new EventEmitter();
export const TZ = process.env.SCHOOL_TZ || "Africa/Nairobi";
export const dayOf = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
export const timeOf = (d = new Date()) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

export const SWITCHERS = ["teacher", "moderator"];
export const isDesk = (u) =>
  u.role === "admin" || (SWITCHERS.includes(u.role) && !!u.extraRoles?.includes("secretary"));

export const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
export const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "This was already handled" });
    const bad = ["ValidationError", "CastError"].includes(err.name);
    const status = err.status || (bad ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: err.status ? err.message : bad ? "Check the details" : "Request failed" });
  }
};
export const clean = (v, max = 200) => String(v ?? "").trim().slice(0, max);
export const checkId = (id) => (mongoose.isValidObjectId(id) ? id : fail("Invalid id"));
export const escapeRx = (v) => clean(v, 60).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const audit = (req, { area = "desk", cat, action, who = "", changes = [], why = "" }) =>
  logAction({
    actor: req.user, req, targetType: "Desk",
    action: `DESK_${cat.toUpperCase()}`,
    details: { area, cat, action, who, changes, why },
  });
export const diff = (before, after, keys) =>
  keys.filter((k) => String(before?.[k] ?? "") !== String(after[k] ?? ""))
    .map((k) => [k, String(before?.[k] ?? ""), String(after[k] ?? "")]);
