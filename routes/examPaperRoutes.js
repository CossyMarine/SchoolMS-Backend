import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Class from "../models/Class.js";
import AssessmentConfig from "../models/AssessmentConfig.js";
import { logAction } from "../models/AuditLog.js";
import { calculate, gradeFor } from "../utils/assessment.js";

const same = (a, b) => String(a) === String(b);
const fail = (res, message, code = 400) => res.status(code).json({ message });
const run = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (err) {
    res.status(500).json({ message: "Something went wrong", error: err.message });
  }
};

/** POST /api/exams/:examId/papers { componentId } */
export const linkPapers = run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId);
  if (!exam) return fail(res, "Exam not found", 404);
  if (exam.status === "approved" || (await Result.exists({ exam: exam._id }))) {
    return fail(res, "Papers can only be linked before marks are entered");
  }
  const component = exam.components.id(req.body.componentId);
  if (!component) return fail(res, "Choose a component");

  const [configs, classes] = await Promise.all([
    AssessmentConfig.find({ status: "active", academicYear: exam.academicYear }).populate("subject", "name").lean(),
    Class.find({ _id: { $in: exam.classes } }).lean(),
  ]);

  const setups = [];
  const gradings = [];
  for (const cls of classes) {
    const has = (c) => c.classes.some((id) => same(id, cls._id));
    const policy =
      configs.find((c) => c.kind === "grading" && has(c)) ||
      configs.find((c) => c.kind === "grading" && !c.classes.length);
    if (!policy) return fail(res, `No active grading policy for ${cls.name} in ${exam.academicYear}`);
    gradings.push({ class: String(cls._id), name: policy.name, version: policy.version, bands: policy.bands, passMark: policy.passMark });

    for (const c of configs.filter((x) => x.kind === "papers" && x.subject && has(x))) {
      setups.push({
        class: String(cls._id), className: cls.name,
        subject: String(c.subject._id), subjectName: c.subject.name,
        name: c.name, version: c.version, method: c.method, bestOf: c.bestOf,
        papers: c.papers.map((p) => ({ ...p, _id: String(p._id) })),
      });
    }
  }
  if (!setups.length) return fail(res, "No active paper structure matches these classes and year");

  exam.components.forEach((c) => { c.usesPapers = same(c._id, component._id); });
  exam.paperSetups = setups;
  exam.gradings = gradings;
  await exam.save();
  await logAction({ actor: req.user, action: "EXAM_PAPERS_LINKED", targetType: "Exam", targetId: exam._id, details: { setups, gradings }, req });
  res.json({ exam });
});

/** Takes over marks entry for linked exams; other exams carry on to enterResults. */
export const paperResults = run(async (req, res, next) => {
  const exam = await Exam.findById(req.params.examId);
  if (!exam || !exam.components.some((c) => c.usesPapers)) return next();
  if (exam.status === "approved") return fail(res, "This exam is approved, so results are locked");

  const { classId, subjectId, entries } = req.body;
  if (!Array.isArray(entries) || !entries.length) return fail(res, "No marks to save");
  const grading = exam.gradings.find((g) => g.class === String(classId));
  if (!grading) return fail(res, "This exam is not set up for that class");
  const setup = exam.paperSetups.find((s) => s.class === String(classId) && s.subject === String(subjectId));

  const docs = [];
  for (const entry of entries) {
    const doc =
      (await Result.findOne({ exam: exam._id, student: entry.studentId, subject: subjectId })) ||
      new Result({ exam: exam._id, student: entry.studentId, subject: subjectId, class: classId });

    const scores = [];
    let complete = true;
    for (const comp of exam.components) {
      let value = entry.scores?.find((s) => same(s.componentId, comp._id))?.score;
      let max = comp.maxScore;

      if (comp.usesPapers && setup) {
        // keep saved paper marks if the screen sent none
        const sent = entry.paperScores || doc.paperScores;
        const rows = setup.papers.map((p) => {
          const m = sent.find((x) => same(x.paperId, p._id));
          const blank = m?.score === undefined || m?.score === null || m?.score === "";
          const state = ["absent", "exempt"].includes(m?.state) ? m.state : blank ? "missing" : "entered";
          return { paperId: p._id, name: p.name, type: p.type, maxScore: p.maxScore, state, score: state === "entered" ? Number(m.score) : undefined };
        });
        doc.paperScores = rows;
        const papers = setup.papers.filter((p, i) => rows[i].state !== "exempt");
        const marks = Object.fromEntries(rows.map((r) => [r.paperId, r.score]));
        const out = calculate({ ...setup, papers }, marks);
        if (out.error) return fail(res, out.error);
        value = out.complete ? out.percentage : undefined;
        max = 100;
      }

      if (value === undefined || value === null || value === "") {
        complete = false;
        continue;
      }
      const score = Number(value);
      if (!(score >= 0 && score <= max)) return fail(res, `${comp.name} must be between 0 and ${max}`);
      scores.push({ componentId: comp._id, componentName: comp.name, score, maxScore: max });
    }

    doc.scores = scores;
    doc.enteredBy = req.user._id;
    doc.teacherComment = entry.comment;
    doc.status = complete ? "complete" : "incomplete";
    if (complete) {
      doc.recalculate(exam.components);
      doc.grade = gradeFor(doc.totalPercentage, grading.bands)?.grade;
    } else {
      doc.totalPercentage = null;
      doc.grade = "Incomplete";
    }
    docs.push(doc);
  }

  // saved only after every entry has passed validation
  for (const doc of docs) await doc.save();
  await logAction({ actor: req.user, action: "RESULTS_ENTERED", targetType: "Exam", targetId: exam._id, details: { classId, subjectId, count: docs.length }, req });
  res.json({ message: `${docs.length} results saved`, results: docs });
});

export const blockIncomplete = run(async (req, res, next) => {
  const count = await Result.countDocuments({ exam: req.params.examId, status: "incomplete" });
  if (count) return fail(res, `${count} results are incomplete. Enter or resolve the missing marks first.`);
  next();
});
