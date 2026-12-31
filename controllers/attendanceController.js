import mongoose from "mongoose";
import Attendance from "../models/Attendance.js";
import Class from "../models/Class.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import { logAction } from "../models/AuditLog.js";
import {
  key, todayKey, toDate, addDays, isKey, isWeekend, between, streamFilter,
  termFor, termInfo, closure, isSchoolDay, loadCalendar, missingDays, missingFrom,
} from "../utils/calendar.js";

const STATUSES = ["present", "absent", "late", "excused"];
const fail = (res, message, code = 400, extra = {}) => res.status(code).json({ message, ...extra });

// late counts as attended; excused days don't count against anyone
function tally(records) {
  const t = { present: 0, absent: 0, late: 0, excused: 0 };
  for (const r of records) t[r.status] += 1;
  const attended = t.present + t.late;
  const counted = attended + t.absent;
  return { ...t, rate: counted ? Math.round((attended / counted) * 1000) / 10 : null };
}

// statuses must be oldest first
function absentStreak(statuses) {
  let current = 0;
  let longest = 0;
  for (const s of statuses) {
    if (s === "absent") longest = Math.max(longest, ++current);
    else if (s !== "excused") current = 0;
  }
  return { current, longest };
}

/** @route POST /api/attendance — admin, permitted moderator or class teacher */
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

  // past days must be filled oldest first; today's register always stays open
  if (req.user.role === "teacher" && date < todayKey()) {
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

/** @route GET /api/attendance?classId&stream&date */
export const getAttendanceForDay = async (req, res) => {
  const { classId, stream, date } = req.query;
  if (!mongoose.isValidObjectId(classId) || !isKey(date)) return fail(res, "Invalid class or date");
  const attendance = await Attendance.findOne({ class: classId, stream: streamFilter(stream), date: between(date) });
  res.json({ attendance });
};

/** @route GET /api/attendance/status?classId&stream — warning and missed days */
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

/** @route GET /api/attendance/overview — whole school */
export const getOverview = async (req, res) => {
  const cal = await loadCalendar();
  const today = todayKey();
  const start = cal.school.attendanceStartDate;
  const [classes, teachers, history, todayDocs] = await Promise.all([
    Class.find().sort({ order: 1, name: 1 }).lean(),
    Teacher.find({ "classTeacherOf.class": { $ne: null } }).populate("user", "fullName").lean(),
    start ? Attendance.find({ date: between(start, today) }).select("class stream date").lean() : [],
    Attendance.find({ date: between(today) }).select("class stream records.status").lean(),
  ]);
  const same = (d, classId, stream) => String(d.class) === String(classId) && (d.stream || "") === stream;

  const rows = classes.flatMap((c) =>
    (c.streams.length ? c.streams.map((s) => s.name) : [""]).map((stream) => {
      const recorded = new Set(history.filter((d) => same(d, c._id, stream)).map((d) => key(d.date)));
      const missing = missingFrom(cal, recorded, c._id, stream, addDays(today, -1));
      const teacher = teachers.find(
        (t) => String(t.classTeacherOf?.class) === String(c._id) && (t.classTeacherOf.stream || "") === stream
      )?.user?.fullName || null;
      const doc = todayDocs.find((d) => same(d, c._id, stream));
      const todayStatus = doc ? "marked"
        : isSchoolDay(cal.school, cal.entries, today, c._id, stream) ? "pending" : "not_required";
      const name = [c.name, stream].filter(Boolean).join(" ");
      const todayTally = doc ? tally(doc.records) : null;
      const rate = todayTally?.rate != null ? Math.round(todayTally.rate) : null;
      return {
        classId: c._id, name, stream, teacher, todayStatus, missing, rate,
        today: todayTally,
        closedReason: closure(cal.entries, today, c._id, stream)?.title || null,
        explanation: missing.length
          ? `${name} (${teacher || "no class teacher"}) skipped ${missing.length} day(s), oldest ${missing[0]}.`
          : null,
      };
    })
  );

  res.json({
    today,
    term: termInfo(cal.school, today),
    enforcingFrom: start || null,
    todayTotals: tally(todayDocs.flatMap((d) => d.records)),
    rows,
  });
};

/** @route GET /api/attendance/class?classId&stream&from&to — class or stream detail */
export const getClassAttendance = async (req, res) => {
  const { classId } = req.query;
  const stream = req.query.stream || "";
  if (!mongoose.isValidObjectId(classId)) return fail(res, "Invalid class");

  const [cls, cal] = await Promise.all([Class.findById(classId).lean(), loadCalendar()]);
  if (!cls) return fail(res, "Class not found", 404);
  if (stream && !cls.streams.some((s) => s.name === stream)) return fail(res, "Invalid stream");

  const today = todayKey();
  const from = req.query.from || termInfo(cal.school, today)?.opens || `${today.slice(0, 4)}-01-01`;
  let to = req.query.to || today;
  if (!isKey(from) || !isKey(to)) return fail(res, "Invalid date range");
  if (to > today) to = today;
  if (from < addDays(to, -400)) return fail(res, "Choose a range of 400 days or less");

  const [docs, students] = await Promise.all([
    Attendance.find({ class: classId, ...(stream && { stream }), date: between(from, to) }).sort({ date: 1 }).lean(),
    Student.find({ class: classId, status: "active", ...(stream && { stream }) })
      .select("firstName lastName admissionNumber stream photoUrl guardians.name guardians.relationship guardians.phone guardians.isPrimaryContact")
      .sort({ firstName: 1, lastName: 1 })
      .lean(),
  ]);

  const byDate = new Map();
  const byStudent = new Map();
  for (const d of docs) {
    const k = key(d.date);
    byDate.set(k, [...(byDate.get(k) || []), d]);
    for (const r of d.records) {
      const id = String(r.student);
      if (!byStudent.has(id)) byStudent.set(id, []);
      byStudent.get(id).push(r);
    }
  }

  const streams = stream ? [stream] : cls.streams.length ? cls.streams.map((s) => s.name) : [""];
  const enforceFrom = cal.school.attendanceStartDate;
  const days = [];
  for (let k = from; k <= to; k = addDays(k, 1)) {
    const found = byDate.get(k) || [];
    if (!found.length && (isWeekend(k) || !termFor(cal.school, k))) continue;
    const required = streams.filter((s) => isSchoolDay(cal.school, cal.entries, k, classId, s));
    const unmarked = required.filter((s) => !found.some((d) => (d.stream || "") === s));
    const state = !required.length && !found.length ? "closed"
      : !unmarked.length ? "marked"
      : k === today ? "pending"
      : enforceFrom && k >= enforceFrom ? "missing"
      : found.length ? "marked" : "not_enforced";
    days.push({
      date: k,
      state,
      reason: closure(cal.entries, k, classId, streams[0])?.title || null,
      missingStreams: state === "missing" ? unmarked.filter(Boolean) : [],
      lateEntry: found.some((d) => d.lateEntry),
      ...tally(found.flatMap((d) => d.records)),
    });
  }

  res.json({
    from,
    to,
    days,
    totals: tally(docs.flatMap((d) => d.records)),
    students: students.map((s) => {
      const records = byStudent.get(String(s._id)) || [];
      return { ...s, ...tally(records), absentStreak: absentStreak(records.map((r) => r.status)) };
    }),
  });
};

/** @route GET /api/attendance/class/:classId?stream&from&to */
export const getClassDetail = async (req, res) => {
  const { classId } = req.params;
  const stream = req.query.stream || "";
  if (!mongoose.isValidObjectId(classId)) return fail(res, "Invalid class");

  const cal = await loadCalendar();
  const today = todayKey();
  const term = termInfo(cal.school, today);
  const from = req.query.from || term?.opens || `${today.slice(0, 4)}-01-01`;
  const to = req.query.to || today;
  if (!isKey(from) || !isKey(to) || from > to || addDays(from, 400) < to) return fail(res, "Invalid dates");

  const [docs, students] = await Promise.all([
    Attendance.find({ class: classId, stream: streamFilter(stream), date: between(from, to) }).sort({ date: 1 }).lean(),
    Student.find({ class: classId, status: "active", ...(stream && { stream }) })
      .select("firstName lastName admissionNumber guardians.name guardians.phone guardians.relationship")
      .sort({ lastName: 1, firstName: 1 }).lean(),
  ]);

  const byDay = new Map(docs.map((d) => [key(d.date), d]));
  const attended = (s) => s === "present" || s === "late";
  const percent = (list) => {
    const counted = list.filter((s) => s !== "excused");
    return counted.length ? Math.round((counted.filter(attended).length / counted.length) * 100) : null;
  };

  const days = [];
  for (let k = from; k <= to; k = addDays(k, 1)) {
    if ([0, 6].includes(toDate(k).getUTCDay())) continue;
    const doc = byDay.get(k);
    const closed = closure(cal.entries, k, classId, stream);
    const start = cal.school.attendanceStartDate;
    let state = "none";
    if (doc) state = "marked";
    else if (closed) state = "closed";
    else if (termFor(cal.school, k) && start && k >= start && k < today) state = "missing";
    days.push({ date: k, state, reason: closed?.title || null, rate: doc ? percent(doc.records.map((r) => r.status)) : null });
  }

  const rows = students.map((s) => {
    const history = docs.flatMap((d) => {
      const r = d.records.find((x) => String(x.student) === String(s._id));
      return r ? [{ date: key(d.date), status: r.status }] : [];
    });
    const statuses = history.map((h) => h.status);
    let streak = 0;
    for (let i = statuses.length - 1; i >= 0 && statuses[i] === "absent"; i--) streak++;
    return {
      ...s,
      present: statuses.filter(attended).length,
      absent: statuses.filter((x) => x === "absent").length,
      late: statuses.filter((x) => x === "late").length,
      rate: percent(statuses),
      streak,
      recent: history.slice(-30),
    };
  });

  res.json({ from, to, days, students: rows });
};

/** @route GET /api/attendance/rankings?classId&stream&from&to&min */
export const getRankings = async (req, res) => {
  const { classId, stream } = req.query;
  const { school } = await loadCalendar();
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

  const mostAbsent = rows
    .filter((r) => r.absent > 0)
    .sort((a, b) => a.percentage - b.percentage || b.absent - a.absent);
  res.json({ from, to, mostPresent: rows.slice(0, 10), mostAbsent: mostAbsent.slice(0, 10) });
};

/** @route GET /api/attendance/student/:studentId/summary */
export const getStudentAttendanceSummary = async (req, res) => {
  const id = req.params.studentId;
  const docs = await Attendance.find({ "records.student": id }).sort({ date: 1 }).lean();
  const days = docs.map((d) => ({ date: key(d.date), status: d.records.find((r) => String(r.student) === id).status }));
  const t = tally(days);
  const presentDays = t.present + t.late;
  res.json({
    totalDays: presentDays + t.absent,
    presentDays,
    absentDays: t.absent,
    lateDays: t.late,
    excusedDays: t.excused,
    percentage: Math.round(t.rate || 0),
    absentStreak: absentStreak(days.map((d) => d.status)),
    days,
  });
};
