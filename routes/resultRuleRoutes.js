import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import ResultRule from "../models/ResultRule.js";
import { logAction } from "../models/AuditLog.js";

const router = express.Router();
router.use(protect, authorize("admin", "moderator"), checkPermission("results"));

const FIELDS = ["excluded", "weights", "classPosition", "streamPosition", "genderPosition", "subjectPosition"];

router.get("/", async (req, res) => {
  const filter = req.query.academicYear ? { academicYear: String(req.query.academicYear) } : {};
  res.json({ rules: await ResultRule.find(filter).lean() });
});

router.put("/", async (req, res) => {
  const { academicYear, classId } = req.body;
  if (!academicYear) return res.status(400).json({ message: "Choose an academic year" });
  const data = Object.fromEntries(FIELDS.filter((f) => f in req.body).map((f) => [f, req.body[f]]));
  const rule = await ResultRule.findOneAndUpdate(
    { academicYear, class: classId || null },
    { $set: data },
    { upsert: true, new: true, runValidators: true }
  );
  await logAction({ actor: req.user, action: "RESULT_RULE_SAVED", targetType: "ResultRule", targetId: rule._id, details: data, req });
  res.json({ rule });
});

router.delete("/:id", async (req, res) => {
  const rule = await ResultRule.findByIdAndDelete(req.params.id);
  if (!rule) return res.status(404).json({ message: "Not found" });
  await logAction({ actor: req.user, action: "RESULT_RULE_DELETED", targetType: "ResultRule", targetId: rule._id, req });
  res.json({ message: "Deleted" });
});

export default router;
