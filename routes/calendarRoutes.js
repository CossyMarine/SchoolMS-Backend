import express from "express";
import mongoose from "mongoose";
import { protect, authorize } from "../Middlewares/auth.js";
import CalendarEntry from "../models/CalendarEntry.js";
import Class from "../models/Class.js";
import School from "../models/School.js";
import { logAction } from "../models/AuditLog.js";
import { isKey, todayKey, termInfo } from "../utils/calendar.js";

const router = express.Router();
router.use(protect);

const TYPES = ["half_term", "holiday", "closure", "event", "waiver"];

// validates the body and returns either { data } or { error }
async function parseEntry(body) {
  const { type, start, end = start, classId, attendanceRequired } = body;
  const title = String(body.title || "").trim();
  const stream = body.stream || "";

  if (!title || title.length > 120) return { error: "Enter a title of up to 120 characters" };
  if (!TYPES.includes(type)) return { error: "Choose a valid type" };
  if (!isKey(start) || !isKey(end) || end < start) return { error: "Check the dates" };
  if (stream && !classId) return { error: "Choose the class for this stream" };

  if (classId) {
    if (!mongoose.isValidObjectId(classId)) return { error: "Invalid class" };
    const cls = await Class.findById(classId).lean();
    if (!cls) return { error: "Class not found" };
    if (stream && !cls.streams.some((s) => s.name === stream)) return { error: "Invalid stream" };
  }

  return {
    data: { title, type, start, end, class: classId || null, stream, attendanceRequired: !!attendanceRequired },
  };
}

const log = (req, action, entry) =>
  logAction({
    actor: req.user, action, targetType: "CalendarEntry", targetId: entry._id,
    details: { title: entry.title, start: entry.start, end: entry.end }, req,
  });

router.get("/today", async (req, res) => {
  const school = await School.getConfig();
  const today = todayKey();
  res.json({ today, term: termInfo(school, today), enforcingFrom: school.attendanceStartDate || null });
});

router.get("/entries", async (req, res) => {
  res.json({ entries: await CalendarEntry.find().sort({ start: 1 }).lean() });
});

router.post("/entries", authorize("admin"), async (req, res) => {
  const { data, error } = await parseEntry(req.body);
  if (error) return res.status(400).json({ message: error });
  const entry = await CalendarEntry.create({ ...data, createdBy: req.user._id });
  await log(req, "CALENDAR_ENTRY_ADDED", entry);
  res.status(201).json({ entry });
});

router.put("/entries/:id", authorize("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid entry" });
  const { data, error } = await parseEntry(req.body);
  if (error) return res.status(400).json({ message: error });
  const entry = await CalendarEntry.findByIdAndUpdate(req.params.id, data, { new: true, runValidators: true });
  if (!entry) return res.status(404).json({ message: "Entry not found" });
  await log(req, "CALENDAR_ENTRY_UPDATED", entry);
  res.json({ entry });
});

router.delete("/entries/:id", authorize("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid entry" });
  const entry = await CalendarEntry.findByIdAndDelete(req.params.id);
  if (!entry) return res.status(404).json({ message: "Entry not found" });
  await log(req, "CALENDAR_ENTRY_DELETED", entry);
  res.json({ message: "Deleted" });
});

// send date: null to stop enforcing registers
router.put("/start-date", authorize("admin"), async (req, res) => {
  const date = req.body.date || null;
  if (date && !isKey(date)) return res.status(400).json({ message: "Invalid date" });
  const school = await School.getConfig();
  school.attendanceStartDate = date;
  await school.save();
  await logAction({ actor: req.user, action: "ATTENDANCE_START_SET", targetType: "School", targetId: school._id, details: { date }, req });
  res.json({ date });
});

export default router;
