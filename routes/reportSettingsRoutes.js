import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import OfficialProfile from "../models/OfficialProfile.js";
import ReportLayout from "../models/ReportLayout.js";
import { logAction } from "../models/AuditLog.js";

const router = express.Router();
router.use(protect, authorize("admin", "moderator"), checkPermission("results"));

const run = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    const bad = ["ValidationError", "CastError"].includes(err.name);
    res.status(bad ? 400 : 500).json({ message: bad ? err.message : "Something went wrong" });
  }
};
const pick = (body, fields) => Object.fromEntries(fields.filter((f) => f in body).map((f) => [f, body[f]]));
const audit = (req, action, doc) =>
  logAction({ actor: req.user, action, targetType: doc.constructor.modelName, targetId: doc._id, req });

const PROFILE = ["name", "authority", "source", "academicYear", "classes", "bands", "active"];
const LAYOUT = ["title", "logo", "color", "footer", "signatures", "showPositions", "showPapers", "showClassAverage", "showPoints", "showComments"];

router.get("/profiles", run(async (req, res) => {
  res.json({ profiles: await OfficialProfile.find().sort({ academicYear: -1, name: 1 }).lean() });
}));
// only a full admin may change official rules
router.post("/profiles", authorize("admin"), run(async (req, res) => {
  const profile = await OfficialProfile.create(pick(req.body, PROFILE));
  await audit(req, "OFFICIAL_PROFILE_CREATED", profile);
  res.status(201).json({ profile });
}));
router.put("/profiles/:id", authorize("admin"), run(async (req, res) => {
  const profile = await OfficialProfile.findById(req.params.id);
  if (!profile) return res.status(404).json({ message: "Not found" });
  await profile.set(pick(req.body, PROFILE)).save();
  await audit(req, "OFFICIAL_PROFILE_EDITED", profile);
  res.json({ profile });
}));

router.get("/layouts", run(async (req, res) => {
  res.json({ layouts: await ReportLayout.find().lean() });
}));
router.put("/layouts", run(async (req, res) => {
  const layout = await ReportLayout.findOneAndUpdate(
    { class: req.body.classId || null },
    { $set: pick(req.body, LAYOUT) },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  );
  await audit(req, "REPORT_LAYOUT_SAVED", layout);
  res.json({ layout });
}));

export default router;
