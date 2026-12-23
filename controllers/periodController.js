import LessonTimes, { DEFAULT_TIMES } from "../models/LessonTimes.js";
import TimetableSlot from "../models/TimetableSlot.js";
import { logAction } from "../models/AuditLog.js";

export const getPeriods = async (req, res) => {
  const doc = await LessonTimes.findOne().lean();
  res.json({ periods: doc?.times?.length ? doc.times : DEFAULT_TIMES });
};

export const savePeriods = async (req, res) => {
  const times = req.body.periods;
  const valid =
    Array.isArray(times) && times.length >= 1 && times.length <= 12 &&
    times.every((t, i) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t) && (!i || t > times[i - 1]));
  if (!valid) return res.status(400).json({ message: "Enter 1 to 12 lesson times, earliest first" });

  const used = await TimetableSlot.findOne({ period: { $gt: times.length } }).lean();
  if (used) return res.status(400).json({ message: `Remove the lessons in period ${used.period} first` });

  const doc = await LessonTimes.findOneAndUpdate({}, { times }, { upsert: true, new: true });
  await logAction({ actor: req.user, action: "TIMETABLE_UPDATED", targetType: "LessonTimes", targetId: doc._id, details: { times }, req });
  res.json({ periods: doc.times });
};
