import mongoose from "mongoose";
import Attendance from "../models/Attendance.js";
import Class from "../models/Class.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import { logAction } from "../models/AuditLog.js";
import {
  key, todayKey, toDate, addDays, isKey, between, streamFilter,
  termInfo, closure, isSchoolDay, loadCalendar, missingDays, missingFrom,
} from "../utils/calendar.js";

const STATUSES = ["present", "absent", "late", "excused"];
const fail = (res, message, code = 400, extra = {}) => res.status(code).json({ message, ...extra });

export const recordAttendance = async (req, res) => {
  const { classId, date, records } = req.body;
  const stream = req.body.stream || "";
  if (!mongoose.isValidObjectId(classId) || !isKey(date)) return fail(res, "Invalid class or date");
  if (date > todayKey()) return fail(res, "You can't record a future date");
  if (!Array.isArray(records) || !records.length) return fail(res, "No students submitted");

  const cls = await Class.findById(classId).lean();
  if (!cls) return fail(res, "Class not found", 404);
  if (cls.streams.length ? !cls.streams.some((s) => s.name === stream) : stream)
    return fail(res, "Choose a valid stream");

  const cal = await loadCalendar();
  if (!isSchoolDay(cal.school, cal.entries, date, classId, stream))
    return fail(res, "No register is needed on this date (weekend, closed or outside term)");

  if (req.user.role === "teacher") {
    const missing = await missingDays(cal, classId, stream, addDays(date, -1));
    if (missing.length)
      return fail(res, `Fill ${missing[0]} first. ${missing.length} earlier day(s) are missing.`, 409,
        { code: "PREVIOUS_DAYS_MISSING", nextDate: missing[0], missing });
  }

  let doc = await Attendance.findOne({ class: classId, stream: streamFilter(stream), date: between(date) });
  if (doc && req.user.role === "teacher" && date < addDays(todayKey(), -7) && key(doc.createdAt) !== todayKey())
    return fail(res, "This register is locked. Ask an admin to correct it.", 403);

  const students = await Student.find({ class: classId, status: "active", ...(stream && { stream }) })
    .select("admissionDate").lean();
  const previous = new Map((doc?.records || []).map((r) => [String(r.student), r.status]));
  const allowed = new Set([...students.map((s) => String(s._id)), ...previous.keys()]);
  const sent = new Set(records.map((r) => String(r.studentId)));

  if (sent.size !== records.length || records.some((r) => !allowed.has(String(r.studentId)) || !STATUSES.includes(r.status)))
    return fail(res, "The register has a duplicate, invalid or outside student");
  if (students.some((s) => (!s.admissionDate || key(s.admissionDate) <= date) && !sent.has(String(s._id))))
    return fail(res, "Mark every student before saving");

  const changes = doc
    ? records.filter((r) => previous.get(String(r.studentId)) !== r.status)
        .map((r) => ({ student: r.studentId, from: previous.get(String(r.studentId)), to: r.status }))
    : [];

  doc ||= new Attendance({ class: classId, date: toDate(date), lateEntry: date < todayKey() });
  doc.stream = stream;
  doc.recordedBy = req.user._id;
  doc.records = records.map((r) => ({ student: r.studentId, status: r.status }));
  if (changes.length) doc.history.push({ by: req.user._id, at: new Date(), changes });

  try {
    await doc.save();
  } catch (err) {
    if (err.code === 11000) return fail(res, "Someone just saved this register. Reload and try again.", 409);
    throw err;
  }
  await logAction({ actor: req.user, action: "ATTENDANCE_RECORDED", targetType: "Attendance", targetId: doc._id, details: { classId, stream, date, changed: changes.length }, req });
  res.json({ attendance: doc });
};

export const getAttendanceForDay = async (req, res) => {
  const { classId, stream, date } = req.query;
  if (!isKey(date)) return fail(res, "Invalid date");
  const attendance = await Attendance.findOne({ class: classId, stream: streamFilter(stream), date: between(date) });
  res.json({ attendance });
};

export const getRegisterStatus = async (req, res) => {
  const { classId } = req.query;
  const stream = req.query.stream || "";
  if (!mongoose.isValidObjectId(classId)) return fail(res, "Invalid class");
  const cal = await loadCalendar();
  const today = todayKey();
  const missing = await missingDays(cal, classId, stream, addDays(today, -1));
  res.json({
    today,
    term: termInfo(cal.school, today),
    closedReason: closure(cal.entries, today, classId, stream)?.title || null,
    missing,
    nextDate: missing[0] || null,
    warning: missing.length ? `${missing.length} register(s) missing. Start with ${missing[0]}.` : null,
  });
};

export const getOverview = async (req, res) => {
  const cal = await loadCalendar();
  const today = todayKey();
  const [classes, teachers, docs] = await Promise.all([
    Class.find().sort({ order: 1, name: 1 }).lean(),
    Teacher.find({ "classTeacherOf.class": { $ne: null } }).populate("user", "fullName").lean(),
    Attendance.find().select("class stream date").lean(),
  ]);

  const rows = classes.flatMap((c) =>
    (c.streams.length ? c.streams.map((s) => s.name) : [""]).map((stream) => {
      const recorded = new Set(
        docs.filter((d) => String(d.class) === String(c._id) && (d.stream || "") === stream).map((d) => key(d.date))
      );
      const missing = missingFrom(cal, recorded, c._id, stream, addDays(today, -1));
      const teacher = teachers.find(
        (t) => String(t.classTeacherOf?.class) === String(c._id) && (t.classTeacherOf.stream || "") === stream
      )?.user?.fullName || null;
      const todayStatus = recorded.has(today) ? "marked"
        : isSchoolDay(cal.school, cal.entries, today, c._id, stream) ? "pending" : "not_required";
      const name = [c.name, stream].filter(Boolean).join(" ");
      return {
        classId: c._id, name, stream, teacher, todayStatus, missing,
        explanation: missing.length
          ? `${name} (${teacher || "no class teacher"}) skipped ${missing.length} day(s), oldest ${missing[0]}.`
          : null,
      };
    })
  );
  res.json({ term: termInfo(cal.school, today), enforcingFrom: cal.school.attendanceStartDate || null, rows });
};

export const getRankings = async (req, res) => {
  const { classId, stream } = req.query;
  const school = (await loadCalendar()).school;
  const from = req.query.from || termInfo(school, todayKey())?.opens || `${todayKey().slice(0, 4)}-01-01`;
  const to = req.query.to || todayKey();
  if (!isKey(from) || !isKey(to) || (classId && !mongoose.isValidObjectId(classId))) return fail(res, "Invalid filter");
  const min = Math.max(1, Number(req.query.min) || 5);
  const is = (...s) => ({ $sum: { $cond: [{ $in: ["$records.status", s] }, 1, 0] } });

  const rows = await Attendance.aggregate([
    { $match: { date: between(from, to), ...(classId && { class: new mongoose.Types.ObjectId(classId) }), ...(stream && { stream: String(stream) }) } },
    { $unwind: "$records" },
    { $group: { _id: "$records.student", present: is("present", "late"), absent: is("absent"), late: is("late") } },
    { $match: { $expr: { $gte: [{ $add: ["$present", "$absent"] }, min] } } },
    { $addFields: { percentage: { $round: [{ $multiply: [{ $divide: ["$present", { $add: ["$present", "$absent"] }] }, 100] }, 1] } } },
    { $lookup: { from: Student.collection.name, localField: "_id", foreignField: "_id", as: "s" } },
    { $unwind: "$s" },
    { $project: { present: 1, absent: 1, late: 1, percentage: 1, firstName: "$s.firstName", lastName: "$s.lastName", admissionNumber: "$s.admissionNumber" } },
    { $sort: { percentage: -1, present: -1 } },
  ]);
  res.json({ from, to, mostPresent: rows.slice(0, 10), mostAbsent: [...rows].sort((a, b) => b.absent - a.absent).slice(0, 10) });
};

export const getStudentAttendanceSummary = async (req, res) => {
  const id = req.params.studentId;
  const docs = await Attendance.find({ "records.student": id }).sort({ date: 1 }).lean();
  const days = docs.map((d) => ({ date: key(d.date), status: d.records.find((r) => String(r.student) === id).status }));
  const presentDays = days.filter((d) => ["present", "late"].includes(d.status)).length;
  const absentDays = days.filter((d) => d.status === "absent").length;
  const totalDays = presentDays + absentDays; // excused days don't count against a student
  res.json({ totalDays, presentDays, absentDays, percentage: totalDays ? Math.round((presentDays / totalDays) * 100) : 0, days });
};
