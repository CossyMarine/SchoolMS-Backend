// routes/authRoutes.js
import express from "express";
import { login, getMe, logout } from "../controllers/authController.js";
import {
  listStaff, createStaff, updateStaff, toggleStaffStatus, resetStaffPassword,
} from "../controllers/staffController.js";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";

const router = express.Router();

router.post("/login", login);
router.post("/logout", logout);
router.get("/me", protect, getMe);

const staffGate = [protect, authorize("admin", "moderator"), checkPermission("staffManagement")];
router.get("/staff", ...staffGate, listStaff);
router.post("/staff", ...staffGate, createStaff);
router.patch("/staff/:id", ...staffGate, updateStaff);
router.patch("/staff/:id/status", ...staffGate, toggleStaffStatus);
router.post("/staff/:id/reset-password", ...staffGate, resetStaffPassword);

export default router;
