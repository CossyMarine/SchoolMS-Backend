import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import {
  listTeachers, getTeacherAssignments, setTeacherAssignments, getCoverage,
} from "../controllers/teacherController.js";
import { getMyClass } from "../controllers/classTeacherController.js";
import { getClassTrends } from "../controllers/classTrendsController.js";
import { sendClassReminders } from "../controllers/classReminderController.js";

const router = express.Router();
router.use(protect);

router.get("/", listTeachers);
router.get("/my-class", authorize("teacher"), getMyClass);
router.get("/my-class/trends", authorize("teacher"), getClassTrends);
router.post("/my-class/reminders", authorize("teacher"), sendClassReminders);

const staffGate = [authorize("admin", "moderator"), checkPermission("staffManagement")];
router.get("/coverage", ...staffGate, getCoverage);
router.get("/:id/assignments", ...staffGate, getTeacherAssignments);
router.put("/:id/assignments", ...staffGate, setTeacherAssignments);

export default router;
