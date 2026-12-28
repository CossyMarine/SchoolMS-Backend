import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import * as c from "../controllers/secretaryController.js";
import { isDesk } from "../utils/deskKit.js";

const router = express.Router();
router.use(protect, (req, res, next) => { req.body ||= {}; next(); });
const desk = (req, res, next) =>
  isDesk(req.user) ? next() : res.status(403).json({ message: "You don't have access to this module" });
const admin = authorize("admin");

router.get("/staff", admin, c.listStaff);
router.patch("/access/:userId", admin, c.setAccess);

router.use(desk);
router.post("/switch", c.logSwitch);
router.get("/dashboard", c.dashboard);
router.get("/audit", c.getAudit);
router.get("/stream", c.stream);
router.get("/gate-visitors", c.gateVisitors);
router.patch("/gate-visitors/:id", c.useGateVisitor);
router.get("/records/:kind", c.listRecords);
router.post("/records/:kind", c.createRecord);
router.patch("/records/:kind/:id", c.updateRecord);
router.patch("/records/:kind/:id/void", c.voidRecord);

export default router;
