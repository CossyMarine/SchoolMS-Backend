import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Class from "../models/Class.js";
import AssessmentConfig from "../models/AssessmentConfig.js";
import { logAction } from "../models/AuditLog.js";
import { calculate } from "../utils/assessment.js";
import { freezePolicies } from "../utils/policies.js";
import { gradeOf } from "../utils/results.js";
import { loadGradings } from "../utils/grading.js";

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
    const frozen = freezePolicies(configs, cls._id);
    if (!frozen.length) return fail(res, `No general grading policy for ${cls.name} in ${exam.academicYear}`);
    gradings.push(...frozen);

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

/** The only marks entry path, for exams with or without papers */
export const paperResults = run(async (req, res) => {
  const exam = await Exam.findById(req.params.examId);
  if (!exam) return fail(res, "Exam not found", 404);
  if (exam.status === "approved") return fail(res, "This exam is approved, so results are locked");

  const { classId, subjectId, entries } = req.body;
  if (!Array.isArray(entries) || !entries.length) return fail(res, "No marks to save");
  if (!exam.classes.some((c) => same(c, classId))) return fail(res, "This exam is not set up for that class");

  // older exams carry no policy yet: freeze the active one on first entry
  if (!exam.gradings.some((g) => g.class === String(classId))) {
    const { gradings, missing } = await loadGradings(exam.academicYear, [classId]);
    if (missing.length) {
      return fail(res, `Missing configuration: no active general grading policy for this class in ${exam.academicYear}`, 422);
    }
    exam.gradings = [...exam.gradings, ...gradings];
    await exam.save();
  }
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
      doc.grade = gradeOf(exam, classId, doc.totalPercentage, null, subjectId).grade;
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
