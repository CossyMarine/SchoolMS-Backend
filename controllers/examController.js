// controllers/examController.js
import mongoose from "mongoose";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import School from "../models/School.js";
import ClassSubject from "../models/ClassSubject.js";
import { computeGrade } from "../utils/grading.js";
import { logAction } from "../models/AuditLog.js";

const PASS_MARK = 50;
const r1 = (n) => Math.round(n * 10) / 10;
const bad = (res, message, status = 400) => res.status(status).json({ message });

// Validates + normalises assessment components. Returns { components } or { error }.
function parseComponents(components) {
  if (!Array.isArray(components) || components.length === 0) {
    return { error: "Add at least one assessment component (e.g. CAT 1, End Term)" };
  }
  const out = [];
  for (const c of components) {
    const name = String(c?.name || "").trim();
    const weight = Number(c?.weight);
    const maxScore = c?.maxScore === undefined || c?.maxScore === "" ? 100 : Number(c.maxScore);
    if (!name) return { error: "Every component needs a name" };
    if (!(weight > 0)) return { error: `"${name}" needs a weight greater than 0` };
    if (!(maxScore > 0)) return { error: `"${name}" needs a maximum score greater than 0` };
    out.push({ name, weight, maxScore });
  }
  const total = Math.round(out.reduce((s, c) => s + c.weight, 0) * 100) / 100;
  if (total !== 100) return { error: `Component weights must total 100 (currently ${total})` };
  return { components: out };
}

// POST /api/exams  { name, academicYear, term, classes: [], components: [{name, weight, maxScore}] }
export const createExam = async (req, res) => {
  try {
    const { name, academicYear, term, classes } = req.body;
    if (!name?.trim() || !academicYear || !term) {
      return bad(res, "Exam name, academic year and term are required");
    }
    if (!Array.isArray(classes) || classes.length === 0) return bad(res, "Select at least one class");

    const parsed = parseComponents(req.body.components);
    if (parsed.error) return bad(res, parsed.error);

    const exam = await Exam.create({
      name: name.trim(),
      academicYear,
      term,
      classes,
      components: parsed.components,
      status: "open",
    });
    await logAction({ actor: req.user, action: "EXAM_CREATED", targetType: "Exam", targetId: exam._id, details: { name }, req });
    res.status(201).json({ exam });
  } catch (err) {
    res.status(500).json({ message: "Failed to create exam", error: err.message });
  }
};

// GET /api/exams?classId=&academicYear=&term=
// Each exam carries stats: { resultsCount, mean, passRate } over the marks entered so far.
export const listExams = async (req, res) => {
  try {
    const filter = {};
    if (req.query.classId) filter.classes = req.query.classId;
    if (req.query.academicYear) filter.academicYear = req.query.academicYear;
    if (req.query.term) filter.term = req.query.term;

    const exams = await Exam.find(filter).populate("classes", "name").sort({ createdAt: -1 }).lean();
    const ids = exams.map((e) => e._id);

    const agg = ids.length
      ? await Result.aggregate([
          { $match: { exam: { $in: ids } } },
          {
            $group: {
              _id: "$exam",
              count: { $sum: 1 },
              mean: { $avg: "$totalPercentage" },
              passed: { $sum: { $cond: [{ $gte: ["$totalPercentage", PASS_MARK] }, 1, 0] } },
            },
          },
        ])
      : [];
    const statsBy = new Map(agg.map((a) => [String(a._id), a]));

    res.json({
      exams: exams.map((e) => {
        const a = statsBy.get(String(e._id));
        return {
          ...e,
          stats: {
            resultsCount: a?.count || 0,
            mean: a ? r1(a.mean) : null,
            passRate: a ? Math.round((a.passed / a.count) * 100) : null,
          },
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load exams", error: err.message });
  }
};

// PATCH /api/exams/:examId — rename / re-term / change classes / change components
// Components can only change before any marks exist (scores are weighted against them).
export const updateExam = async (req, res) => {
  try {
    const exam = await Exam.findById(req.params.examId);
    if (!exam) return bad(res, "Exam not found", 404);
    if (exam.status === "approved") return bad(res, "This exam is approved — it is locked and can't be edited");

    const { name, academicYear, term, classes, components } = req.body;
    const hasResults = !!(await Result.exists({ exam: exam._id }));

    if (name !== undefined) {
      if (!String(name).trim()) return bad(res, "Exam name can't be empty");
      exam.name = String(name).trim();
    }
    if (academicYear !== undefined) exam.academicYear = academicYear;
    if (term !== undefined) exam.term = term;

    if (classes !== undefined) {
      if (!Array.isArray(classes) || classes.length === 0) return bad(res, "Select at least one class");
      const removed = exam.classes.filter((c) => !classes.map(String).includes(String(c)));
      if (removed.length && (await Result.exists({ exam: exam._id, class: { $in: removed } }))) {
        return bad(res, "Marks are already entered for a class you removed");
      }
      exam.classes = classes;
    }

    if (components !== undefined) {
      if (hasResults) return bad(res, "Marks are already entered — assessment components can no longer be changed");
      const parsed = parseComponents(components);
      if (parsed.error) return bad(res, parsed.error);
      exam.components = parsed.components;
    }

    await exam.save();
    await logAction({ actor: req.user, action: "EXAM_UPDATED", targetType: "Exam", targetId: exam._id, details: { name: exam.name }, req });
    res.json({ exam });
  } catch (err) {
    res.status(500).json({ message: "Failed to update exam", error: err.message });
  }
};

// DELETE /api/exams/:examId — only while it is unapproved and has no marks
export const deleteExam = async (req, res) => {
  try {
    const exam = await Exam.findById(req.params.examId);
    if (!exam) return bad(res, "Exam not found", 404);
    if (exam.status === "approved") return bad(res, "Approved exams are locked and can't be deleted", 409);
    if (await Result.exists({ exam: exam._id })) {
      return bad(res, "Marks have already been entered for this exam, so it can't be deleted", 409);
    }

    await exam.deleteOne();
    await logAction({ actor: req.user, action: "EXAM_DELETED", targetType: "Exam", targetId: exam._id, details: { name: exam.name }, req });
    res.json({ message: "Exam deleted" });
  } catch (err) {
    res.status(500).json({ message: "Failed to delete exam", error: err.message });
  }
};

// GET /api/exams/my-classes — teacher's own assigned classes/subjects, for the result-entry picker
export const getMyTeachingAssignments = async (req, res) => {
  const teacher = await Teacher.findOne({ user: req.user._id })
    .populate("assignments.class", "name streams")
    .populate("assignments.subject", "name");
  if (!teacher) return res.status(404).json({ message: "Teacher profile not found" });
  res.json({ assignments: teacher.assignments, classTeacherOf: teacher.classTeacherOf });
};

// POST /api/exams/:examId/results  — bulk entry
// body: { classId, subjectId, entries: [{ studentId, scores: [{componentId, score}], comment }] }
export const enterResults = async (req, res) => {
  try {
    const exam = await Exam.findById(req.params.examId);
    if (!exam) return res.status(404).json({ message: "Exam not found" });
    if (exam.status === "approved") {
      return res.status(400).json({ message: "This exam is already approved — results are locked" });
    }

    const { classId, subjectId, entries } = req.body;
    if (!Array.isArray(entries) || entries.length === 0) return bad(res, "No marks to save");
    if (!exam.classes.map(String).includes(String(classId))) {
      return bad(res, "This exam is not set for that class");
    }
    const school = await School.getConfig();

    const saved = [];
    for (const entry of entries) {
      const scores = [];
      for (const s of entry.scores || []) {
        const comp = exam.components.id(s.componentId);
        if (!comp) return bad(res, "Unknown assessment component");
        const score = Number(s.score);
        if (!Number.isFinite(score) || score < 0 || score > comp.maxScore) {
          return bad(res, `Scores for "${comp.name}" must be between 0 and ${comp.maxScore}`);
        }
        scores.push({ componentId: s.componentId, componentName: comp.name, score, maxScore: comp.maxScore });
      }

      let result = await Result.findOne({ exam: exam._id, student: entry.studentId, subject: subjectId });
      if (!result) {
        result = new Result({ exam: exam._id, student: entry.studentId, subject: subjectId, class: classId, enteredBy: req.user._id, scores: [] });
      }
      result.scores = scores;
      result.teacherComment = entry.comment;
      result.recalculate(exam.components);
      result.grade = computeGrade(result.totalPercentage, school.gradingSystem);
      await result.save();
      saved.push(result);
    }

    await logAction({ actor: req.user, action: "RESULTS_ENTERED", targetType: "Exam", targetId: exam._id, details: { classId, subjectId, count: saved.length }, req });
    res.json({ message: `${saved.length} results saved`, results: saved });
  } catch (err) {
    res.status(500).json({ message: "Failed to save results", error: err.message });
  }
};

// POST /api/exams/:examId/approve — admin/DOS approves, locks entry, computes class positions
export const approveExam = async (req, res) => {
  try {
    const exam = await Exam.findById(req.params.examId);
    if (!exam) return res.status(404).json({ message: "Exam not found" });
    if (exam.status === "approved") return bad(res, "This exam is already approved");
    if (!(await Result.exists({ exam: exam._id }))) {
      return bad(res, "No marks have been entered for this exam yet");
    }

    // Compute class positions per subject
    for (const classId of exam.classes) {
      const results = await Result.find({ exam: exam._id, class: classId }).sort({ subject: 1 });
      const bySubject = {};
      for (const r of results) {
        const key = String(r.subject);
        if (!bySubject[key]) bySubject[key] = [];
        bySubject[key].push(r);
      }
      for (const subjResults of Object.values(bySubject)) {
        subjResults.sort((a, b) => b.totalPercentage - a.totalPercentage);
        for (let i = 0; i < subjResults.length; i++) {
          subjResults[i].classPosition = i + 1;
          await subjResults[i].save();
        }
      }
    }

    exam.status = "approved";
    exam.approvedBy = req.user._id;
    exam.approvedAt = new Date();
    await exam.save();

    await logAction({ actor: req.user, action: "EXAM_APPROVED", targetType: "Exam", targetId: exam._id, req });
    res.json({ message: "Exam approved and positions calculated", exam });
  } catch (err) {
    res.status(500).json({ message: "Failed to approve exam", error: err.message });
  }
};

// GET /api/exams/:examId/summary — admin view: per class, how complete the marks are,
// subject means, and the student ranking (mean across subjects).
export const getExamSummary = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.examId)) return bad(res, "Invalid exam");
    const exam = await Exam.findById(req.params.examId).populate("classes", "name").lean();
    if (!exam) return bad(res, "Exam not found", 404);

    const school = await School.getConfig();
    const classIds = exam.classes.map((c) => c._id);

    const [results, studentCounts, subjectCounts] = await Promise.all([
      Result.find({ exam: exam._id })
        .populate("student", "firstName lastName admissionNumber")
        .populate("subject", "name")
        .select("student subject class totalPercentage")
        .lean(),
      Student.aggregate([
        { $match: { class: { $in: classIds }, status: "active" } },
        { $group: { _id: "$class", n: { $sum: 1 } } },
      ]),
      ClassSubject.aggregate([
        { $match: { class: { $in: classIds } } },
        { $group: { _id: "$class", n: { $sum: 1 } } },
      ]),
    ]);
    const studentsBy = new Map(studentCounts.map((s) => [String(s._id), s.n]));
    const subjectsBy = new Map(subjectCounts.map((s) => [String(s._id), s.n]));

    const classes = exam.classes.map((c) => {
      const cid = String(c._id);
      const rs = results.filter((r) => String(r.class) === cid);
      const activeStudents = studentsBy.get(cid) || 0;
      const subjectsAssigned = subjectsBy.get(cid) || 0;
      const expected = activeStudents * subjectsAssigned;

      const subjMap = new Map();
      const studMap = new Map();
      for (const r of rs) {
        const sk = String(r.subject?._id);
        const s = subjMap.get(sk) || { id: sk, name: r.subject?.name || "—", total: 0, count: 0 };
        s.total += r.totalPercentage;
        s.count++;
        subjMap.set(sk, s);

        const stk = String(r.student?._id);
        const st = studMap.get(stk) || {
          id: stk,
          name: r.student ? `${r.student.firstName} ${r.student.lastName}` : "—",
          admissionNumber: r.student?.admissionNumber || "",
          total: 0,
          count: 0,
        };
        st.total += r.totalPercentage;
        st.count++;
        studMap.set(stk, st);
      }

      const students = [...studMap.values()]
        .map((s) => {
          const mean = s.total / s.count;
          return { id: s.id, name: s.name, admissionNumber: s.admissionNumber, subjects: s.count, mean: r1(mean), grade: computeGrade(mean, school.gradingSystem) };
        })
        .sort((a, b) => b.mean - a.mean)
        .map((s, i) => ({ ...s, rank: i + 1 }));

      return {
        id: cid,
        name: c.name,
        activeStudents,
        subjectsAssigned,
        expected,
        entered: rs.length,
        progress: expected ? Math.min(100, Math.round((rs.length / expected) * 100)) : null,
        mean: rs.length ? r1(rs.reduce((a, r) => a + r.totalPercentage, 0) / rs.length) : null,
        subjects: [...subjMap.values()].map((s) => ({ id: s.id, name: s.name, mean: r1(s.total / s.count), count: s.count })),
        students,
      };
    });

    res.json({ exam, classes, gradingSystem: school.gradingSystem });
  } catch (err) {
    res.status(500).json({ message: "Failed to load exam summary", error: err.message });
  }
};

// GET /api/exams/:examId/student/:studentId — report card view.
// Staff can open any card. A student or parent can open only their own record, and only once the exam is approved.
export const getStudentReportCard = async (req, res) => {
  try {
    const { examId, studentId } = req.params;
    if (!mongoose.isValidObjectId(examId) || !mongoose.isValidObjectId(studentId)) {
      return bad(res, "Invalid exam or student");
    }

    const [exam, student] = await Promise.all([
      Exam.findById(examId),
      Student.findById(studentId).select("user guardians.user").lean(),
    ]);
    if (!exam) return bad(res, "Exam not found", 404);
    if (!student) return bad(res, "Student not found", 404);

    const isStaff = ["admin", "teacher", "moderator"].includes(req.user.role);
    if (!isStaff) {
      const me = String(req.user._id);
      const owns = String(student.user) === me || (student.guardians || []).some((g) => String(g.user) === me);
      if (!owns) return bad(res, "Not authorized to view this student's results", 403);
      if (exam.status !== "approved") return bad(res, "Results are not yet published", 403);
    }

    const results = await Result.find({ exam: exam._id, student: studentId }).populate("subject", "name");
    const overallMean = results.length
      ? results.reduce((s, r) => s + r.totalPercentage, 0) / results.length
      : 0;

    res.json({ exam, results, overallMean: Math.round(overallMean * 100) / 100 });
  } catch (err) {
    res.status(500).json({ message: "Failed to load report card", error: err.message });
  }
};

// GET /api/exams/:examId/class/:classId — class list view with positions
export const getClassResults = async (req, res) => {
  try {
    const { examId, classId } = req.params;
    if (!mongoose.isValidObjectId(examId) || !mongoose.isValidObjectId(classId)) {
      return bad(res, "Invalid exam or class");
    }

    const results = await Result.find({ exam: examId, class: classId })
      .populate("student", "firstName lastName admissionNumber")
      .populate("subject", "name");

    res.json({ results });
  } catch (err) {
    res.status(500).json({ message: "Failed to load class results", error: err.message });
  }
};

// GET /api/exams/performance/summary?academicYear=&term=
// Per-class average across approved exams only (draft/open results aren't final).
export const getClassPerformanceSummary = async (req, res) => {
  try {
    const examFilter = { status: "approved" };
    if (req.query.academicYear) examFilter.academicYear = String(req.query.academicYear);
    if (req.query.term) examFilter.term = String(req.query.term);

    const exams = await Exam.find(examFilter).sort({ createdAt: -1 });
    if (exams.length === 0) return res.json({ summary: [] });

    const summary = await Result.aggregate([
      { $match: { exam: { $in: exams.map((e) => e._id) } } },
      { $group: { _id: "$class", averagePercentage: { $avg: "$totalPercentage" }, resultsCount: { $sum: 1 } } },
    ]);

    const lastExamByClass = {};
    exams.forEach((e) => {
      e.classes.forEach((classId) => {
        const key = String(classId);
        if (!lastExamByClass[key]) lastExamByClass[key] = e.name; // exams sorted newest-first
      });
    });

    res.json({
      summary: summary.map((s) => ({
        classId: s._id,
        averagePercentage: r1(s.averagePercentage),
        resultsCount: s.resultsCount,
        lastExamName: lastExamByClass[String(s._id)] || null,
      })),
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load performance summary", error: err.message });
  }
};
