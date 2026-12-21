// routes/examRoutes.js
import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { requireSubjectAssignment } from "../Middlewares/teacherScope.js";
import {
  createExam, listExams, updateExam, deleteExam,
  enterResults, approveExam, getExamSummary,
  getStudentReportCard, getClassResults, getClassPerformanceSummary,
} from "../controllers/examController.js";
import { listClassRemarks, saveRemarks, getStudentRemark } from "../controllers/remarkController.js";
import { getMyAssignments } from "../controllers/rosterController.js";

const router = express.Router();
router.use(protect);

const examAdmin = [authorize("admin", "moderator"), checkPermission("results")];

router.get("/", listExams);
router.get("/my-assignments", authorize("teacher"), getMyAssignments);
router.get("/performance/summary", getClassPerformanceSummary); // keep above the /:examId routes

router.post("/", ...examAdmin, createExam);
router.patch("/:examId", ...examAdmin, updateExam);
router.delete("/:examId", authorize("admin"), deleteExam);

router.get("/:examId/summary", ...examAdmin, getExamSummary);
router.post("/:examId/results", requireSubjectAssignment, enterResults);
router.post("/:examId/approve", ...examAdmin, approveExam);

// report-card remarks — access rules live in remarkController (admin / results moderator / class teacher)
router.put("/:examId/remarks", authorize("admin", "moderator", "teacher"), saveRemarks);
router.get("/:examId/class/:classId/remarks", authorize("admin", "moderator", "teacher"), listClassRemarks);
router.get("/:examId/student/:studentId/remark", getStudentRemark);

router.get("/:examId/student/:studentId", getStudentReportCard);
router.get("/:examId/class/:classId", authorize("admin", "teacher", "moderator"), getClassResults);

export default router;
