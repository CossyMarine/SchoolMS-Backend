import mongoose from "mongoose";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import School from "../models/School.js";
import ClassSubject from "../models/ClassSubject.js";
import OfficialProfile from "../models/OfficialProfile.js";
import ReportLayout from "../models/ReportLayout.js";
import ReportRemark from "../models/ReportRemark.js";
import RubricResult from "../models/RubricResult.js";
import ExamStanding from "../models/ExamStanding.js";
import { logAction } from "../models/AuditLog.js";
import { standings, examStandings, excuseOf, gradeOf, idOf, round2 } from "../utils/results.js";
import { gradeFor } from "../utils/assessment.js";
import { resolvePolicy } from "../utils/grading.js";
import { competencySummary } from "../utils/overall.js";

const fail = (res, message, code = 400) => res.status(code).json({ message });
const run = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (err) {
    res.status(500).json({ message: "Something went wrong", error: err.message });
  }
};
const meanOf = (values) => {
  const list = values.filter((v) => typeof v === "number");
  return list.length ? round2(list.reduce((t, v) => t + v, 0) / list.length) : null;
};
const tally = (grades) =>
  grades.filter(Boolean).reduce((map, g) => ({ ...map, [g]: (map[g] || 0) + 1 }), {});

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

  const rows = await examStandings(exam);
  if (rows.some((r) => r.gradeMissing)) {
    return fail(res, "Missing configuration: an overall grading policy chosen in the rules is not active", 422);
  }

  const updates = rows.flatMap((row) =>
    row.subjectResults.map((s) => ({
      updateOne: {
        filter: { _id: s.resultId },
        update: { $set: { classPosition: s.position, subjectPosition: s.position, subjectStreamPosition: s.streamPosition } },
      },
    }))
  );
  if (updates.length) await Result.bulkWrite(updates);

  const revision = exam.revision || 1;
  await ExamStanding.deleteMany({ exam: exam._id, revision }); // left over from a failed attempt
  await ExamStanding.insertMany(
    rows.map((row) => ({ exam: exam._id, revision, class: row.class, student: row.id, row }))
  );

  exam.set({ status: "approved", approvedBy: req.user._id, approvedAt: new Date() });
  await exam.save();
  await logAction({ actor: req.user, action: "EXAM_APPROVED", targetType: "Exam", targetId: exam._id, details: { revision }, req });
  res.json({ message: "Exam approved and positions calculated", exam });
});

/** POST /api/exams/:examId/reopen { reason } — the old published revision is kept */
export const reopenExam = run(async (req, res) => {
  const reason = String(req.body.reason || "").trim();
  if (!reason) return fail(res, "Say why the exam is being reopened");
  const exam = await Exam.findById(req.params.examId);
  if (!exam || exam.status !== "approved") return fail(res, "Only an approved exam can be reopened");
  const from = exam.revision || 1;
  exam.set({ status: "open", revision: from + 1, approvedBy: undefined, approvedAt: undefined, resultRules: [], officialProfiles: [] });
  await exam.save();
  await logAction({ actor: req.user, action: "EXAM_REOPENED", targetType: "Exam", targetId: exam._id, details: { reason, from }, req });
  res.json({ exam });
});

export const getExamSummary = run(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.examId)) return fail(res, "Invalid exam");
  const exam = await Exam.findById(req.params.examId).populate("classes", "name").lean();
  if (!exam) return fail(res, "Exam not found", 404);
  const school = await School.getConfig();
  const live = exam.status === "approved" ? null : await examStandings(exam);

  const classes = await Promise.all(
    exam.classes.map(async (cls) => {
      const [rows, results, activeStudents, subjectsAssigned] = await Promise.all([
        live ? live.filter((r) => r.class === idOf(cls)) : standings(exam, cls._id).then((s) => s.rows),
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
        mean: meanOf(results.map((r) => r.totalPercentage)),
        subjects: [...bySubject].map(([id, list]) => ({
          id, name: list[0].subject?.name || "—", mean: meanOf(list.map((r) => r.totalPercentage)), count: list.length,
        })),
        students: rows.filter((r) => r.subjects > 0).sort((a, b) => (b.value ?? -1) - (a.value ?? -1)),
      };
    })
  );
  res.json({ exam, classes, gradingSystem: school.gradingSystem });
});

/** GET /api/exams/:examId/class/:classId/broadsheet?stream= */
export const getBroadsheet = run(async (req, res) => {
  const { examId, classId } = req.params;
  if (!mongoose.isValidObjectId(examId)) return fail(res, "Invalid exam");
  const exam = await Exam.findById(examId).lean();
  if (!exam) return fail(res, "Exam not found", 404);
  const { rows } = await standings(exam, classId);
  const shown = req.query.stream ? rows.filter((r) => r.stream === req.query.stream) : rows;

  const subjects = new Map();
  for (const s of shown.flatMap((r) => r.subjectResults || [])) {
    if (!subjects.has(s.subject)) subjects.set(s.subject, { id: s.subject, name: s.subjectName, list: [] });
    subjects.get(s.subject).list.push(s);
  }
  res.json({
    exam: { _id: exam._id, name: exam.name, term: exam.term, academicYear: exam.academicYear, status: exam.status },
    subjects: [...subjects.values()].map(({ id, name, list }) => ({
      id, name,
      mean: meanOf(list.map((s) => s.percentage)),
      count: list.filter((s) => s.percentage !== null).length,
    })),
    rows: shown,
  });
});

/** GET /api/exams/:examId/analytics */
export const getExamAnalytics = run(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.examId)) return fail(res, "Invalid exam");
  const exam = await Exam.findById(req.params.examId).populate("classes", "name").lean();
  if (!exam) return fail(res, "Exam not found", 404);
  const live = exam.status === "approved" ? null : await examStandings(exam);

  const classes = await Promise.all(
    exam.classes.map(async (cls) => {
      const rows = live ? live.filter((r) => r.class === idOf(cls)) : (await standings(exam, cls._id)).rows;
      const bySubject = new Map();
      for (const s of rows.flatMap((r) => r.subjectResults || []).filter((x) => x.percentage !== null)) {
        if (!bySubject.has(s.subject)) bySubject.set(s.subject, []);
        bySubject.get(s.subject).push(s);
      }
      return {
        id: idOf(cls),
        name: cls.name,
        students: rows.length,
        mean: meanOf(rows.map((r) => r.mean)),
        meanPoints: meanOf(rows.map((r) => r.meanPoints)),
        grades: tally(rows.map((r) => r.grade)),
        genders: [...new Set(rows.map((r) => r.gender).filter(Boolean))].map((gender) => ({
          gender, mean: meanOf(rows.filter((r) => r.gender === gender).map((r) => r.mean)),
        })),
        subjects: [...bySubject].map(([id, list]) => {
          const passMark = resolvePolicy(exam.gradings, idOf(cls), id)?.passMark;
          return {
            id,
            name: list[0].subjectName,
            mean: meanOf(list.map((s) => s.percentage)),
            passRate: typeof passMark === "number"
              ? Math.round((list.filter((s) => s.percentage >= passMark).length / list.length) * 100)
              : null,
            grades: tally(list.map((s) => s.grade)),
          };
        }),
      };
    })
  );
  res.json({ classes });
});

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

/** change since the learner's previous approved exam */
async function compareWithPrevious(exam, studentId, results) {
  const earlier = await Exam.find({ status: "approved", _id: { $ne: exam._id }, createdAt: { $lt: exam.createdAt } })
    .sort({ createdAt: -1 }).select("name term academicYear").lean();
  const past = await Result.find({ student: studentId, exam: { $in: earlier.map((e) => e._id) } }).lean();
  const previous = earlier.find((e) => past.some((r) => idOf(r.exam) === idOf(e)));
  if (!previous) return null;
  const old = past.filter((r) => idOf(r.exam) === idOf(previous));
  return {
    exam: previous,
    mean: meanOf(old.map((r) => r.totalPercentage)),
    subjects: results.map((r) => {
      const before = old.find((x) => idOf(x.subject) === idOf(r.subject))?.totalPercentage;
      return {
        subject: idOf(r.subject),
        previous: before ?? null,
        change: typeof before === "number" ? round2(r.totalPercentage - before) : null,
      };
    }),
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
  const family = ["student", "parent"].includes(role);
  if (family) {
    const owns =
      idOf(student.user) === idOf(_id) ||
      (student.guardians || []).some((g) => idOf(g.user) === idOf(_id));
    allowed = owns && exam.status === "approved";
  }
  if (!allowed) return fail(res, "These results are not available to you", 403);

  const [results, { rows, size }, layouts, remark, rubrics] = await Promise.all([
    Result.find({ exam: exam._id, student: studentId }).populate("subject", "name"),
    standings(exam, classId),
    ReportLayout.find({ class: { $in: [classId, null] } }).lean(),
    ReportRemark.findOne({ exam: exam._id, student: studentId }).select("remark").lean(),
    RubricResult.find({ exam: exam._id, student: studentId }).populate("subject", "name").lean(),
  ]);
  const me = rows.find((r) => r.id === studentId);

  const marked = (me?.subjectResults || [])
    .filter((s) => s.percentage !== null)
    .map((s) => ({ ...s, passMark: resolvePolicy(exam.gradings, idOf(classId), s.subject)?.passMark }))
    .sort((a, b) => b.percentage - a.percentage);
  const brief = (s) => ({ subject: s.subject, name: s.subjectName, percentage: s.percentage, grade: s.grade });

  const { resultRules, ...publicExam } = exam;
  res.json({
    exam: family ? publicExam : exam,
    results,
    overallMean: me?.mean ?? null,
    overall: me ? { ...me, of: size } : { grade: gradeOf(exam, classId, null).grade },
    strengths: marked.filter((s) => typeof s.passMark === "number" && s.percentage >= s.passMark).slice(0, 3).map(brief),
    improvements: marked.filter((s) => typeof s.passMark === "number" && s.percentage < s.passMark).map(brief),
    comparison: await compareWithPrevious(exam, studentId, results),
    remark: remark?.remark || "",
    competency: rubrics.length ? competencySummary(rubrics) : null,
    official: await officialGrades(exam, classId, results),
    layout: layouts.find((l) => l.class) || layouts[0] || null,
    subjectMeans: Object.fromEntries(
      [...new Set(rows.flatMap((r) => r.subjectResults.map((s) => s.subject)))].map((id) => [
        id,
        meanOf(rows.flatMap((r) => r.subjectResults.filter((s) => s.subject === id).map((s) => s.percentage))),
      ])
    ),
  });
});
