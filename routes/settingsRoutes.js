// routes/settingsRoutes.js
import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import {
  updateProfile, updateSystem,
  addYear, updateYear, setCurrentYear, deleteYear,
  addFeeType, updateFeeType, deleteFeeType,
  listAuditLogs, changePassword,
} from "../controllers/settingsController.js";
import { addAnnouncement, deleteAnnouncement } from "../controllers/announcementController.js";

const router = express.Router();
router.use(protect, authorize("admin"));

router.patch("/profile", updateProfile);
router.patch("/system", updateSystem);

router.post("/years", addYear);
router.patch("/years/:yearId", updateYear);
router.patch("/years/:yearId/current", setCurrentYear);
router.delete("/years/:yearId", deleteYear);

router.post("/fee-types", addFeeType);
router.patch("/fee-types/:id", updateFeeType);
router.delete("/fee-types/:id", deleteFeeType);

router.post("/announcements", addAnnouncement);
router.delete("/announcements/:id", deleteAnnouncement);

router.get("/audit-logs", listAuditLogs);
router.patch("/account/password", changePassword);

export default router;
