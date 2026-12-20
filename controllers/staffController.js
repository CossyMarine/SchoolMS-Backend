// controllers/staffController.js
import bcrypt from "bcryptjs";
import User from "../models/User.js";
import Teacher from "../models/Teacher.js";

const STAFF_ROLES = ["admin", "teacher", "librarian", "moderator"];
const PERMISSION_KEYS = [
  "admissions", "fees", "remedialFees", "messaging", "attendance",
  "results", "library", "staffManagement", "settings",
];

const shape = (u) => ({
  id: u._id,
  _id: u._id, // the Overview tab keys rows on _id
  fullName: u.fullName,
  role: u.role,
  moderatorTitle: u.moderatorTitle,
  email: u.email,
  phone: u.phone,
  isActive: u.isActive,
  permissions: u.permissions,
});

// GET /api/auth/staff
export const listStaff = async (req, res) => {
  try {
    const users = await User.find({ role: { $in: STAFF_ROLES } })
      .sort({ role: 1, fullName: 1 })
      .lean();
    res.json(users.map(shape));
  } catch (err) {
    res.status(500).json({ message: "Failed to load staff", error: err.message });
  }
};

// POST /api/auth/staff
export const createStaff = async (req, res) => {
  let user;
  try {
    const { fullName, method, contact, password, role, moderatorTitle, staffId, permissions } = req.body;

    if (!fullName?.trim() || !contact?.trim() || !password) {
      return res.status(400).json({ message: "Name, contact and password are required" });
    }
    if (!STAFF_ROLES.includes(role)) return res.status(400).json({ message: "Invalid role" });
    if (role === "admin" && req.user.role !== "admin") {
      return res.status(403).json({ message: "Only an admin can create another admin" });
    }
    if (password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }
    if (role === "teacher" && !staffId?.trim()) {
      return res.status(400).json({ message: "Staff ID is required for teachers" });
    }

    const isEmail = method !== "phone";
    const value = isEmail ? contact.trim().toLowerCase() : contact.trim();
    if (await User.findOne(isEmail ? { email: value } : { phone: value })) {
      return res.status(409).json({ message: `That ${isEmail ? "email" : "phone number"} is already in use` });
    }
    if (role === "teacher" && (await Teacher.findOne({ staffId: staffId.trim() }))) {
      return res.status(409).json({ message: "Staff ID already in use" });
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

    if (role === "teacher") {
      await Teacher.create({ user: user._id, staffId: staffId.trim() });
    }

    res.status(201).json(shape(user));
  } catch (err) {
    if (user) await User.findByIdAndDelete(user._id).catch(() => {}); // roll back half-created account
    res.status(500).json({ message: "Failed to create account", error: err.message });
  }
};

// PATCH /api/auth/staff/:id/status  (toggles active / disabled)
export const toggleStaffStatus = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user || !STAFF_ROLES.includes(user.role)) {
      return res.status(404).json({ message: "Staff member not found" });
    }
    if (String(user._id) === String(req.user._id)) {
      return res.status(400).json({ message: "You can't deactivate your own account" });
    }
    if (user.role === "admin" && req.user.role !== "admin") {
      return res.status(403).json({ message: "Only an admin can change an admin account" });
    }

    user.isActive = !user.isActive;
    await user.save();
    await Teacher.updateOne({ user: user._id }, { isActive: user.isActive });

    res.json(shape(user));
  } catch (err) {
    res.status(500).json({ message: "Failed to update status", error: err.message });
  }
};
