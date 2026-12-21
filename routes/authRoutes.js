// routes/authRoutes.js
import express from "express";
import rateLimit from "express-rate-limit";
import { login, getMe, logout } from "../controllers/authController.js";
import {
  forgotPassword, resendResetCode, verifyResetCode, resetPassword,
} from "../controllers/passwordController.js";
import {
  listStaff, createStaff, updateStaff, toggleStaffStatus, resetStaffPassword,
} from "../controllers/staffController.js";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";

const router = express.Router();

const limiter = (limit, extra = {}) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many attempts, try again in a few minutes" },
    ...extra,
  });

router.post("/login", limiter(30, { skipSuccessfulRequests: true }), login);
router.post("/logout", logout);
router.get("/me", protect, getMe);

const resetLimiter = limiter(20);
router.post("/forgot-password", resetLimiter, forgotPassword);
router.post("/resend-reset-code", resetLimiter, resendResetCode);
router.post("/verify-reset-code", resetLimiter, verifyResetCode);
router.post("/reset-password", resetLimiter, resetPassword);

const staffGate = [protect, authorize("admin", "moderator"), checkPermission("staffManagement")];
router.get("/staff", ...staffGate, listStaff);
router.post("/staff", ...staffGate, createStaff);
router.patch("/staff/:id", ...staffGate, updateStaff);
router.patch("/staff/:id/status", ...staffGate, toggleStaffStatus);
router.post("/staff/:id/reset-password", ...staffGate, resetStaffPassword);

export default router;
