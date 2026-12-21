// routes/feeRoutes.js
import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import Student from "../models/Student.js";
import {
  generateInvoicesForClass, getStudentStatement, recordPayment, reversePayment,
  getFeeSummaryByClass, getArrears,
} from "../controllers/feeController.js";
import {
  getRoster, listPayments, listSponsors, createSponsor, assignSponsorship,
  removeSponsorship, recordSponsorPayment, importPayments, sendFeeReminders,
} from "../controllers/feeAdminController.js";
import {
  listAdjustments, requestAdjustment, reviewAdjustment, getLedgerChain,
} from "../controllers/adjustmentController.js";

const router = express.Router();
router.use(protect);

const feesAdmin = [authorize("admin", "moderator"), checkPermission("fees")];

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

router.post("/generate-invoices", ...feesAdmin, generateInvoicesForClass);
router.get("/student/:studentId", canViewStatement, getStudentStatement);
router.get("/summary-by-class", checkPermission("fees"), getFeeSummaryByClass);
router.get("/arrears", checkPermission("fees"), getArrears);
router.get("/roster", checkPermission("fees"), getRoster);

router.get("/payments", checkPermission("fees"), listPayments);
router.post("/payments", ...feesAdmin, recordPayment);
router.post("/payments/import", ...feesAdmin, importPayments);
router.post("/payments/:id/reverse", authorize("admin"), reversePayment);

router.get("/sponsors", checkPermission("fees"), listSponsors);
router.post("/sponsors", ...feesAdmin, createSponsor);
router.post("/sponsors/:id/payments", ...feesAdmin, recordSponsorPayment);
router.put("/sponsorship/:studentId", ...feesAdmin, assignSponsorship);
router.delete("/sponsorship/:studentId", ...feesAdmin, removeSponsorship);

router.post("/reminders", ...feesAdmin, sendFeeReminders);

router.get("/adjustments", ...feesAdmin, listAdjustments);
router.post("/adjustments", ...feesAdmin, requestAdjustment);
router.patch("/adjustments/:id", ...feesAdmin, reviewAdjustment);
router.get("/ledger-chain", ...feesAdmin, getLedgerChain);

export default router;
