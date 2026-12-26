// routes/dormRoutes.js
import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import {
  createDorm, listDorms, updateDorm, deleteDorm,
  addBeds, listResidents, moveStudents, rebalance,
} from "../controllers/dormController.js";

const router = express.Router();
router.use(protect);

const view = checkPermission("admissions");
const manage = [authorize("admin"), view];

router.get("/", view, listDorms);
router.post("/", manage, createDorm);
router.post("/move", manage, moveStudents);
router.post("/rebalance", manage, rebalance);
router.get("/:id/students", view, listResidents);
router.post("/:id/beds", manage, addBeds);
router.patch("/:id", manage, updateDorm);
router.delete("/:id", manage, deleteDorm);

export default router;
