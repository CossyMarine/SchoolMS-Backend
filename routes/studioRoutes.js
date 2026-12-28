import express from "express";
import { protect } from "../Middlewares/auth.js";
import * as c from "../controllers/studioController.js";

const router = express.Router();
const area = express.Router({ mergeParams: true });

area.get("/", c.overview);
area.get("/people", c.people);
area.get("/history", c.history);
area.patch("/profile", c.saveProfile);
area.post("/templates", c.saveTemplate);
area.delete("/templates/:id", c.deleteTemplate);
area.post("/documents", c.createDocument);
area.get("/documents/:id", c.getDocument);
area.patch("/documents/:id", c.updateDocument);
area.post("/documents/:id/status", c.setStatus);
area.post("/documents/:id/restore", c.restoreVersion);
area.post("/documents/:id/log", c.logOutput);

router.use("/:area", protect, (req, res, next) => { req.body ||= {}; next(); }, c.useArea, area);

export default router;
