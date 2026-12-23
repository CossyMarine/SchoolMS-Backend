import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import {
  getClassTimetable, getOptions, getMyTimetable, getStudentTimetable, saveSlot,
} from "../controllers/timetableController.js";
import { getPeriods, savePeriods } from "../controllers/periodController.js";

const router = express.Router();
router.use(protect);

router.get("/", authorize("admin", "moderator", "teacher"), getClassTimetable);
router.get("/periods", getPeriods);
router.put("/periods", authorize("admin"), savePeriods);
router.get("/options", authorize("admin"), getOptions);
router.get("/mine", authorize("teacher"), getMyTimetable);
router.get("/student/:studentId", getStudentTimetable);
router.put("/", authorize("admin"), saveSlot);

export default router;
