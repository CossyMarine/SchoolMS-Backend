import mongoose from "mongoose";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import { idOf, round2 } from "../utils/results.js";

const fail = (res, message, code = 400) => res.status(code).json({ message });
const run = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    res.status(500).json({ message: "Failed to load results", error: err.message });
  }
};

const passMark = (exam, r) => {
  const mine = exam.gradings?.filter((g) => g.class === idOf(r.class)) || [];
  const policy = mine.find((g) => g.subject === idOf(r.subject)) || mine.find((g) => !g.subject);
  return policy?.passMark ?? null;
};

const stats = (exam, list) => {
  if (!list.length) return { resultsCount: 0, mean: null, passRate: null, grades: {} };
  const grades = {};
  list.forEach((r) => r.grade && (grades[r.grade] = (grades[r.grade] || 0) + 1));
  const judged = list.filter((r) => passMark(exam, r) !== null);
  const passed = judged.filter((r) => r.totalPercentage >= passMark(exam, r)).length;
  return {
    resultsCount: list.length,
    mean: round2(list.reduce((t, r) => t + r.totalPercentage, 0) / list.length),
    passRate: judged.length ? Math.round((passed / judged.length) * 100) : null,
    grades,
  };
};

const resultsFor = async (filter) => {
  const rows = await Result.find(filter).select("exam class subject totalPercentage grade").lean();
  const map = new Map();
  for (const r of rows) {
    if (!map.has(idOf(r.exam))) map.set(idOf(r.exam), []);
    map.get(idOf(r.exam)).push(r);
  }
  return map;
};

export const listExams = run(async (req, res) => {
  const { classId, academicYear, term } = req.query;
  const filter = {
    ...(classId && { classes: classId }),
    ...(academicYear && { academicYear: String(academicYear) }),
    ...(term && { term: String(term) }),
  };
  const exams = await Exam.find(filter).populate("classes", "name").sort({ createdAt: -1 }).lean();
  const byExam = await resultsFor({ exam: { $in: exams.map((e) => e._id) } });
  res.json({ exams: exams.map((e) => ({ ...e, stats: stats(e, byExam.get(idOf(e)) || []) })) });
});

/** GET /api/analytics/trends?classId=&subjectId= */
export const getTrends = run(async (req, res) => {
  const { classId, subjectId } = req.query;
  if ([classId, subjectId].some((v) => v && !mongoose.isValidObjectId(v))) return fail(res, "Invalid class or subject");
  const exams = await Exam.find({ status: "approved", ...(classId && { classes: classId }) }).sort({ createdAt: 1 }).lean();
  const byExam = await resultsFor({
    exam: { $in: exams.map((e) => e._id) },
    ...(classId && { class: classId }),
    ...(subjectId && { subject: subjectId }),
  });
  res.json({
    trends: exams.map((e) => ({
      examId: e._id, name: e.name, term: e.term, academicYear: e.academicYear,
      ...stats(e, byExam.get(idOf(e)) || []),
    })),
  });
});

/** GET /api/analytics/students/:id — change per subject from the previous exam */
export const getStudentProgress = run(async (req, res) => {
  const student = mongoose.isValidObjectId(req.params.id) && (await Student.findById(req.params.id).lean());
  if (!student) return fail(res, "Student not found", 404);

  const { role, permissions, _id } = req.user;
  let allowed = role === "admin" || (role === "moderator" && permissions?.results);
  if (role === "teacher") {
    const t = await Teacher.findOne({ user: _id }).lean();
    allowed =
      t?.assignments?.some((a) => idOf(a.class) === idOf(student.class)) ||
      (t?.classTeacherOf?.class && idOf(t.classTeacherOf.class) === idOf(student.class));
  }
  if (["student", "parent"].includes(role)) {
    allowed = idOf(student.user) === idOf(_id) || (student.guardians || []).some((g) => idOf(g.user) === idOf(_id));
  }
  if (!allowed) return fail(res, "Not authorized", 403);

  const exams = await Exam.find({ status: "approved" }).sort({ createdAt: 1 }).lean();
  const results = await Result.find({ student: student._id, exam: { $in: exams.map((e) => e._id) } })
    .populate("subject", "name").lean();

  const last = new Map();
  const progress = [];
  for (const e of exams) {
    const mine = results.filter((r) => idOf(r.exam) === idOf(e));
    if (!mine.length) continue;
    progress.push({
      examId: e._id, name: e.name, term: e.term, academicYear: e.academicYear,
      mean: round2(mine.reduce((t, r) => t + r.totalPercentage, 0) / mine.length),
      subjects: mine.map((r) => {
        const key = idOf(r.subject);
        const change = last.has(key) ? round2(r.totalPercentage - last.get(key)) : null;
        last.set(key, r.totalPercentage);
        return {
          name: r.subject?.name, score: r.totalPercentage, grade: r.grade, change,
          needsSupport: passMark(e, r) !== null && r.totalPercentage < passMark(e, r),
        };
      }),
    });
  }
  res.json({ progress });
});
