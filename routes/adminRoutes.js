// routes/adminRoutes.js
import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import { getAdminOverview } from "../controllers/adminOverviewController.js";
import { getOverviewPeriod } from "../controllers/overviewPeriodController.js";

const router = express.Router();
router.use(protect);

router.get("/overview", authorize("admin"), getAdminOverview);
router.get("/overview/period", authorize("admin"), getOverviewPeriod);

export default router;
