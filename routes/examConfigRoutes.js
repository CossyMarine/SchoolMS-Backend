import express from "express";
import { authorize, checkPermission } from "../Middlewares/auth.js";
import AssessmentConfig from "../models/AssessmentConfig.js";
import { logAction } from "../models/AuditLog.js";
import { validateConfig, calculate, gradeFor } from "../utils/assessment.js";

const router = express.Router();
router.use(authorize("admin", "moderator"), checkPermission("results"));

const FIELDS = ["name", "academicYear", "classes", "subject", "method", "bestOf", "outOf", "papers", "purpose", "scale", "scaleMax", "usePoints", "bands", "passMark"];
const pick = (body) =>
  Object.fromEntries(FIELDS.filter((f) => f in body).map((f) => [f, body[f] === "" ? undefined : body[f]]));

const run = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    const bad = ["ValidationError", "CastError"].includes(err.name);
    res.status(bad ? 400 : 500).json({ message: bad ? "Check the values entered" : "Something went wrong", error: err.message });
  }
};
const audit = (req, action, doc, before) =>
  logAction({ actor: req.user, action, targetType: "AssessmentConfig", targetId: doc._id, details: { before, after: doc.toObject() }, req });
const activation = (req) => ({ status: "active", activatedBy: req.user._id, activatedAt: new Date() });
const find = async (req, res, status) => {
  const doc = await AssessmentConfig.findById(req.params.id);
  if (!doc) res.status(404).json({ message: "Not found" });
  else if (status && doc.status !== status) res.status(400).json({ message: `Only a ${status} version allows this. Duplicate it instead.` });
  else return doc;
  return null;
};

/** another active setup for the same subject (or general) covering one of these classes */
const findClash = async (config, family) => {
  if (config.purpose === "overall") return null; // chosen by name in the overall rules
  const others = await AssessmentConfig.find({
    kind: config.kind,
    status: "active",
    purpose: { $ne: "overall" },
    academicYear: config.academicYear,
    subject: config.subject || null,
    ...(family && { family: { $ne: family } }),
  }).lean();
  const mine = (config.classes || []).map(String);
  return others.find((o) =>
    mine.length ? o.classes.some((c) => mine.includes(String(c))) : !o.classes.length
  );
};
const clashMessage = (clash) => `"${clash.name}" is already active for these classes. Archive it first.`;

router.get("/", run(async (req, res) => {
  const items = await AssessmentConfig.find({ kind: req.query.kind }).sort({ name: 1, version: -1 }).lean();
  res.json({ items });
}));

/** papers: { config, marks }; grading: { config, samples: [72, 49.5] } */
router.post("/preview", run(async (req, res) => {
  const { config, marks, samples = [] } = req.body;
  const error = validateConfig(config);
  if (error) return res.status(400).json({ message: error });
  if (config.kind === "grading") {
    return res.json({ results: samples.map((value) => ({ value, band: gradeFor(Number(value), config.bands) })) });
  }
  const result = calculate(config, marks || {});
  if (result.error) return res.status(400).json({ message: result.error });
  res.json(result);
}));

/** save a subject's papers and activate them; editing makes a new version */
router.post("/apply", run(async (req, res) => {
  const previous = req.body._id ? await AssessmentConfig.findById(req.body._id) : null;
  if (req.body._id && !previous) return res.status(404).json({ message: "Not found" });

  const data = { ...pick(req.body), kind: "papers" };
  const error = validateConfig(data);
  if (error) return res.status(400).json({ message: error });
  const clash = await findClash(data, previous?.family);
  if (clash) return res.status(400).json({ message: clashMessage(clash) });

  const last = previous && (await AssessmentConfig.findOne({ family: previous.family }).sort({ version: -1 }));
  const doc = await AssessmentConfig.create({
    ...data,
    ...activation(req),
    createdBy: req.user._id,
    ...(previous && { family: previous.family, version: last.version + 1 }),
  });
  await AssessmentConfig.updateMany({ family: doc.family, status: "active", _id: { $ne: doc._id } }, { status: "archived" });
  await audit(req, "ASSESSMENT_CONFIG_ACTIVATED", doc, previous?.toObject());
  res.status(201).json({ item: doc });
}));

router.post("/", run(async (req, res) => {
  const doc = await AssessmentConfig.create({ ...pick(req.body), kind: req.body.kind, createdBy: req.user._id });
  await audit(req, "ASSESSMENT_CONFIG_CREATED", doc);
  res.status(201).json({ item: doc });
}));

router.put("/:id", run(async (req, res) => {
  const doc = await find(req, res, "draft");
  if (!doc) return;
  const before = doc.toObject();
  await doc.set({ ...pick(req.body), updatedBy: req.user._id }).save();
  await audit(req, "ASSESSMENT_CONFIG_EDITED", doc, before);
  res.json({ item: doc });
}));

router.delete("/:id", run(async (req, res) => {
  const doc = await find(req, res, "draft");
  if (!doc) return;
  await audit(req, "ASSESSMENT_CONFIG_DELETED", doc, doc.toObject());
  await doc.deleteOne();
  res.json({ message: "Deleted" });
}));

router.post("/:id/activate", run(async (req, res) => {
  const doc = await find(req, res, "draft");
  if (!doc) return;
  const error = validateConfig(doc.toObject());
  if (error) return res.status(400).json({ message: error });
  const clash = await findClash(doc, doc.family);
  if (clash) return res.status(400).json({ message: clashMessage(clash) });

  await AssessmentConfig.updateMany({ family: doc.family, status: "active" }, { status: "archived" });
  doc.set(activation(req));
  await doc.save();
  await audit(req, "ASSESSMENT_CONFIG_ACTIVATED", doc);
  res.json({ item: doc });
}));

router.post("/:id/duplicate", run(async (req, res) => {
  const doc = await find(req, res);
  if (!doc) return;
  const { _id, createdAt, updatedAt, activatedAt, activatedBy, updatedBy, ...copy } = doc.toObject();
  const last = await AssessmentConfig.findOne({ family: doc.family }).sort({ version: -1 });
  const item = await AssessmentConfig.create({ ...copy, status: "draft", version: last.version + 1, createdBy: req.user._id });
  await audit(req, "ASSESSMENT_CONFIG_DUPLICATED", item);
  res.status(201).json({ item });
}));

router.post("/:id/archive", run(async (req, res) => {
  const doc = await find(req, res, "active");
  if (!doc) return;
  doc.set({ status: "archived", updatedBy: req.user._id });
  await doc.save();
  await audit(req, "ASSESSMENT_CONFIG_ARCHIVED", doc);
  res.json({ item: doc });
}));

export default router;
