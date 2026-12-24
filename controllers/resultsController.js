import mongoose from "mongoose";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import School from "../models/School.js";
import ClassSubject from "../models/ClassSubject.js";
import OfficialProfile from "../models/OfficialProfile.js";
import ReportLayout from "../models/ReportLayout.js";
import { logAction } from "../models/AuditLog.js";
import { standings, rankBy, excuseOf, gradeOf, idOf, round2 } from "../utils/results.js";
import { gradeFor } from "../utils/assessment.js";

const fail = (res, message, code = 400) => res.status(code).json({ message });
const run = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (err) {
    res.status(500).json({ message: "Something went wrong", error: err.message });
  }
};
const average = (list) =>
  list.length ? round2(list.reduce((t, r) => t + r.totalPercentage, 0) / list.length) : null;

export const blockIncomplete = run(async (req, res, next) => {
  const exam = await Exam.findById(req.params.examId).lean();
  if (!exam) return fail(res, "Exam not found", 404);
  const open = await Result.find({ exam: exam._id, status: "incomplete" })
    .setOptions({ withIncomplete: true }).lean();
  const count = open.filter((r) => !excuseOf(r, exam)).length;
  if (count) return fail(res, `${count} results still have missing marks.`);
  next();
});

export const approveExam = run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId);
  if (!exam) return fail(res, "Exam not found", 404);
  if (exam.status === "approved") return fail(res, "This exam is already approved");
  if (!(await Result.exists({ exam: exam._id }))) return fail(res, "No marks have been entered yet");

  for (const classId of exam.classes) {
    const results = await Result.find({ exam: exam._id, class: classId }).lean();
    for (const subject of new Set(results.map((r) => idOf(r.subject)))) {
      rankBy(results.filter((r) => idOf(r.subject) === subject), (r) => r.totalPercentage, "classPosition");
    }
    if (results.length) {
      await Result.bulkWrite(
        results.map((r) => ({
          updateOne: { filter: { _id: r._id }, update: { $set: { classPosition: r.classPosition } } },
        }))
      );
    }
  }

  exam.set({ status: "approved", approvedBy: req.user._id, approvedAt: new Date() });
  await exam.save();
  await logAction({ actor: req.user, action: "EXAM_APPROVED", targetType: "Exam", targetId: exam._id, req });
  res.json({ message: "Exam approved and positions calculated", exam });
});

export const getExamSummary = run(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.examId)) return fail(res, "Invalid exam");
  const exam = await Exam.findById(req.params.examId).populate("classes", "name").lean();
  if (!exam) return fail(res, "Exam not found", 404);
  const school = await School.getConfig();

  const classes = await Promise.all(
    exam.classes.map(async (cls) => {
      const [{ rows }, results, activeStudents, subjectsAssigned] = await Promise.all([
        standings(exam, cls._id, school.gradingSystem),
        Result.find({ exam: exam._id, class: cls._id }).populate("subject", "name").lean(),
        Student.countDocuments({ class: cls._id, status: "active" }),
        ClassSubject.countDocuments({ class: cls._id }),
      ]);
      const expected = activeStudents * subjectsAssigned;
      const bySubject = new Map();
      for (const r of results) {
        const key = idOf(r.subject);
        if (!bySubject.has(key)) bySubject.set(key, []);
        bySubject.get(key).push(r);
      }
      return {
        id: idOf(cls),
        name: cls.name,
        activeStudents,
        subjectsAssigned,
        expected,
        entered: results.length,
        progress: expected ? Math.min(100, Math.round((results.length / expected) * 100)) : null,
        mean: average(results),
        subjects: [...bySubject].map(([id, list]) => ({
          id, name: list[0].subject?.name || "—", mean: average(list), count: list.length,
        })),
        students: rows.filter((r) => r.mean !== null),
      };
    })
  );
  res.json({ exam, classes, gradingSystem: school.gradingSystem });
});

/** grades under the official rules, shown beside the school's own */
async function officialGrades(exam, classId, results) {
  const profiles = exam.status === "approved"
    ? exam.officialProfiles || []
    : await OfficialProfile.find({ academicYear: exam.academicYear, active: true }).lean();
  const profile = profiles.find((p) => p.classes.some((c) => String(c) === idOf(classId)));
  if (!profile) return null;
  return {
    name: profile.name,
    authority: profile.authority,
    source: profile.source,
    subjects: Object.fromEntries(
      results.map((r) => [idOf(r.subject), gradeFor(r.totalPercentage, profile.bands)?.grade ?? null])
    ),
  };
}

export const getStudentReportCard = run(async (req, res) => {
  const { examId, studentId } = req.params;
  if (!mongoose.isValidObjectId(examId) || !mongoose.isValidObjectId(studentId)) {
    return fail(res, "Invalid exam or student");
  }
  const [exam, student, sat] = await Promise.all([
    Exam.findById(examId).lean(),
    Student.findById(studentId).select("user guardians.user class").lean(),
    Result.findOne({ exam: examId, student: studentId }).select("class").lean(),
  ]);
  if (!exam) return fail(res, "Exam not found", 404);
  if (!student) return fail(res, "Student not found", 404);
  const classId = sat?.class || student.class;

  const { role, permissions, _id } = req.user;
  let allowed = role === "admin" || (role === "moderator" && permissions?.results);
  if (role === "teacher") {
    const t = await Teacher.findOne({ user: _id }).lean();
    allowed =
      t?.assignments?.some((a) => idOf(a.class) === idOf(classId)) ||
      (t?.classTeacherOf?.class && idOf(t.classTeacherOf.class) === idOf(classId));
  }
  if (["student", "parent"].includes(role)) {
    const owns =
      idOf(student.user) === idOf(_id) ||
      (student.guardians || []).some((g) => idOf(g.user) === idOf(_id));
    allowed = owns && exam.status === "approved";
  }
  if (!allowed) return fail(res, "These results are not available to you", 403);

  const school = await School.getConfig();
  const [results, { rows, size }, layouts] = await Promise.all([
    Result.find({ exam: exam._id, student: studentId }).populate("subject", "name"),
    standings(exam, classId, school.gradingSystem),
    ReportLayout.find({ class: { $in: [classId, null] } }).lean(),
  ]);
  const me = rows.find((r) => r.id === studentId);
  res.json({
    exam,
    results,
    overallMean: me?.mean ?? 0,
    overall: me ? { ...me, of: size } : { grade: gradeOf(exam, classId, null).grade },
    official: await officialGrades(exam, classId, results),
    layout: layouts.find((l) => l.class) || layouts[0] || null,
  });
});
