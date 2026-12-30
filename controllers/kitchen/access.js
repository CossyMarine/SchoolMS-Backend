// Staff access, dashboard switch and activity
import User from "../../models/User.js";
import AuditLog from "../../models/AuditLog.js";
import { SWITCHERS, fail, handle, log, checkId, optional } from "./shared.js";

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
