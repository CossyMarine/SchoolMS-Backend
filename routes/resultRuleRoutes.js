import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import ResultRule from "../models/ResultRule.js";
import AssessmentConfig from "../models/AssessmentConfig.js";
import { logAction } from "../models/AuditLog.js";
import { loadGradings, gradeWith, resolvePolicy } from "../utils/grading.js";
import { attachOverallPolicies, overallOf } from "../utils/overall.js";
import { rankBy } from "../utils/results.js";

const router = express.Router();
router.use(protect, authorize("admin", "moderator"), checkPermission("results"));

const FIELDS = ["excluded", "weights", "classPosition", "streamPosition", "genderPosition", "subjectPosition", "overall", "ranking"];
const run = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    const bad = ["ValidationError", "CastError"].includes(err.name);
    res.status(bad ? 400 : 500).json({ message: bad ? "Check the values entered" : "Something went wrong", error: err.message });
  }
};

router.get("/", run(async (req, res) => {
  const filter = req.query.academicYear ? { academicYear: String(req.query.academicYear) } : {};
  res.json({ rules: await ResultRule.find(filter).lean() });
}));

router.put("/", run(async (req, res) => {
  const { academicYear, classId } = req.body;
  if (!academicYear) return res.status(400).json({ message: "Choose an academic year" });
  const data = Object.fromEntries(FIELDS.filter((f) => f in req.body).map((f) => [f, req.body[f]]));

  const policy = data.overall?.policy;
  if (policy && !(await AssessmentConfig.exists({ family: policy, purpose: "overall", status: "active", academicYear }))) {
    return res.status(400).json({ message: "Choose an active overall grading policy for this year" });
  }
  if (data.ranking?.groups?.some((g) => !g.name?.trim())) {
    return res.status(400).json({ message: "Name every ranking group" });
  }

  const rule =
    (await ResultRule.findOne({ academicYear, class: classId || null })) ||
    new ResultRule({ academicYear, class: classId || null });
  const before = rule.isNew ? null : rule.toObject();
  rule.set({ ...data, updatedBy: req.user._id, version: (before?.version || 0) + 1 });
  await rule.save();
  await logAction({ actor: req.user, action: "RESULT_RULE_SAVED", targetType: "ResultRule", targetId: rule._id, details: { before, after: rule.toObject() }, req });
  res.json({ rule });
}));

/** try a rule on sample learners before saving it
 *  { academicYear, classId, rule, students: [{ name, subjects: [{ subject, percentage }] }] } */
router.post("/preview", run(async (req, res) => {
  const { academicYear, classId, rule = {}, students = [] } = req.body;
  const { gradings, missing } = await loadGradings(academicYear, [classId]);
  if (missing.length) return res.status(422).json({ message: "Missing configuration: no general grading policy for this class" });

  const [full] = await attachOverallPolicies([rule], academicYear);
  const method = full.overall?.method || "mean";
  const bands =
    full.overall?.bands ||
    (!full.overall?.policy && ["mean", "competency"].includes(method) ? resolvePolicy(gradings, classId).bands : null);
  const excluded = new Set((full.excluded || []).map(String));

  const rows = students.map((s) => {
    const subjects = (s.subjects || []).map((x) => {
      const percentage = Number(x.percentage);
      const band = gradeWith(gradings, { classId, subjectId: x.subject, value: percentage });
      return {
        subject: String(x.subject), percentage,
        marks: Number(x.marks ?? percentage), outOf: Number(x.outOf ?? 100),
        grade: band.grade, descriptor: band.descriptor, points: band.points ?? null,
      };
    });
    const overall = overallOf(subjects.filter((x) => !excluded.has(x.subject)), full, bands);
    return { name: s.name, subjects, overall, rank: null };
  });
  rankBy(rows, (r) => r.overall.value, "rank", full.ranking?.method);
  res.json({ students: rows });
}));

router.delete("/:id", run(async (req, res) => {
  const rule = await ResultRule.findByIdAndDelete(req.params.id);
  if (!rule) return res.status(404).json({ message: "Not found" });
  await logAction({ actor: req.user, action: "RESULT_RULE_DELETED", targetType: "ResultRule", targetId: rule._id, details: { before: rule.toObject() }, req });
  res.json({ message: "Deleted" });
}));

export default router;
