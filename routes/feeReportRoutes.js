import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { getFeeReport } from "../controllers/feeReportController.js";

const router = express.Router();
router.get("/", protect, authorize("admin", "moderator"), checkPermission("fees"), getFeeReport);

export default router;
