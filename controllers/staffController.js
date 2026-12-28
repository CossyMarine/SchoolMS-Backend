// controllers/staffController.js
import bcrypt from "bcryptjs";
import crypto from "crypto";
import mongoose from "mongoose";
import User from "../models/User.js";
import Teacher from "../models/Teacher.js";
import { logAction } from "../models/AuditLog.js";

const STAFF_ROLES = ["admin", "teacher", "librarian", "moderator", "kitchen", "gate"];
const PERMISSION_KEYS = [
  "admissions", "fees", "remedialFees", "messaging", "attendance",
  "results", "library", "staffManagement", "settings",
];
// which roles may keep each extra dashboard
const EXTRA_ROLE_HOLDERS = {
  librarian: ["teacher"],
  sports: ["teacher", "moderator", "librarian"],
  kitchen: ["teacher", "moderator"],
  gate: ["teacher", "moderator"],
  secretary: ["teacher", "moderator"],
};

const bad = (res, message, status = 400) => res.status(status).json({ message });
const fail = (res, message, err) => res.status(500).json({ message, error: err.message });

// no look-alike characters (0/O, 1/l/I) so it can be read out over the phone
const TEMP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const tempPassword = () =>
  Array.from({ length: 10 }, () => TEMP_ALPHABET[crypto.randomInt(TEMP_ALPHABET.length)]).join("");

const teacherInfo = (t) =>
  t
    ? {
        id: t._id,
        staffId: t.staffId,
        assignmentCount: t.assignments?.length || 0,
        classTeacherOf: t.classTeacherOf?.class?.name
          ? { name: t.classTeacherOf.class.name, stream: t.classTeacherOf.stream || "" }
          : null,
      }
    : null;

const shape = (u, t) => ({
  id: u._id,
  _id: u._id, // the Overview tab keys rows on _id
  fullName: u.fullName,
  role: u.role,
  moderatorTitle: u.moderatorTitle,
  email: u.email,
  phone: u.phone,
  isActive: u.isActive,
  permissions: u.permissions,
  extraRoles: u.extraRoles || [],
  lastLoginAt: u.lastLoginAt,
  teacher: teacherInfo(t),
});

const teachersByUser = async (userIds) => {
  if (!userIds.length) return new Map();
  const docs = await Teacher.find({ user: { $in: userIds } })
    .populate("classTeacherOf.class", "name")
    .lean();
  return new Map(docs.map((t) => [String(t.user), t]));
};

// GET /api/auth/staff
export const listStaff = async (req, res) => {
  try {
    const users = await User.find({ role: { $in: STAFF_ROLES } })
      .sort({ role: 1, fullName: 1 })
      .lean();
    const teachers = await teachersByUser(users.filter((u) => u.role === "teacher").map((u) => u._id));
    res.json(users.map((u) => shape(u, teachers.get(String(u._id)))));
  } catch (err) {
    fail(res, "Failed to load staff", err);
  }
};

// POST /api/auth/staff
export const createStaff = async (req, res) => {
  let user;
  try {
    const { fullName, method, contact, password, role, moderatorTitle, staffId, permissions } = req.body;

    if (!fullName?.trim() || !contact?.trim() || !password) {
      return bad(res, "Name, contact and password are required");
    }
    if (!STAFF_ROLES.includes(role)) return bad(res, "Invalid role");
    if (role === "admin" && req.user.role !== "admin") {
      return bad(res, "Only an admin can create another admin", 403);
    }
    if (password.length < 8) return bad(res, "Password must be at least 8 characters");
    if (role === "teacher" && !staffId?.trim()) return bad(res, "Staff ID is required for teachers");

    const isEmail = method !== "phone";
    const value = isEmail ? contact.trim().toLowerCase() : contact.trim();
    if (await User.findOne(isEmail ? { email: value } : { phone: value })) {
      return bad(res, `That ${isEmail ? "email" : "phone number"} is already in use`, 409);
    }
    if (role === "teacher" && (await Teacher.findOne({ staffId: staffId.trim() }))) {
      return bad(res, "Staff ID already in use", 409);
    }

    const perms = {};
    if (role === "moderator") {
      PERMISSION_KEYS.forEach((k) => { perms[k] = !!permissions?.[k]; });
    }

    user = await User.create({
      fullName: fullName.trim(),
      [isEmail ? "email" : "phone"]: value,
      password: await bcrypt.hash(password, 10),
      role,
      moderatorTitle: role === "moderator" ? moderatorTitle?.trim() : undefined,
      ...(role === "moderator" ? { permissions: perms } : {}),
    });

    let teacher = null;
    if (role === "teacher") {
      teacher = await Teacher.create({ user: user._id, staffId: staffId.trim() });
    }

    await logAction({ actor: req.user, action: "STAFF_CREATED", targetType: "User", targetId: user._id, details: { role }, req });
    res.status(201).json(shape(user, teacher));
  } catch (err) {
    if (user) await User.findByIdAndDelete(user._id).catch(() => {}); // roll back half-created account
    fail(res, "Failed to create account", err);
  }
};

// PATCH /api/auth/staff/:id  { fullName, email, phone, role, moderatorTitle, staffId, permissions }
export const updateStaff = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return bad(res, "Invalid staff member");
    const user = await User.findById(req.params.id);
    if (!user || !STAFF_ROLES.includes(user.role)) return bad(res, "Staff member not found", 404);

    const actor = req.user;
    const isSelf = String(user._id) === String(actor._id);
    if (user.role === "admin" && actor.role !== "admin") {
      return bad(res, "Only an admin can edit an admin account", 403);
    }

    const { fullName, email, phone, role, moderatorTitle, staffId, permissions } = req.body;

    // ---- role ----
    const nextRole = role ?? user.role;
    if (!STAFF_ROLES.includes(nextRole)) return bad(res, "Invalid role");
    if (nextRole !== user.role) {
      if (isSelf) return bad(res, "You can't change your own role");
      if (nextRole === "admin" && actor.role !== "admin") return bad(res, "Only an admin can make someone an admin", 403);
    }

    // ---- name ----
    if (fullName !== undefined) {
      if (!String(fullName).trim()) return bad(res, "Name can't be empty");
      user.fullName = String(fullName).trim();
    }

    // ---- contact (at least one way to sign in must remain) ----
    const nextEmail = email !== undefined ? String(email).trim().toLowerCase() : user.email || "";
    const nextPhone = phone !== undefined ? String(phone).trim() : user.phone || "";
    if (!nextEmail && !nextPhone) return bad(res, "Keep at least an email or a phone number so they can sign in");
    if (nextEmail && !/^\S+@\S+\.\S+$/.test(nextEmail)) return bad(res, "Enter a valid email address");
    if (nextEmail !== (user.email || "") && nextEmail && (await User.exists({ email: nextEmail, _id: { $ne: user._id } }))) {
      return bad(res, "That email is already in use", 409);
    }
    if (nextPhone !== (user.phone || "") && nextPhone && (await User.exists({ phone: nextPhone, _id: { $ne: user._id } }))) {
      return bad(res, "That phone number is already in use", 409);
    }
    user.email = nextEmail || undefined;
    user.phone = nextPhone || undefined;

    // ---- teacher profile ----
    let teacher = await Teacher.findOne({ user: user._id });
    let teacherDirty = false;

    if (user.role === "teacher" && nextRole !== "teacher" && teacher) {
      if (teacher.assignments?.length || teacher.classTeacherOf?.class) {
        return bad(res, "Remove this teacher's subject assignments and class-teacher role first, then change the role");
      }
      teacher.isActive = false; // keep the record, just retire it
      teacherDirty = true;
    }

    if (nextRole === "teacher") {
      const sid = staffId !== undefined ? String(staffId).trim() : teacher?.staffId;
      if (!sid) return bad(res, "Staff ID is required for teachers");
      if (!teacher || teacher.staffId !== sid) {
        const dup = { staffId: sid };
        if (teacher?._id) dup._id = { $ne: teacher._id };
        if (await Teacher.exists(dup)) return bad(res, "Staff ID already in use", 409);
      }
      if (!teacher) teacher = new Teacher({ user: user._id, staffId: sid, assignments: [] });
      else teacher.staffId = sid;
      teacher.isActive = user.isActive;
      teacherDirty = true;
    }

    // ---- moderator title + permissions ----
    if (nextRole === "moderator") {
      if (moderatorTitle !== undefined) user.moderatorTitle = String(moderatorTitle).trim();
      if (permissions) {
        if (isSelf && actor.role !== "admin") return bad(res, "You can't change your own access", 403);
        const next = {};
        PERMISSION_KEYS.forEach((k) => { next[k] = !!permissions[k]; });
        if (actor.role !== "admin") {
          // a delegate can't hand out access they don't hold themselves
          const escalating = PERMISSION_KEYS.find((k) => next[k] && !user.permissions?.[k] && !actor.permissions?.[k]);
          if (escalating) return bad(res, "You can only grant access that you have yourself", 403);
        }
        user.permissions = next;
      }
    } else {
      user.moderatorTitle = undefined;
      user.permissions = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, false]));
    }

    // drop extra dashboards the new role can't hold
    user.extraRoles = (user.extraRoles || []).filter((r) => EXTRA_ROLE_HOLDERS[r]?.includes(nextRole));

    user.role = nextRole;
    await user.save();
    if (teacherDirty) await teacher.save();

    await logAction({
      actor,
      action: "STAFF_UPDATED",
      targetType: "User",
      targetId: user._id,
      details: { role: nextRole, fields: Object.keys(req.body) },
      req,
    });

    const fresh = (await teachersByUser([user._id])).get(String(user._id));
    res.json(shape(user, fresh));
  } catch (err) {
    fail(res, "Failed to update staff member", err);
  }
};

// PATCH /api/auth/staff/:id/status  (toggles active / disabled)
export const toggleStaffStatus = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user || !STAFF_ROLES.includes(user.role)) {
      return bad(res, "Staff member not found", 404);
    }
    if (String(user._id) === String(req.user._id)) {
      return bad(res, "You can't deactivate your own account");
    }
    if (user.role === "admin" && req.user.role !== "admin") {
      return bad(res, "Only an admin can change an admin account", 403);
    }

    user.isActive = !user.isActive;
    await user.save();
    await Teacher.updateOne({ user: user._id }, { isActive: user.isActive });

    await logAction({
      actor: req.user,
      action: user.isActive ? "STAFF_ACTIVATED" : "STAFF_DEACTIVATED",
      targetType: "User",
      targetId: user._id,
      req,
    });

    const t = (await teachersByUser([user._id])).get(String(user._id));
    res.json(shape(user, t));
  } catch (err) {
    fail(res, "Failed to update status", err);
  }
};

// POST /api/auth/staff/:id/reset-password  { password? }
// No password supplied -> a random temporary one is generated and returned ONCE.
export const resetStaffPassword = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return bad(res, "Invalid staff member");
    const user = await User.findById(req.params.id);
    if (!user || !STAFF_ROLES.includes(user.role)) return bad(res, "Staff member not found", 404);

    if (String(user._id) === String(req.user._id)) {
      return bad(res, "Use Settings → Security to change your own password");
    }
    if (user.role === "admin" && req.user.role !== "admin") {
      return bad(res, "Only an admin can reset an admin's password", 403);
    }

    let password = req.body.password;
    let generated = false;
    if (password === undefined || password === "") {
      password = tempPassword();
      generated = true;
    } else if (String(password).length < 8) {
      return bad(res, "Password must be at least 8 characters");
    }

    user.password = await bcrypt.hash(String(password), 10);
    await user.save();

    await logAction({ actor: req.user, action: "STAFF_PASSWORD_RESET", targetType: "User", targetId: user._id, req });
    res.json({ message: "Password reset", ...(generated ? { tempPassword: password } : {}) });
  } catch (err) {
    fail(res, "Failed to reset password", err);
  }
};
