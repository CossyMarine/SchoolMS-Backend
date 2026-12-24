import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { getTrends, getStudentProgress } from "../controllers/analyticsController.js";

const router = express.Router();
router.use(protect);

router.get("/trends", authorize("admin", "moderator"), checkPermission("results"), getTrends);
router.get("/students/:id", getStudentProgress); // access checked in the controller

export default router;
