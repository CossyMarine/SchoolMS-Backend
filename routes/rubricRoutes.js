import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { requireSubjectAssignment, requireClassAccess } from "../Middlewares/teacherScope.js";
import Rubric from "../models/Rubric.js";
import RubricResult from "../models/RubricResult.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import MarkHistory from "../models/MarkHistory.js";
import { logAction } from "../models/AuditLog.js";
import { competencySummary } from "../utils/overall.js";

const router = express.Router();
router.use(protect);

const admin = [authorize("admin", "moderator"), checkPermission("results")];
const staff = authorize("admin", "moderator", "teacher");
const fail = (res, message, code = 400) => res.status(code).json({ message });
const idOf = (v) => String(v?._id ?? v);
const run = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    const bad = ["ValidationError", "CastError"].includes(err.name);
    fail(res, bad ? err.message : "Something went wrong", bad ? 400 : 500);
  }
};
const FIELDS = ["name", "academicYear", "subject", "classes", "levels", "criteria", "active"];
const pick = (body) => Object.fromEntries(FIELDS.filter((f) => f in body).map((f) => [f, body[f]]));

const rubricFor = async (academicYear, classId, subject) => {
  const list = await Rubric.find({ academicYear, subject, active: true }).sort({ updatedAt: -1 }).lean();
  return list.find((r) => r.classes.some((c) => idOf(c) === classId)) || list.find((r) => !r.classes.length);
};

router.get("/", staff, run(async (req, res) => {
  res.json({ rubrics: await Rubric.find().populate("subject", "name").sort({ name: 1 }).lean() });
}));
router.post("/", ...admin, run(async (req, res) => {
  const rubric = await Rubric.create({ ...pick(req.body), createdBy: req.user._id });
  await logAction({ actor: req.user, action: "RUBRIC_CREATED", targetType: "Rubric", targetId: rubric._id, details: { after: rubric.toObject() }, req });
  res.status(201).json({ rubric });
}));
router.put("/:id", ...admin, run(async (req, res) => {
  const rubric = await Rubric.findById(req.params.id);
  if (!rubric) return fail(res, "Not found", 404);
  const before = rubric.toObject();
  await rubric.set({ ...pick(req.body), updatedBy: req.user._id }).save();
  await logAction({ actor: req.user, action: "RUBRIC_EDITED", targetType: "Rubric", targetId: rubric._id, details: { before, after: rubric.toObject() }, req });
  res.json({ rubric });
}));

router.get("/exams/:examId/class/:classId/subject/:subjectId", staff, requireClassAccess, run(async (req, res) => {
  const { examId, classId, subjectId } = req.params;
  const exam = await Exam.findById(examId).lean();
  if (!exam) return fail(res, "Exam not found", 404);
  const rubric = await rubricFor(exam.academicYear, classId, subjectId);
  if (!rubric) return fail(res, "No rubric is set for this subject and class", 404);
  const results = await RubricResult.find({ exam: examId, class: classId, subject: subjectId }).lean();
  res.json({ rubric, results, locked: exam.status !== "open" });
}));

router.post("/exams/:examId", staff, requireSubjectAssignment, run(async (req, res) => {
  const { classId, subjectId, entries } = req.body;
  const exam = await Exam.findById(req.params.examId).lean();
  if (!exam) return fail(res, "Exam not found", 404);
  if (exam.status !== "open") return fail(res, "This exam is not open for entry");
  if (!exam.classes.some((c) => idOf(c) === classId)) return fail(res, "This class does not sit the exam");
  const rubric = await rubricFor(exam.academicYear, classId, subjectId);
  if (!rubric) return fail(res, "No rubric is set for this subject and class");
  if (!Array.isArray(entries) || !entries.length) return fail(res, "Nothing to save");

  const ids = entries.map((e) => e.studentId);
  const valid = await Student.countDocuments({ _id: { $in: ids }, class: classId });
  if (valid !== new Set(ids).size) return fail(res, "A student is not in this class");

  const prepared = [];
  for (const entry of entries) {
    const ratings = [];
    for (const r of entry.ratings || []) {
      const criterion = rubric.criteria.find((c) => idOf(c) === r.criterionId);
      const level = rubric.levels.find((l) => l.code === r.code);
      if (!criterion || !level) return fail(res, "Unknown criterion or level");
      ratings.push({
        criterionId: r.criterionId, criterion: criterion.name, code: level.code,
        label: level.label, description: level.description, points: level.points,
      });
    }
    prepared.push({ student: entry.studentId, ratings, comment: entry.comment || "" });
  }

  for (const item of prepared) {
    const key = { exam: exam._id, student: item.student, subject: subjectId };
    const old = await RubricResult.findOne(key).lean();
    const after = { ratings: item.ratings.map((r) => [r.criterion, r.code]), comment: item.comment };
    const before = old ? { ratings: old.ratings.map((r) => [r.criterion, r.code]), comment: old.comment } : null;
    await RubricResult.findOneAndUpdate(
      key,
      { $set: { class: classId, ratings: item.ratings, comment: item.comment, enteredBy: req.user._id } },
      { upsert: true, runValidators: true }
    );
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await MarkHistory.create({ ...key, changedBy: req.user._id, before, after });
    }
  }
  res.json({ message: `${prepared.length} assessments saved` });
}));

router.post("/exams/:examId/approve", ...admin, run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId);
  if (!exam || exam.status !== "open") return fail(res, "Only an open exam can be approved");
  if (await Result.exists({ exam: exam._id })) return fail(res, "This exam has marks. Use the normal approval.");
  if (!(await RubricResult.exists({ exam: exam._id }))) return fail(res, "Nothing has been assessed yet");
  exam.set({ status: "approved", approvedBy: req.user._id, approvedAt: new Date() });
  await exam.save();
  await logAction({ actor: req.user, action: "EXAM_APPROVED", targetType: "Exam", targetId: exam._id, req });
  res.json({ exam });
}));

router.get("/exams/:examId/student/:studentId", run(async (req, res) => {
  const { examId, studentId } = req.params;
  const [exam, student] = await Promise.all([Exam.findById(examId).lean(), Student.findById(studentId).lean()]);
  if (!exam || !student) return fail(res, "Not found", 404);
  const results = await RubricResult.find({ exam: examId, student: studentId }).populate("subject", "name").lean();

  const { role, permissions, _id } = req.user;
  let allowed = role === "admin" || (role === "moderator" && permissions?.results);
  if (role === "teacher") {
    const teacher = await Teacher.findOne({ user: _id }).lean();
    const classId = idOf(results[0]?.class || student.class);
    allowed =
      teacher?.assignments?.some((a) => idOf(a.class) === classId) ||
      (teacher?.classTeacherOf?.class && idOf(teacher.classTeacherOf.class) === classId);
  }
  if (["student", "parent"].includes(role)) {
    const owns = idOf(student.user) === idOf(_id) || (student.guardians || []).some((g) => idOf(g.user) === idOf(_id));
    allowed = owns && exam.status === "approved";
  }
  if (!allowed) return fail(res, "This report is not available to you", 403);
  res.json({ results, summary: competencySummary(results) });
}));

export default router;
