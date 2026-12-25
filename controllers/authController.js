// controllers/authController.js
import crypto from "crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import User from "../models/User.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import { logAction } from "../models/AuditLog.js";
import { phoneVariants } from "../utils/phone.js";

const signToken = (userId) =>
  jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: "7d" });

const cookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  maxAge: 7 * 24 * 60 * 60 * 1000,
};

const tidy = (v) => String(v || "").trim().replace(/\s+/g, " ").toLowerCase();

// staff: email, phone or staff ID
export const findUserByIdentifier = async (identifier, select = "") => {
  const value = String(identifier || "").trim();
  if (!value) return null;

  // an exact match wins over another spelling of the same number
  const direct =
    (await User.findOne({ $or: [{ email: value.toLowerCase() }, { phone: value }] }).select(select)) ||
    (await User.findOne({ phone: { $in: phoneVariants(value) } }).select(select));
  if (direct) return direct;

  const teacher = await Teacher.findOne({ staffId: value }).select("user").lean();
  return teacher?.user ? User.findById(teacher.user).select(select) : null;
};

// students and parents: full name + admission number
const findStudentLogin = async (fullName, admissionNumber) => {
  const student = await Student.findOne({ admissionNumber: String(admissionNumber).trim() })
    .collation({ locale: "en", strength: 2 }); // ignores upper/lower case
  if (!student || student.status !== "active") return null;

  const name = `${student.firstName} ${student.lastName}`;
  if (tidy(name) !== tidy(fullName)) return null;

  const existing = student.user && (await User.findOne({ _id: student.user, role: "student" }));
  if (existing) return existing;

  // first sign-in: create the portal account behind the scenes
  const user = await User.create({
    fullName: name,
    role: "student",
    password: await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10),
  });
  const linked = await Student.updateOne(
    { _id: student._id, user: student.user ?? null },
    { user: user._id }
  );
  if (linked.modifiedCount) return user;

  // another sign-in linked one first
  await user.deleteOne();
  const fresh = await Student.findById(student._id).select("user").lean();
  return User.findById(fresh.user);
};

/** POST /api/auth/login */
export const login = async (req, res) => {
  try {
    const { identifier, password } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ message: "Credentials required" });
    }

    let user = await findUserByIdentifier(identifier, "+password");
    // student accounts only ever sign in by name + admission number
    if (user && (user.role === "student" || !(await bcrypt.compare(String(password), user.password)))) {
      user = null;
    }
    if (!user) user = await findStudentLogin(identifier, password);

    if (!user) return res.status(401).json({ message: "Invalid credentials" });
    if (!user.isActive) {
      return res.status(403).json({ message: "Account is disabled — contact the school" });
    }

    user.lastLoginAt = new Date();
    await user.save();

    res.cookie("token", signToken(user._id), cookieOptions);
    await logAction({ actor: user, action: "USER_LOGIN", targetType: "User", targetId: user._id, req });

    const { password: _pw, ...safeUser } = user.toObject();
    res.json({ user: safeUser });
  } catch (err) {
    res.status(500).json({ message: "Login failed", error: err.message });
  }
};

/** GET /api/auth/me */
export const getMe = async (req, res) => {
  res.json({ user: req.user });
};

/** POST /api/auth/logout */
export const logout = async (req, res) => {
  res.clearCookie("token", cookieOptions);
  res.json({ message: "Logged out" });
};
