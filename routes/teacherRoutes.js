// routes/teacherRoutes.js
import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import {
  listTeachers,
  getTeacherAssignments,
  setTeacherAssignments,
  getCoverage,
} from "../controllers/teacherController.js";

const router = express.Router();
router.use(protect);

router.get("/", listTeachers); // picker list — any signed-in user (unchanged)

const staffGate = [authorize("admin", "moderator"), checkPermission("staffManagement")];
router.get("/coverage", ...staffGate, getCoverage);
router.get("/:id/assignments", ...staffGate, getTeacherAssignments);
router.put("/:id/assignments", ...staffGate, setTeacherAssignments);

export default router;
