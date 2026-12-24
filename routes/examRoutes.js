import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Student from "../models/Student.js";
import StudentSubject from "../models/StudentSubject.js";
import Submission from "../models/Submission.js";
import MarkHistory from "../models/MarkHistory.js";
import { logAction } from "../models/AuditLog.js";
import { excuseOf, idOf } from "../utils/results.js";
import {
  createExam, deleteExam, enterResults, getClassPerformanceSummary,
} from "../controllers/examController.js";
import { listExams } from "../controllers/analyticsController.js";

const fail = (res, message, code = 400) => res.status(code).json({ message });

const snapshot = (r) =>
  r && {
    scores: (r.scores || []).map((s) => [s.componentName, s.score]),
    papers: (r.paperScores || []).map((p) => [p.name, p.state === "entered" ? p.score : p.state]),
    comment: r.teacherComment || "",
  };

const saved = (filter) => Result.find(filter).setOptions({ withIncomplete: true }).lean();

/** stops edits to marks that have been submitted */
export const blockSubmitted = async (req, res, next) => {
  const { classId, subjectId, entries } = req.body;
  if (!Array.isArray(entries)) return next();
  const locks = await Submission.find({
    exam: req.params.examId, class: classId, subject: subjectId, status: "submitted",
  }).lean();
  if (!locks.length) return next();
  const streams = new Set(locks.map((l) => l.stream));
  const students = await Student.find({ _id: { $in: entries.map((e) => e.studentId) } }).select("stream").lean();
  if (streams.has("") || students.some((s) => streams.has(s.stream))) {
    return fail(res, "These marks were submitted. Ask an administrator to return them.", 409);
  }
  next();
};

/** records what changed once a save succeeds */
export const trackChanges = async (req, res, next) => {
  const { subjectId, entries } = req.body;
  if (!Array.isArray(entries)) return next();
  const filter = { exam: req.params.examId, subject: subjectId, student: { $in: entries.map((e) => e.studentId) } };
  const old = new Map((await saved(filter)).map((r) => [idOf(r.student), snapshot(r)]));

  res.on("finish", async () => {
    if (res.statusCode >= 300) return;
    try {
      const changes = (await saved(filter))
        .map((r) => ({
          exam: r.exam, student: r.student, subject: r.subject, changedBy: req.user._id,
          before: old.get(idOf(r.student)) || null,
          after: snapshot(r),
        }))
        .filter((c) => JSON.stringify(c.before) !== JSON.stringify(c.after));
      if (changes.length) await MarkHistory.insertMany(changes);
    } catch (err) {
      console.error("Mark history not saved:", err);
    }
  });
  next();
};

export const submitMarks = async (req, res) => {
  const { classId, subjectId, stream = "" } = req.body;
  const exam = await Exam.findById(req.params.examId).lean();
  if (!exam) return fail(res, "Exam not found", 404);
  if (exam.status !== "open") return fail(res, "This exam is not open");

  const link = exam.subjects?.find((s) => s.class === classId && s.subject === subjectId);
  if (exam.subjects?.length && !link) return fail(res, "This subject is not part of the exam");

  const assigned = req.teacherProfile?.assignments.filter(
    (a) => idOf(a.class) === classId && idOf(a.subject) === subjectId
  );
  if (assigned && assigned.every((a) => a.stream) && !assigned.some((a) => a.stream === stream)) {
    return fail(res, "Choose a stream you teach", 403);
  }

  let students = await Student.find({ class: classId, status: "active", ...(stream && { stream }) })
    .select("_id").lean();
  if (link?.optional) {
    const picks = await StudentSubject.find({ subject: subjectId, academicYear: exam.academicYear }).lean();
    const chosen = new Set(picks.map((p) => idOf(p.student)));
    students = students.filter((s) => chosen.has(idOf(s)));
  }
  if (!students.length) return fail(res, "No students to submit");

  const results = await saved({ exam: exam._id, class: classId, subject: subjectId });
  const byStudent = new Map(results.map((r) => [idOf(r.student), r]));
  const missing = students.filter((s) => {
    const r = byStudent.get(idOf(s));
    return !r || (r.status === "incomplete" && !excuseOf(r, exam));
  }).length;
  if (missing) return fail(res, `${missing} students still have missing marks`);

  const submission = await Submission.findOneAndUpdate(
    { exam: exam._id, class: classId, subject: subjectId, stream },
    { $set: { status: "submitted", submittedBy: req.user._id, submittedAt: new Date(), note: "" } },
    { upsert: true, new: true }
  );
  await logAction({ actor: req.user, action: "MARKS_SUBMITTED", targetType: "Exam", targetId: exam._id, details: { classId, subjectId, stream }, req });
  res.json({ submission });
};

export const returnMarks = async (req, res) => {
  const exam = await Exam.findById(req.params.examId).select("status").lean();
  if (!exam || exam.status === "approved") return fail(res, "Marks can't be returned for this exam");
  const note = String(req.body.note || "").trim();
  if (!note) return fail(res, "Say what needs correcting");
  const submission = await Submission.findOneAndUpdate(
    { _id: req.params.submissionId, exam: exam._id },
    { $set: { status: "returned", returnedBy: req.user._id, returnedAt: new Date(), note } },
    { new: true, runValidators: true }
  );
  if (!submission) return fail(res, "Submission not found", 404);
  await logAction({ actor: req.user, action: "MARKS_RETURNED", targetType: "Exam", targetId: exam._id, details: { note }, req });
  res.json({ submission });
};

export const listSubmissions = async (req, res) => {
  const submissions = await Submission.find({ exam: req.params.examId })
    .populate("submittedBy returnedBy", "fullName").lean();
  res.json({ submissions });
};

export const listHistory = async (req, res) => {
  const { studentId, subjectId } = req.query;
  const history = await MarkHistory.find({
    exam: req.params.examId,
    ...(studentId && { student: String(studentId) }),
    ...(subjectId && { subject: String(subjectId) }),
  })
    .sort({ createdAt: -1 }).limit(200)
    .populate("changedBy", "fullName")
    .populate("student", "firstName lastName admissionNumber")
    .lean();
  res.json({ history });
};

/** every subject with marks must be submitted before approval */
export const requireSubmitted = async (req, res, next) => {
  const [results, submissions] = await Promise.all([
    saved({ exam: req.params.examId }),
    Submission.find({ exam: req.params.examId, status: "submitted" }).lean(),
  ]);
  const students = await Student.find({ _id: { $in: results.map((r) => r.student) } }).select("stream").lean();
  const streamOf = new Map(students.map((s) => [idOf(s), s.stream || ""]));
  const done = new Set(submissions.map((s) => `${s.class}:${s.subject}:${s.stream}`));
  const open = new Set(
    results
      .filter((r) => {
        const key = `${r.class}:${r.subject}`;
        return !done.has(`${key}:`) && !done.has(`${key}:${streamOf.get(idOf(r.student))}`);
      })
      .map((r) => `${r.class}:${r.subject}:${streamOf.get(idOf(r.student))}`)
  );
  if (open.size) return fail(res, `${open.size} mark sheets have not been submitted`);
  next();
};
