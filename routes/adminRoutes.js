// routes/adminRoutes.js
import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import { getAdminOverview } from "../controllers/adminOverviewController.js";

const router = express.Router();
router.use(protect);

router.get("/overview", authorize("admin"), getAdminOverview);

export default router;
