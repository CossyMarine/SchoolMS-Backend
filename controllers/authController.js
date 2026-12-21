// controllers/authController.js
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import User from "../models/User.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import { logAction } from "../models/AuditLog.js";

const signToken = (userId) =>
  jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: "7d" });

const cookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  maxAge: 7 * 24 * 60 * 60 * 1000,
};

// email or phone first, then admission number, then staff ID
export const findUserByIdentifier = async (identifier, select = "") => {
  const value = String(identifier || "").trim();
  if (!value) return null;

  const direct = await User.findOne({
    $or: [{ email: value.toLowerCase() }, { phone: value }],
  }).select(select);
  if (direct) return direct;

  const student = await Student.findOne({ admissionNumber: value }).select("user").lean();
  if (student?.user) return User.findById(student.user).select(select);

  const teacher = await Teacher.findOne({ staffId: value }).select("user").lean();
  if (teacher?.user) return User.findById(teacher.user).select(select);

  return null;
};

// POST /api/auth/login
export const login = async (req, res) => {
  try {
    const { identifier, password } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ message: "Credentials required" });
    }

    const user = await findUserByIdentifier(identifier, "+password");
    if (!user || !(await bcrypt.compare(String(password), user.password))) {
      return res.status(401).json({ message: "Invalid credentials" });
    }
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

// GET /api/auth/me
export const getMe = async (req, res) => {
  res.json({ user: req.user });
};

// POST /api/auth/logout
export const logout = async (req, res) => {
  res.clearCookie("token", cookieOptions);
  res.json({ message: "Logged out" });
};
