import express from "express";
import mongoose from "mongoose";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { requireSubjectAssignment, requireClassAccess } from "../Middlewares/teacherScope.js";
import { createExam, deleteExam, getClassPerformanceSummary } from "../controllers/examController.js";
import { listExams } from "../controllers/analyticsController.js";
import {
  approveExam, blockIncomplete, reopenExam, getExamSummary, getStudentReportCard, getBroadsheet, getExamAnalytics,
} from "../controllers/resultsController.js";
import {
  blockSubmitted, trackChanges, submitMarks, returnMarks, listSubmissions, listHistory, requireSubmitted,
} from "../controllers/submissionController.js";
import { listClassRemarks, saveRemarks, getStudentRemark } from "../controllers/remarkController.js";
import { getMyAssignments } from "../controllers/rosterController.js";
import examConfigRoutes from "./examConfigRoutes.js";
import { linkPapers, paperResults } from "./examPaperRoutes.js";
import {
  planData, createPlan, updateExam, saveSchedule, getSchedule, publishExam, examOverview, examAllows,
  studentExamTimetables, teacherExamTimetables,
} from "./examPlanRoutes.js";
import Result from "../models/Result.js";

const router = express.Router();
router.use(protect);

const examAdmin = [authorize("admin", "moderator"), checkPermission("results")];
const staff = authorize("admin", "moderator", "teacher");

const classResults = async (req, res) => {
  const { examId, classId } = req.params;
  if (!mongoose.isValidObjectId(examId) || !mongoose.isValidObjectId(classId)) {
    return res.status(400).json({ message: "Invalid exam or class" });
  }
  try {
    const results = await Result.find({ exam: examId, class: classId })
      .setOptions({ withIncomplete: true })
      .populate("student", "firstName lastName admissionNumber")
      .populate("subject", "name");
    res.json({ results });
  } catch (err) {
    res.status(500).json({ message: "Failed to load class results", error: err.message });
  }
};

router.use("/config", examConfigRoutes); // fixed paths stay above the /:examId routes
router.get("/", listExams);
router.get("/my-assignments", authorize("teacher"), getMyAssignments);
router.get("/performance/summary", getClassPerformanceSummary);
router.get("/plan-data", ...examAdmin, planData);
router.post("/plan", ...examAdmin, createPlan);
router.get("/timetables/mine", authorize("teacher"), teacherExamTimetables);
router.get("/timetables/student/:studentId", studentExamTimetables);

router.post("/", ...examAdmin, createExam);
router.patch("/:examId", ...examAdmin, updateExam);
router.delete("/:examId", authorize("admin"), deleteExam);

router.put("/:examId/schedule", ...examAdmin, saveSchedule);
router.get("/:examId/schedule", getSchedule);
router.post("/:examId/publish", ...examAdmin, publishExam);
router.get("/:examId/overview", ...examAdmin, examOverview);
router.post("/:examId/papers", ...examAdmin, linkPapers);
router.get("/:examId/summary", ...examAdmin, getExamSummary);
router.get("/:examId/analytics", ...examAdmin, getExamAnalytics);
router.post("/:examId/results", requireSubjectAssignment, examAllows, blockSubmitted, trackChanges, paperResults);
router.post("/:examId/approve", ...examAdmin, blockIncomplete, requireSubmitted, approveExam);
router.post("/:examId/reopen", authorize("admin"), reopenExam);

router.post("/:examId/submissions", requireSubjectAssignment, submitMarks);
router.get("/:examId/submissions", staff, listSubmissions);
router.post("/:examId/submissions/:submissionId/return", ...examAdmin, returnMarks);
router.get("/:examId/history", ...examAdmin, listHistory);

router.put("/:examId/remarks", staff, saveRemarks);
router.get("/:examId/class/:classId/remarks", staff, listClassRemarks);
router.get("/:examId/student/:studentId/remark", getStudentRemark);

router.get("/:examId/student/:studentId", getStudentReportCard);
router.get("/:examId/class/:classId/broadsheet", staff, requireClassAccess, getBroadsheet);
router.get("/:examId/class/:classId", staff, requireClassAccess, classResults);

export default router;
