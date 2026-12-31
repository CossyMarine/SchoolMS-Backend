import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import CalendarEntry from "../models/CalendarEntry.js";
import School from "../models/School.js";
import { logAction } from "../models/AuditLog.js";
import { isKey, todayKey, termInfo } from "../utils/calendar.js";

const router = express.Router();
router.use(protect);

router.get("/today", async (req, res) => {
  const school = await School.getConfig();
  res.json({ today: todayKey(), term: termInfo(school, todayKey()) });
});

router.get("/entries", async (req, res) => {
  res.json({ entries: await CalendarEntry.find().sort({ start: 1 }).lean() });
});

router.post("/entries", authorize("admin"), async (req, res) => {
  const { title, type, start, end = start, classId, stream, attendanceRequired } = req.body;
  if (!isKey(start) || !isKey(end) || end < start) return res.status(400).json({ message: "Check the dates" });
  try {
    const entry = await CalendarEntry.create({ title, type, start, end, class: classId || null, stream, attendanceRequired, createdBy: req.user._id });
    await logAction({ actor: req.user, action: "CALENDAR_ENTRY_ADDED", targetType: "CalendarEntry", targetId: entry._id, details: { title, start, end }, req });
    res.status(201).json({ entry });
  } catch (err) {
    res.status(400).json({ message: "Check the entry details" });
  }
});

router.delete("/entries/:id", authorize("admin"), async (req, res) => {
  const entry = await CalendarEntry.findByIdAndDelete(req.params.id);
  if (!entry) return res.status(404).json({ message: "Entry not found" });
  await logAction({ actor: req.user, action: "CALENDAR_ENTRY_DELETED", targetType: "CalendarEntry", targetId: entry._id, details: { title: entry.title }, req });
  res.json({ message: "Deleted" });
});

router.put("/start-date", authorize("admin"), async (req, res) => {
  const { date } = req.body;
  if (!isKey(date)) return res.status(400).json({ message: "Invalid date" });
  const school = await School.getConfig();
  school.attendanceStartDate = date;
  await school.save();
  await logAction({ actor: req.user, action: "ATTENDANCE_START_SET", targetType: "School", targetId: school._id, details: { date }, req });
  res.json({ date });
});

export default router;
