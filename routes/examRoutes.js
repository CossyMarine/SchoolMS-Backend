import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { requireSubjectAssignment, requireClassAccess } from "../Middlewares/teacherScope.js";
import {
  createExam, listExams, updateExam, deleteExam,
  enterResults, approveExam, getExamSummary,
  getStudentReportCard, getClassResults, getClassPerformanceSummary,
} from "../controllers/examController.js";
import { listClassRemarks, saveRemarks, getStudentRemark } from "../controllers/remarkController.js";
import { getMyAssignments } from "../controllers/rosterController.js";
import examConfigRoutes from "./examConfigRoutes.js";
import { linkPapers, paperResults, blockIncomplete } from "./examPaperRoutes.js";

const router = express.Router();
router.use(protect);

const examAdmin = [authorize("admin", "moderator"), checkPermission("results")];

router.use("/config", examConfigRoutes); // keep above the /:examId routes
router.get("/", listExams);
router.get("/my-assignments", authorize("teacher"), getMyAssignments);
router.get("/performance/summary", getClassPerformanceSummary);

router.post("/", ...examAdmin, createExam);
router.patch("/:examId", ...examAdmin, updateExam);
router.delete("/:examId", authorize("admin"), deleteExam);

router.post("/:examId/papers", ...examAdmin, linkPapers);
router.get("/:examId/summary", ...examAdmin, getExamSummary);
router.post("/:examId/results", requireSubjectAssignment, paperResults, enterResults);
router.post("/:examId/approve", ...examAdmin, blockIncomplete, approveExam);

router.put("/:examId/remarks", authorize("admin", "moderator", "teacher"), saveRemarks);
router.get("/:examId/class/:classId/remarks", authorize("admin", "moderator", "teacher"), listClassRemarks);
router.get("/:examId/student/:studentId/remark", getStudentRemark);

router.get("/:examId/student/:studentId", getStudentReportCard);
router.get("/:examId/class/:classId", authorize("admin", "teacher", "moderator"), requireClassAccess, getClassResults);

export default router;
