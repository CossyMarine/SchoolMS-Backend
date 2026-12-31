import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Class from "../models/Class.js";
import AssessmentConfig from "../models/AssessmentConfig.js";
import { logAction } from "../models/AuditLog.js";
import { activePapers, calculate, paperRows, excuseFor } from "../utils/assessment.js";
import { freezePolicies } from "../utils/policies.js";
import { gradeOf } from "../utils/results.js";
import { loadGradings, resolvePolicy } from "../utils/grading.js";

const HELD = ["absent", "exempt", "incomplete", "retake"];
const same = (a, b) => String(a) === String(b);
const blank = (v) => v === undefined || v === null || v === "";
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
    if (!frozen.length) return fail(res, `No grading policy for ${cls.name} in ${exam.academicYear}`);
    gradings.push(...frozen);

    for (const c of configs.filter((x) => x.kind === "papers" && x.subject && has(x))) {
      setups.push({
        class: String(cls._id), className: cls.name,
        subject: String(c.subject._id), subjectName: c.subject.name,
        name: c.name, version: c.version, method: c.method, bestOf: c.bestOf, outOf: c.outOf,
        papers: activePapers(c.papers).map((p) => ({ ...p, _id: String(p._id) })),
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

  if (!resolvePolicy(exam.gradings, classId, subjectId)) {
    // only adds policies the exam doesn't have yet; frozen ones are never replaced
    const { gradings } = await loadGradings(exam.academicYear, [classId]);
    const keyOf = (g) => `${g.class}:${g.subject || ""}`;
    const have = new Set(exam.gradings.map(keyOf));
    const merged = [...exam.gradings, ...gradings.filter((g) => !have.has(keyOf(g)))];
    if (!resolvePolicy(merged, classId, subjectId)) {
      return fail(res, `Missing configuration: no active grading policy for this subject and class in ${exam.academicYear}`, 422);
    }
    exam.gradings = merged;
    await exam.save();
  }
  const setup = exam.paperSetups.find((s) => s.class === String(classId) && s.subject === String(subjectId));

  const docs = [];
  for (const entry of entries) {
    const doc =
      (await Result.findOne({ exam: exam._id, student: entry.studentId, subject: subjectId })) ||
      new Result({ exam: exam._id, student: entry.studentId, subject: subjectId, class: classId });

    const scores = [];
    const states = [];
    const blockers = [];
    const flags = new Set();
    let retaken = false;

    for (const comp of exam.components) {
      const sent = entry.scores?.find((s) => same(s.componentId, comp._id));
      const before = doc.componentStates?.find((s) => same(s.componentId, comp._id));
      let value = sent?.score;
      let max = comp.maxScore;
      let state = HELD.includes(sent?.state) ? sent.state : blank(value) ? "missing" : "entered";
      let held = [state];

      if (comp.usesPapers && setup) {
        const previous = doc.paperScores || [];
        const rows = paperRows(setup.papers, entry.paperScores || previous, previous);
        doc.paperScores = rows;
        rows.forEach((r) => {
          if (HELD.includes(r.state)) flags.add(r.state);
          if (r.retaken) retaken = true;
        });
        const papers = setup.papers.filter((p, i) => rows[i].state !== "exempt");
        const marks = Object.fromEntries(rows.map((r) => [r.paperId, r.score]));
        const out = calculate({ ...setup, papers }, marks);
        if (out.error) return fail(res, out.error);

        const waiting = rows.some((r) => ["retake", "incomplete"].includes(r.state));
        max = 100;
        value = out.complete && !waiting ? out.percentage : undefined;
        if (rows.every((r) => r.state === "exempt")) state = "exempt";
        else if (value !== undefined) state = "entered";
        else {
          held = rows
            .filter((r, i) => r.state !== "entered" && (setup.papers[i].required !== false || ["retake", "incomplete"].includes(r.state)))
            .map((r) => r.state);
          if (!held.length) held = ["missing"];
          state = held.find((s) => s !== "exempt") || "exempt";
        }
      }

      if (before?.state === "retake" || sent?.retaken) retaken = true;
      if (state !== "entered") {
        states.push({ componentId: comp._id, name: comp.name, state });
        if (HELD.includes(state)) flags.add(state);
        if (state !== "exempt") blockers.push(...held);
        continue;
      }
      const score = Number(value);
      if (!(score >= 0 && score <= max)) return fail(res, `${comp.name} must be between 0 and ${max}`);
      scores.push({ componentId: comp._id, componentName: comp.name, score, maxScore: max });
    }

    const complete = !blockers.length && scores.length > 0;
    doc.set({
      scores,
      componentStates: states,
      flags: [...flags],
      retaken,
      enteredBy: req.user._id,
      teacherComment: entry.comment,
      status: complete ? "complete" : "incomplete",
      excuse: complete ? "" : blockers.length ? excuseFor(blockers) : "exempt",
      outOf: setup?.outOf || 100,
    });
    if (complete) {
      doc.recalculate(exam.components);
      doc.marks = Math.round(doc.totalPercentage * doc.outOf) / 100;
      const band = gradeOf(exam, classId, doc.totalPercentage, null, subjectId);
      doc.set({ grade: band.grade, descriptor: band.descriptor, description: band.description, points: band.points });
    } else {
      doc.set({ totalPercentage: null, marks: null, grade: "Incomplete", descriptor: undefined, description: undefined, points: undefined });
    }
    docs.push(doc);
  }

  for (const doc of docs) await doc.save();
  await logAction({ actor: req.user, action: "RESULTS_ENTERED", targetType: "Exam", targetId: exam._id, details: { classId, subjectId, count: docs.length }, req });
  res.json({ message: `${docs.length} results saved`, results: docs });
});
