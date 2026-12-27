// routes/gateRoutes.js
import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import * as c from "../controllers/gateController.js";

const router = express.Router();
router.use(protect, (req, res, next) => { req.body ||= {}; next(); });

const staff = (req, res, next) => c.isGateStaff(req.user)
  ? next() : res.status(403).json({ message: "You don't have access to this module" });
const admin = authorize("admin");

// admin only
router.get("/staff", admin, c.listStaff);
router.patch("/access/:userId", admin, c.setGateAccess);
router.get("/audit", admin, c.getAudit);
router.patch("/settings", admin, c.updateSettings);
router.patch("/students/:id", admin, c.updateStudent);

router.use(staff);
router.post("/switch", c.logSwitch);
router.get("/state", c.getState);
router.get("/records", c.getRecords);
router.post("/export-log", c.logExport);
router.post("/notes", c.addNote);

router.post("/logs", c.record);
router.patch("/logs/:id/flag", c.flagLog);
router.post("/logs/:id/undo", c.undoLog);

router.get("/students/:id", c.getStudentHistory);

router.get("/visitors/lookup", c.lookupVisitor);
router.post("/visitors", c.signIn);
router.post("/visitors/:id/out", c.signOut);
router.post("/visitors/:id/undo", c.undoVisitor);

export default router;
