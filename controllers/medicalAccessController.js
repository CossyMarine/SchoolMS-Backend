// controllers/medicalAccessController.js — who may see medical records
import mongoose from "mongoose";
import Student from "../models/Student.js";
import User from "../models/User.js";
import { logAction } from "../models/AuditLog.js";

const GRANTABLE = ["teacher", "moderator", "librarian"];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const medicalStaff = (req, res, next) => {
  const { role, medicalAccess } = req.user;
  if (role === "admin" || (GRANTABLE.includes(role) && medicalAccess)) return next();
  res.status(403).json({ message: "You don't have access to medical records" });
};

// GET /api/students/medical/search?q=  — only the basics needed to pick a learner
export const searchForMedical = async (req, res) => {
  try {
    const tokens = String(req.query.q || "").trim().slice(0, 60).split(/\s+/).filter(Boolean);
    if (tokens.join("").length < 2) return res.json({ students: [] });

    const students = await Student.find({
      status: "active",
      $and: tokens.map((t) => {
        const rx = new RegExp(escapeRegex(t), "i");
        return { $or: [{ firstName: rx }, { lastName: rx }, { admissionNumber: rx }] };
      }),
    })
      .select("firstName lastName admissionNumber class stream")
      .populate("class", "name")
      .sort({ firstName: 1 })
      .limit(20)
      .lean();

    res.json({ students });
  } catch {
    res.status(500).json({ message: "Search failed" });
  }
};

// GET /api/students/medical/staff  (admin)
export const listMedicalStaff = async (req, res) => {
  try {
    const staff = await User.find({ role: { $in: GRANTABLE }, isActive: true })
      .select("fullName role moderatorTitle medicalAccess")
      .sort({ fullName: 1 })
      .lean();
    res.json({ staff });
  } catch {
    res.status(500).json({ message: "Failed to load staff" });
  }
};

// PUT /api/students/medical/staff/:userId  { allowed }  (admin)
export const setMedicalAccess = async (req, res) => {
  try {
    const { userId } = req.params;
    const allowed = req.body.allowed === true;
    const user =
      mongoose.isValidObjectId(userId) &&
      (await User.findOneAndUpdate(
        { _id: userId, role: { $in: GRANTABLE } },
        { medicalAccess: allowed },
        { new: true }
      ));
    if (!user) return res.status(404).json({ message: "Staff member not found" });

    await logAction({
      actor: req.user,
      action: allowed ? "MEDICAL_ACCESS_GRANTED" : "MEDICAL_ACCESS_REVOKED",
      targetType: "User",
      targetId: user._id,
      details: { name: user.fullName },
      req,
    });
    res.json({ message: "Saved" });
  } catch {
    res.status(500).json({ message: "Failed to update access" });
  }
};
