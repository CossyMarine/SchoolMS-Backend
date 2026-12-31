// routes/attendanceRoutes.js
import express from "express";
import mongoose from "mongoose";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import {
  recordAttendance,
  getAttendanceForDay,
  getStudentAttendanceSummary,
  getRegisterStatus,
  getOverview,
  getClassAttendance,
  getClassDetail,
  getRankings,
} from "../controllers/attendanceController.js";
import { requireClassTeacher } from "../controllers/rosterController.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";

const router = express.Router();
router.use(protect);

const same = (a, b) => String(a) === String(b);
const deny = (res) => res.status(403).json({ message: "You don't have access to these attendance records" });

const canRecord = (req, res, next) =>
  req.user.role === "teacher" ? requireClassTeacher(req, res, next) : checkPermission("attendance")(req, res, next);

// a class register: admin, permitted moderators, or that class's teacher
const canViewDay = async (req, res, next) => {
  if (req.user.role !== "teacher") return checkPermission("attendance")(req, res, next);
  try {
    const own = (await Teacher.findOne({ user: req.user._id }))?.classTeacherOf;
    const allowed = own?.class && same(own.class, req.query.classId) && (!own.stream || own.stream === req.query.stream);
    return allowed ? next() : deny(res);
  } catch (err) {
    res.status(500).json({ message: "Failed to check access", error: err.message });
  }
};

// one student's summary: the student, their guardians, their teachers or permitted staff
const canViewStudent = async (req, res, next) => {
  try {
    const { studentId } = req.params;
    if (!mongoose.isValidObjectId(studentId)) return res.status(400).json({ message: "Invalid student" });
    if (["admin", "moderator"].includes(req.user.role)) return checkPermission("attendance")(req, res, next);

    const student = await Student.findById(studentId).select("user class stream guardians.user").lean();
    if (!student) return res.status(404).json({ message: "Student not found" });

    let allowed = false;
    if (req.user.role === "teacher") {
      const t = await Teacher.findOne({ user: req.user._id });
      const covers = (a) => a?.class && same(a.class, student.class) && (!a.stream || a.stream === student.stream);
      allowed = !!t && (covers(t.classTeacherOf) || t.assignments.some(covers));
    } else {
      const me = req.user._id;
      allowed =
        (student.user && same(student.user, me)) ||
        (student.guardians || []).some((g) => g.user && same(g.user, me));
    }
    return allowed ? next() : deny(res);
  } catch (err) {
    res.status(500).json({ message: "Failed to check access", error: err.message });
  }
};

const staffRoles = authorize("admin", "teacher", "moderator");
const officeOnly = [authorize("admin", "moderator"), checkPermission("attendance")];

router.post("/", staffRoles, canRecord, recordAttendance);
router.get("/", staffRoles, canViewDay, getAttendanceForDay);
router.get("/status", staffRoles, canViewDay, getRegisterStatus);
router.get("/class", staffRoles, canViewDay, getClassAttendance);
router.get("/overview", ...officeOnly, getOverview);
router.get("/rankings", ...officeOnly, getRankings);
router.get("/student/:studentId/summary", canViewStudent, getStudentAttendanceSummary);
router.get("/class/:classId", ...officeOnly, getClassDetail);

export default router;
