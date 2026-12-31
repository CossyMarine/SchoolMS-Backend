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
import { uploadLogo } from "../controllers/logoController.js";
import { uploadSchoolLogo } from "../Config/cloudinary.js";

const router = express.Router();
router.use(protect, authorize("admin"));

const logoFile = (req, res, next) =>
  uploadSchoolLogo.single("logo")(req, res, (err) =>
    err
      ? res.status(400).json({ message: err.code === "LIMIT_FILE_SIZE" ? "Max file size is 5MB" : "Logo upload failed" })
      : next()
  );

router.post("/logo", logoFile, uploadLogo);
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
