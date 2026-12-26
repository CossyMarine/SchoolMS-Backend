// routes/feeRoutes.js
import express from "express";
import mongoose from "mongoose";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import Student from "../models/Student.js";
import {
  getStudentStatement, recordPayment, reversePayment, getFeeSummaryByClass, getArrears,
} from "../controllers/feeController.js";
import {
  listPayments, listSponsors, createSponsor, recordSponsorPayment, importPayments, sendFeeReminders,
} from "../controllers/feeAdminController.js";
import {
  assignSponsorship, removeSponsorship, resumeSponsorship, sponsorshipHistory,
} from "../controllers/sponsorshipController.js";
import {
  listAdjustments, requestAdjustment, reviewAdjustment, getLedgerChain,
} from "../controllers/adjustmentController.js";
import {
  listStructures, getStructure, createStructure, updateStructure, setStructureStatus, deleteStructure,
  listFeeStudents, setStudentOverride, previewBilling, runBillingNow,
  importFees, importOverrides, importOpeningBalances, getRoster,
} from "../controllers/feeStructureController.js";

import { recordBursary } from "../controllers/bursaryController.js";

import { listFeeAuditLogs } from "../controllers/auditController.js";

const router = express.Router();
router.use(protect);

// reject malformed ids before any handler runs
const validId = (req, res, next, id) =>
  mongoose.isValidObjectId(id) ? next() : res.status(400).json({ message: "Invalid id" });
router.param("id", validId);
router.param("studentId", validId);

const feesAdmin = [authorize("admin", "moderator"), checkPermission("fees")];
const adminOnly = authorize("admin"); // fee setup, billing runs and imports that change what people owe

const canViewStatement = async (req, res, next) => {
  const u = req.user;
  if (u.role === "admin" || (u.role === "moderator" && u.permissions?.fees)) return next();
  if (["student", "parent"].includes(u.role)) {
    const owns = await Student.exists({
      _id: req.params.studentId,
      $or: [{ user: u._id }, { "guardians.user": u._id }],
    });
    if (owns) return next();
  }
  return res.status(403).json({ message: "You don't have access to this module" });
};

/* ---- fee setup (read: fees permission · write: admin) — delete only hides a fee, past records stay ---- */
router.get("/structures", checkPermission("fees"), listStructures);
router.post("/structures/import", adminOnly, importFees);
router.post("/structures", adminOnly, createStructure);
router.get("/structures/:id", checkPermission("fees"), getStructure);
router.patch("/structures/:id", adminOnly, updateStructure);
router.patch("/structures/:id/status", adminOnly, setStructureStatus);
router.delete("/structures/:id", adminOnly, deleteStructure);
router.get("/structures/:id/students", checkPermission("fees"), listFeeStudents);
router.put("/structures/:id/students/:studentId", adminOnly, setStudentOverride);

router.post("/overrides/import", adminOnly, importOverrides);
router.post("/opening-balances/import", adminOnly, importOpeningBalances);
router.get("/billing/preview", checkPermission("fees"), previewBilling);
router.post("/billing/run", adminOnly, runBillingNow);

/* ---- students, payments, sponsors ---- */
router.get("/student/:studentId", canViewStatement, getStudentStatement);
router.get("/summary-by-class", checkPermission("fees"), getFeeSummaryByClass);
router.get("/arrears", checkPermission("fees"), getArrears);
router.get("/audit-logs", checkPermission("fees"), listFeeAuditLogs);
router.get("/roster", checkPermission("fees"), getRoster);

router.get("/payments", checkPermission("fees"), listPayments);
router.post("/payments", ...feesAdmin, recordPayment);
router.post("/bursaries", ...feesAdmin, recordBursary);
router.post("/payments/import", ...feesAdmin, importPayments);
router.post("/payments/:id/reverse", authorize("admin"), reversePayment);

router.get("/sponsors", checkPermission("fees"), listSponsors);
router.post("/sponsors", ...feesAdmin, createSponsor);
router.post("/sponsors/:id/payments", ...feesAdmin, recordSponsorPayment);
router.get("/sponsorship/:studentId", checkPermission("fees"), sponsorshipHistory);
router.put("/sponsorship/:studentId", ...feesAdmin, assignSponsorship);
router.delete("/sponsorship/:studentId", ...feesAdmin, removeSponsorship);
router.post("/sponsorship/:studentId/resume", ...feesAdmin, resumeSponsorship);

router.post("/reminders", ...feesAdmin, sendFeeReminders);

router.get("/adjustments", ...feesAdmin, listAdjustments);
router.post("/adjustments", ...feesAdmin, requestAdjustment);
router.patch("/adjustments/:id", ...feesAdmin, reviewAdjustment);
router.get("/ledger-chain", ...feesAdmin, getLedgerChain);

export default router;
