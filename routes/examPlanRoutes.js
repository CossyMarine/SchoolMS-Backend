import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import School from "../models/School.js";
import Class from "../models/Class.js";
import ClassSubject from "../models/ClassSubject.js";
import StudentSubject from "../models/StudentSubject.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import AssessmentConfig from "../models/AssessmentConfig.js";
import { logAction } from "../models/AuditLog.js";

const same = (a, b) => String(a) === String(b);
const fail = (res, message, code = 400) => res.status(code).json({ message });
const run = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (err) {
    const bad = ["ValidationError", "CastError"].includes(err.name);
    res.status(bad ? 400 : 500).json({ message: bad ? "Check the values entered" : "Something went wrong", error: err.message });
  }
};
const isStaffAdmin = (user) => ["admin", "moderator"].includes(user.role);
const sameStream = (a, b) => !a || !b || a === b;
const bySitting = (a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`);
const invigilatorName = { path: "schedule.invigilator", select: "user", populate: { path: "user", select: "fullName" } };

async function currentPeriod() {
  const school = await School.getConfig();
  const year = school.academicYears.find((y) => y.isCurrent);
  return { academicYear: year?.year || "", term: year?.terms.find((t) => t.isCurrent)?.name || "" };
}

/** subjects, papers and grading rules for the chosen classes */
async function gather(academicYear, classIds) {
  const [classes, links, configs] = await Promise.all([
    Class.find({ _id: { $in: classIds } }).lean(),
    ClassSubject.find({ class: { $in: classIds } }).populate("subject", "name").lean(),
    AssessmentConfig.find({ status: "active", academicYear }).lean(),
  ]);

  const subjects = [];
  const setups = [];
  const gradings = [];
  const problems = [];
  for (const cls of classes) {
    const has = (c) => c.classes.some((id) => same(id, cls._id));
    const policy =
      configs.find((c) => c.kind === "grading" && has(c)) ||
      configs.find((c) => c.kind === "grading" && !c.classes.length);
    if (policy) gradings.push({ class: String(cls._id), name: policy.name, version: policy.version, bands: policy.bands, passMark: policy.passMark });
    else problems.push(`No active grading policy for ${cls.name}`);

    const mine = links.filter((l) => l.subject && same(l.class, cls._id));
    if (!mine.length) problems.push(`No subjects are set for ${cls.name}`);
    for (const l of mine) {
      const key = { class: String(cls._id), subject: String(l.subject._id) };
      subjects.push({ ...key, className: cls.name, subjectName: l.subject.name, optional: !l.isCompulsory });
      const c = configs.find((x) => x.kind === "papers" && same(x.subject, l.subject._id) && has(x));
      if (c) {
        setups.push({
          ...key, className: cls.name, subjectName: l.subject.name,
          name: c.name, version: c.version, method: c.method, bestOf: c.bestOf,
          papers: c.papers.map((p) => ({ ...p, _id: String(p._id) })),
        });
      }
    }
  }
  return { subjects, setups, gradings, problems };
}

export const planData = run(async (req, res) => {
  const period = await currentPeriod();
  const academicYear = String(req.query.academicYear || period.academicYear);
  const classIds = String(req.query.classIds || "").split(",").filter(Boolean);
  const data = await gather(academicYear, classIds);
  res.json({ ...period, academicYear, ...data });
});

function buildComponents({ preset = "end", catWeight = 30, components }) {
  if (preset === "end") return [{ name: "End Term", weight: 100, usesPapers: true }];
  if (preset === "cat_end") {
    const w = Number(catWeight);
    if (!(w > 0 && w < 100)) return null;
    return [{ name: "CAT", weight: w }, { name: "End Term", weight: 100 - w, usesPapers: true }];
  }
  const list = (components || []).map((c) => ({ name: String(c.name || "").trim(), weight: Number(c.weight), maxScore: Number(c.maxScore) || 100, usesPapers: !!c.usesPapers }));
  const total = list.reduce((t, c) => t + c.weight, 0);
  const ok = list.every((c) => c.name && c.weight > 0) && Math.abs(total - 100) < 0.001 && list.filter((c) => c.usesPapers).length === 1;
  return ok ? list : null;
}

export const createPlan = run(async (req, res) => {
  const { name, classes, excludeSubjects = [], excludePapers = [], publish } = req.body;
  const period = await currentPeriod();
  const academicYear = req.body.academicYear || period.academicYear;
  const term = req.body.term || period.term;
  if (!name?.trim()) return fail(res, "Give the exam a name");
  if (!academicYear || !term) return fail(res, "Set the current year and term in the academic calendar");
  if (!Array.isArray(classes) || !classes.length) return fail(res, "Select at least one class");
  const components = buildComponents(req.body);
  if (!components) return fail(res, "The final mark parts must total 100%, with one marked by papers");

  const data = await gather(academicYear, classes);
  if (data.problems.length) return fail(res, data.problems.join(". "));
  const skipped = (s) => excludeSubjects.some((x) => same(x.class, s.class) && same(x.subject, s.subject));
  const subjects = data.subjects.filter((s) => !skipped(s));
  if (!subjects.length) return fail(res, "Select at least one subject");

  const skip = new Set(excludePapers.map(String));
  const setups = data.setups.filter((s) => !skipped(s)).map((s) => ({ ...s, papers: s.papers.filter((p) => !skip.has(p._id)) }));
  const broken = setups.find((s) => !s.papers.length || (s.method === "bestOf" && s.papers.length < s.bestOf));
  if (broken) return fail(res, `Too few papers left for ${broken.subjectName}`);

  const exam = await Exam.create({
    name: name.trim(), academicYear, term, classes, components, subjects,
    paperSetups: setups, gradings: data.gradings, status: publish ? "open" : "draft",
  });
  await logAction({ actor: req.user, action: "EXAM_CREATED", targetType: "Exam", targetId: exam._id, details: { name }, req });
  res.status(201).json({ exam });
});

/** keeps subjects, papers, grading and timetable in step with the exam's classes */
async function syncClasses(exam, classIds) {
  const keep = new Set(classIds);
  const have = new Set(exam.subjects.map((s) => s.class));
  const added = classIds.filter((id) => !have.has(id));
  const data = added.length ? await gather(exam.academicYear, added) : { subjects: [], setups: [], gradings: [], problems: [] };
  if (data.problems.length) return data.problems.join(". ");

  exam.subjects = [...exam.subjects.filter((s) => keep.has(s.class)), ...data.subjects];
  exam.paperSetups = [...exam.paperSetups.filter((s) => keep.has(s.class)), ...data.setups];
  exam.gradings = [...exam.gradings.filter((g) => keep.has(g.class)), ...data.gradings];
  exam.schedule = exam.schedule
    .map((s) => {
      const row = s.toObject();
      row.classes = row.classes.filter((c) => keep.has(String(c)));
      return row;
    })
    .filter((row) => row.classes.length);
  return null;
}

/** PATCH /api/exams/:examId */
export const updateExam = run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId);
  if (!exam) return fail(res, "Exam not found", 404);
  if (exam.status === "approved") return fail(res, "This exam is approved and locked");

  const { name, academicYear, term, classes, components } = req.body;
  if (name !== undefined) {
    if (!String(name).trim()) return fail(res, "Exam name can't be empty");
    exam.name = String(name).trim();
  }
  if (academicYear !== undefined) exam.academicYear = academicYear;
  if (term !== undefined) exam.term = term;

  if (classes !== undefined) {
    if (!Array.isArray(classes) || !classes.length) return fail(res, "Select at least one class");
    const ids = [...new Set(classes.map(String))];
    const removed = exam.classes.filter((c) => !ids.includes(String(c)));
    if (removed.length && (await Result.exists({ exam: exam._id, class: { $in: removed } }))) {
      return fail(res, "Marks are already entered for a class you removed");
    }
    exam.classes = ids;
    // older exams have no subject list, so there is nothing to sync
    if (exam.subjects.length) {
      const problem = await syncClasses(exam, ids);
      if (problem) return fail(res, problem);
    }
  }

  if (components !== undefined) {
    if (await Result.exists({ exam: exam._id })) {
      return fail(res, "Marks are already entered, so the mark parts can't change");
    }
    const list = (Array.isArray(components) ? components : []).map((c) => ({
      name: String(c.name || "").trim(),
      weight: Number(c.weight),
      maxScore: c.maxScore === undefined || c.maxScore === "" ? 100 : Number(c.maxScore),
      usesPapers: !!c.usesPapers,
    }));
    const total = list.reduce((t, c) => t + c.weight, 0);
    if (!list.length || list.some((c) => !c.name || !(c.weight > 0) || !(c.maxScore > 0))) {
      return fail(res, "Each mark part needs a name, weight and maximum score");
    }
    if (Math.abs(total - 100) > 0.001) return fail(res, `The mark parts must total 100% (now ${total}%)`);
    if (list.filter((c) => c.usesPapers).length > 1) return fail(res, "Only one mark part can use papers");
    exam.components = list;
  }

  await exam.save();
  await logAction({ actor: req.user, action: "EXAM_UPDATED", targetType: "Exam", targetId: exam._id, details: { name: exam.name }, req });
  res.json({ exam });
});

const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

function checkSchedule(items, exam) {
  const streams = (a, b) => sameStream(a.stream, b.stream);
  const label = (s) => `${s.subjectName} ${s.paperName || ""}`.trim();
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    for (let j = 0; j < i; j++) {
      const b = items[j];
      const shared = a.classes.filter((c) => b.classes.some((d) => same(c, d)));
      const paper = same(a.subject, b.subject) && (a.paperId || "") === (b.paperId || "");
      if (paper && shared.length && streams(a, b)) return `${label(a)} is scheduled twice for the same class`;
      const overlap = a.date === b.date && minutes(a.start) < minutes(b.start) + b.duration && minutes(b.start) < minutes(a.start) + a.duration;
      if (!overlap) continue;
      // two optional subjects may run side by side
      const optional = (s, c) => exam.subjects.find((x) => same(x.class, c) && same(x.subject, s.subject))?.optional;
      if (!same(a.subject, b.subject) && streams(a, b) && shared.some((c) => !(optional(a, c) && optional(b, c)))) {
        return `Clash on ${a.date}: ${label(a)} and ${label(b)} for the same class`;
      }
      if (same(a.subject, b.subject) && !paper && shared.length && streams(a, b)) return `Clash on ${a.date}: two ${a.subjectName} papers at once`;
      if (a.venue && a.venue.toLowerCase() === b.venue?.toLowerCase() && !paper) return `${a.venue} is double-booked on ${a.date}`;
      if (a.invigilator && same(a.invigilator, b.invigilator) && !(paper && a.venue === b.venue)) return `An invigilator is double-booked on ${a.date}`;
    }
  }
  return null;
}

export const saveSchedule = run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId);
  if (!exam) return fail(res, "Exam not found", 404);
  if (exam.status === "approved") return fail(res, "This exam is approved and locked");
  if (!Array.isArray(req.body.schedule)) return fail(res, "Send the timetable");

  const items = [];
  for (const s of req.body.schedule) {
    // accept ids or the populated objects returned by getSchedule
    const classes = (s.classes || []).map((c) => String(c?._id || c));
    const linked = classes.map((c) => exam.subjects.find((x) => same(x.class, c) && same(x.subject, s.subject)));
    if (!classes.length || linked.some((x) => !x)) return fail(res, "A timetable row has a class that does not sit that subject");
    let paperName = "";
    for (const c of classes) {
      const setup = exam.paperSetups.find((x) => x.class === c && same(x.subject, s.subject));
      if (!setup) continue;
      const p = setup.papers.find((x) => x._id === s.paperId);
      if (!p) return fail(res, `Choose a paper for ${setup.subjectName}`);
      paperName = p.name;
    }
    if (!s.date || !s.start || !(Number(s.duration) > 0)) return fail(res, "Every row needs a date, start time and duration");
    items.push({
      ...s, classes, paperName, subjectName: linked[0].subjectName,
      duration: Number(s.duration), invigilator: s.invigilator?._id || s.invigilator || undefined,
    });
  }
  const clash = checkSchedule(items, exam);
  if (clash) return fail(res, clash);

  exam.schedule = items;
  await exam.save();
  await logAction({ actor: req.user, action: "EXAM_SCHEDULE_SAVED", targetType: "Exam", targetId: exam._id, details: { count: items.length }, req });
  res.json({ schedule: exam.schedule });
});

/** rows of a populated schedule that one student sits */
function studentRows(exam, student, picks) {
  return (exam.schedule || []).filter((r) => {
    if (!sameStream(r.stream, student.stream)) return false;
    if (!r.classes.some((c) => same(c._id, student.class))) return false;
    const link = exam.subjects?.find((x) => same(x.class, student.class) && same(x.subject, r.subject));
    if (!link?.optional) return true;
    return picks.some((p) => same(p.student, student._id) && same(p.subject, r.subject) && p.academicYear === exam.academicYear);
  });
}

const publishedExams = (filter = {}) =>
  Exam.find({ ...filter, status: { $ne: "draft" }, "schedule.0": { $exists: true } })
    .sort({ createdAt: -1 })
    .populate("schedule.classes", "name")
    .populate(invigilatorName)
    .lean();

const summary = (exam, schedule) => ({
  _id: exam._id, name: exam.name, term: exam.term,
  academicYear: exam.academicYear, status: exam.status,
  schedule: schedule.sort(bySitting),
});

export const getSchedule = run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId)
    .populate("schedule.classes", "name")
    .populate(invigilatorName)
    .lean();
  if (!exam) return fail(res, "Exam not found", 404);

  let rows = exam.schedule || [];
  if (exam.status === "draft" && !isStaffAdmin(req.user)) rows = [];
  if (["student", "parent"].includes(req.user.role)) {
    const kids = await Student.find({ $or: [{ user: req.user._id }, { "guardians.user": req.user._id }] }).select("class stream").lean();
    const picks = await StudentSubject.find({ student: { $in: kids.map((k) => k._id) } }).lean();
    const mine = new Set(kids.flatMap((k) => studentRows({ ...exam, schedule: rows }, k, picks)));
    rows = rows.filter((r) => mine.has(r));
  }
  rows.sort(bySitting);
  res.json({ name: exam.name, schedule: rows });
});

/** GET /api/exams/timetables/student/:studentId */
export const studentExamTimetables = run(async (req, res) => {
  const student = await Student.findById(req.params.studentId).lean();
  if (!student) return fail(res, "Student not found", 404);
  const allowed =
    isStaffAdmin(req.user) || req.user.role === "teacher" ||
    same(student.user, req.user._id) ||
    (student.guardians || []).some((g) => same(g.user, req.user._id));
  if (!allowed) return fail(res, "Not authorized", 403);

  const [exams, picks] = await Promise.all([
    publishedExams({ classes: student.class }),
    StudentSubject.find({ student: student._id }).lean(),
  ]);
  res.json({
    exams: exams.map((e) => summary(e, studentRows(e, student, picks))).filter((e) => e.schedule.length),
  });
});

/** GET /api/exams/timetables/mine — sittings a teacher teaches or invigilates */
export const teacherExamTimetables = run(async (req, res) => {
  const teacher = await Teacher.findOne({ user: req.user._id }).lean();
  if (!teacher) return res.json({ exams: [] });

  const teaches = (r) =>
    (teacher.assignments || []).some(
      (a) => same(a.subject, r.subject) && sameStream(a.stream, r.stream) && r.classes.some((c) => same(c._id, a.class))
    );
  const exams = await publishedExams();
  res.json({
    exams: exams
      .map((e) =>
        summary(
          e,
          e.schedule
            .map((r) => ({ ...r, teaching: teaches(r), invigilating: same(r.invigilator?._id, teacher._id) }))
            .filter((r) => r.teaching || r.invigilating)
        )
      )
      .filter((e) => e.schedule.length),
  });
});

export const publishExam = run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId);
  if (!exam) return fail(res, "Exam not found", 404);
  if (exam.status !== "draft") return fail(res, "Only a draft exam can be published");
  exam.status = "open";
  await exam.save();
  await logAction({ actor: req.user, action: "EXAM_PUBLISHED", targetType: "Exam", targetId: exam._id, req });
  res.json({ exam });
});

export const examOverview = run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId).populate("classes", "name").lean();
  if (!exam) return fail(res, "Exam not found", 404);
  const ids = exam.classes.map((c) => c._id);
  const [students, picks, teachers, results] = await Promise.all([
    Student.find({ class: { $in: ids }, status: "active" }).select("class").lean(),
    StudentSubject.find({ academicYear: exam.academicYear }).lean(),
    Teacher.find({ "assignments.class": { $in: ids } }).populate("user", "fullName").lean(),
    Result.find({ exam: exam._id }).setOptions({ withIncomplete: true }).select("class subject status").lean(),
  ]);

  const progress = (exam.subjects || []).map((s) => {
    let list = students.filter((x) => same(x.class, s.class));
    if (s.optional) list = list.filter((x) => picks.some((p) => same(p.student, x._id) && same(p.subject, s.subject)));
    const mine = results.filter((r) => same(r.class, s.class) && same(r.subject, s.subject));
    return {
      ...s,
      className: exam.classes.find((c) => same(c._id, s.class))?.name,
      teachers: teachers
        .filter((t) => t.assignments.some((a) => same(a.class, s.class) && same(a.subject, s.subject)))
        .map((t) => t.user?.fullName),
      expected: list.length,
      complete: mine.filter((r) => r.status !== "incomplete").length,
      incomplete: mine.filter((r) => r.status === "incomplete").length,
    };
  });
  res.json({ exam, progress });
});

/** stops marks for draft exams and for subjects left out of an exam */
export const examAllows = run(async (req, res, next) => {
  const exam = await Exam.findById(req.params.examId).select("status subjects").lean();
  if (!exam?.subjects?.length) return next(); // older exams
  if (exam.status === "draft") return fail(res, "Publish this exam before entering marks");
  const { classId, subjectId } = req.body;
  if (!exam.subjects.some((s) => same(s.class, classId) && same(s.subject, subjectId))) {
    return fail(res, "This subject is not part of the exam for that class");
  }
  next();
});
