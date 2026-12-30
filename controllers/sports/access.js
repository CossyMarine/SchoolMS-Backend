// Staff access, dashboard switch and activity
import User from "../../models/User.js";
import AuditLog from "../../models/AuditLog.js";
import { STAFF, fail, handle, log, checkId } from "./shared.js";

export const listStaff = handle(async (req, res) =>
  res.json({ staff: await User.find({ role: { $in: STAFF }, isActive: true })
    .select("fullName role moderatorTitle extraRoles").sort({ fullName: 1 }).lean() }));

export const setSportsAccess = handle(async (req, res) => {
  checkId(req.params.userId);
  const on = req.body.sports === true;
  const user = await User.findOneAndUpdate({ _id: req.params.userId, role: { $in: STAFF } },
    on ? { $addToSet: { extraRoles: "sports" } } : { $pull: { extraRoles: "sports" } }, { new: true });
  if (!user) fail("Staff member not found", 404);
  await log(req, on ? "ACCESS_GRANTED" : "ACCESS_REMOVED", "User", user._id, { name: user.fullName });
  res.json({ user });
});

export const logSwitch = handle(async (req, res) => {
  await log(req, "DASHBOARD_SWITCH", "User", req.user._id, { to: String(req.body.to || "sports") });
  res.json({ ok: true });
});

export const listActivity = handle(async (req, res) =>
  res.json({ logs: await AuditLog.find({ action: /^SPORTS_/ }).sort({ createdAt: -1 }).limit(500).lean() }));
