// routes/attendanceRoutes.js
import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { recordAttendance, getAttendanceForDay, getStudentAttendanceSummary } from "../controllers/attendanceController.js";
import { requireClassTeacher } from "../controllers/rosterController.js";

const router = express.Router();
router.use(protect);

const canRecord = (req, res, next) =>
  req.user.role === "teacher" ? requireClassTeacher(req, res, next) : checkPermission("attendance")(req, res, next);

router.post("/", authorize("admin", "teacher", "moderator"), canRecord, recordAttendance);
router.get("/", getAttendanceForDay);
router.get("/student/:studentId/summary", getStudentAttendanceSummary);

export default router;
