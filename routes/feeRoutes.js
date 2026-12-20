// routes/feeRoutes.js
import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { generateInvoicesForClass, getStudentStatement, recordPayment, reversePayment ,getFeeSummaryByClass} from "../controllers/feeController.js";
import { generateInvoicesForClass, getStudentStatement, recordPayment, reversePayment, getFeeSummaryByClass, getArrears } from "../controllers/feeController.js";

const router = express.Router();
router.use(protect);

router.post("/generate-invoices", authorize("admin", "moderator"), checkPermission("fees"), generateInvoicesForClass);
router.get("/student/:studentId", checkPermission("fees"), getStudentStatement);
router.post("/payments", authorize("admin", "moderator"), checkPermission("fees"), recordPayment);
router.post("/payments/:id/reverse", authorize("admin"), reversePayment); // admin-only, deliberately not moderator-delegable
router.get("/summary-by-class", checkPermission("fees"), getFeeSummaryByClass);
router.get("/arrears", checkPermission("fees"), getArrears);

export default router;
