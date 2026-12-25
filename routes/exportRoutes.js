import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import { exportXlsx } from "../controllers/exportController.js";

const router = express.Router();
router.post("/xlsx", protect, authorize("admin", "moderator", "teacher"), exportXlsx);

export default router;
