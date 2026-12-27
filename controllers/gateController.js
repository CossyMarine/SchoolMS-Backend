// controllers/gateController.js
import mongoose from "mongoose";
import User from "../models/User.js";
import School from "../models/School.js";
import Student from "../models/Student.js";
import "../models/Class.js";
import AuditLog, { logAction } from "../models/AuditLog.js";
import {
  MODES, GateSettings, GateStudent, GateLog, GateVisitor, GateNote,
} from "../models/GateRecords.js";

/* ---------- ACCESS ---------- */
const SWITCHERS = ["teacher", "moderator"];
export const isGateStaff = (u) =>
  u.role === "admin" || u.role === "gate" ||
  (SWITCHERS.includes(u.role) && u.extraRoles?.includes("gate"));

/* ---------- HELPERS ---------- */
const TZ = "Africa/Nairobi";
const dayOf = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const timeOf = (d = new Date()) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
const range = (day) => {
  const from = new Date(`${day}T00:00:00+03:00`);
  return { $gte: from, $lt: new Date(from.getTime() + 86400000) };
};
const dayParam = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v)) ? v : dayOf());

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "That tag or phone is already inside" });
    const bad = ["ValidationError", "CastError"].includes(err.name);
    const status = err.status || (bad ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: err.status ? err.message : bad ? "Check the details" : "Gate request failed" });
  }
};
const checkId = (id) => (mongoose.isValidObjectId(id) ? id : fail("Invalid id"));
const clean = (v, max = 120) => String(v ?? "").trim().slice(0, max);
const isAdmin = (u) => u.role === "admin";
const canUndo = (user, at, by) =>
  isAdmin(user) || (String(by) === String(user._id) && Date.now() - at.getTime() < 600000);
const getSettings = () =>
  GateSettings.findOneAndUpdate({ key: "gate" }, { $setOnInsert: { key: "gate" } }, { upsert: true, new: true });

const audit = async (req, cat, action, who = "", changes = [], why = "") => {
  const { mode } = await getSettings();
  await logAction({
    actor: req.user, req, action: `GATE_${cat.toUpperCase()}`, targetType: "Gate",
    details: { cat, action, who, changes, why, mode, role: isAdmin(req.user) ? "Admin" : "Watchman" },
  });
};
const added = (pairs) => pairs.filter(([, v]) => v).map(([k, v]) => [k, null, String(v)]);
const removed = (pairs) => pairs.filter(([, v]) => v).map(([k, v]) => [k, String(v), null]);
const changed = (pairs) =>
  pairs.filter(([, a, b]) => a !== b).map(([k, a, b]) => [k, String(a || "none"), String(b || "none")]);

/* ---------- SHAPES ---------- */
const logOut = (l, user) => ({
  id: l._id, studentId: l.student, adm: l.adm, n: l.name, dir: l.dir, t: l.at, by: l.byName,
  mode: l.mode, late: l.late, reason: l.reason, approver: l.approver, back: l.back,
  collector: l.collector, carried: l.carried,
  ...(isAdmin(user) ? { flag: l.flag, found: l.found, action: l.action, witness: l.witness } : {}),
  noted: !!l.flag,
});
const visitorOut = (v) => ({
  id: v._id, n: v.name, phone: v.phone, nid: v.idNumber, studentId: v.student, adm: v.adm,
  studentName: v.studentName, host: v.host, car: v.vehicle, tag: v.tag,
  in: v.inAt, out: v.outAt, by: v.byName,
});
const fullName = (s) => `${s.firstName} ${s.lastName}`;
const findStudent = async (id) => {
  const s = await Student.findOne({ _id: checkId(id), status: "active" })
    .select("admissionNumber firstName lastName").lean();
  return s || fail("Student not found", 404);
};
const lastLogs = async (ids) => {
  const rows = await GateLog.aggregate([
    { $match: { student: { $in: ids }, undoneAt: null } },
    { $sort: { student: 1, at: -1 } },
    { $group: { _id: "$student", log: { $first: "$$ROOT" } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.log]));
};

/* ---------- STATE (everything the gate screen needs) ---------- */
export const getState = handle(async (req, res) => {
  const today = range(dayOf());
  const [settings, school, students, extras, arrived, visitors, notes] = await Promise.all([
    getSettings(),
    School.findOne().select("name").lean(),
    Student.find({ status: "active" }).select("admissionNumber firstName lastName class stream")
      .populate("class", "name").sort({ admissionNumber: 1 }).lean(),
    GateStudent.find().lean(),
    GateLog.distinct("student", { dir: "in", at: today, undoneAt: null }),
    GateVisitor.find({ undoneAt: null, $or: [{ inside: true }, { outAt: today }] }).sort({ inAt: 1 }).lean(),
    GateNote.find().sort({ createdAt: -1 }).limit(5).lean(),
  ]);
  const extra = new Map(extras.map((e) => [String(e.student), e]));
  const visible = students.filter((s) => !extra.get(String(s._id))?.hidden);
  const last = await lastLogs(visible.map((s) => s._id));
  const here = new Set(arrived.map(String));

  res.json({
    school: school?.name || "School",
    guard: req.user.fullName,
    isAdmin: isAdmin(req.user),
    mode: settings.mode,
    late: settings.late,
    students: visible.map((s) => {
      const id = String(s._id);
      return {
        id, adm: s.admissionNumber, n: fullName(s),
        c: [s.class?.name, s.stream].filter(Boolean).join(" "),
        pick: extra.get(id)?.pick || "",
        arrived: here.has(id),
        last: last.has(id) ? logOut(last.get(id), req.user) : null,
      };
    }),
    visitors: visitors.map(visitorOut),
    notes: notes.map((n) => ({ text: n.text, t: n.createdAt, by: n.byName })),
  });
});

/* ---------- STUDENT IN / OUT ---------- */
export const record = handle(async (req, res) => {
  const b = req.body;
  if (!["in", "out"].includes(b.dir)) fail("Choose IN or OUT");
  const s = await findStudent(b.studentId);
  const { mode, late } = await getSettings();

  const recent = await GateLog.exists({ student: s._id, undoneAt: null, at: { $gt: new Date(Date.now() - 20000) } });
  if (recent) fail("Already recorded a moment ago", 409);

  const extra = {};
  if (b.dir === "in") {
    const today = await GateLog.exists({ student: s._id, dir: "in", undoneAt: null, at: range(dayOf()) });
    extra.late = !today && timeOf() > late;
  } else if (mode === "Closing day") {
    extra.collector = clean(b.collector) || fail("Enter who collected the student");
    extra.carried = clean(b.carried);
  } else {
    if (!clean(b.reason) || !clean(b.approver)) fail("Choose a reason and enter who approved");
    if (b.back && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.back)) fail("Check the expected back time");
    Object.assign(extra, {
      reason: clean(b.reason, 200), approver: clean(b.approver),
      back: b.back || "", carried: clean(b.carried),
    });
  }

  const log = await GateLog.create({
    student: s._id, adm: s.admissionNumber, name: fullName(s), dir: b.dir, mode,
    by: req.user._id, byName: req.user.fullName, ...extra,
  });
  await audit(req, "Gate", `Recorded ${b.dir.toUpperCase()}`, `${log.name} (${log.adm})`, added([
    ["Direction", log.dir], ["Exit reason", log.reason], ["Approved by", log.approver],
    ["Expected back", log.back], ["Collected by", log.collector], ["Items carried", log.carried],
    ["Late", log.late ? "yes" : ""],
  ]));
  res.status(201).json({ log: logOut(log, req.user) });
});

export const flagLog = handle(async (req, res) => {
  const { type, found, action, witness } = req.body;
  if (!["Prohibited item", "Injury", "Uniform", "Other"].includes(type) || !clean(found)) {
    fail("Choose a type and describe it");
  }
  const log = await GateLog.findOne({ _id: checkId(req.params.id), dir: "in", undoneAt: null });
  if (!log) fail("Record not found", 404);
  const own = String(log.by) === String(req.user._id);
  if (!isAdmin(req.user) && (!own || log.flag)) fail("Only an admin can change this note", 403);

  const before = { flag: log.flag, found: log.found, action: log.action, witness: log.witness };
  Object.assign(log, { flag: type, found: clean(found, 300), action: clean(action, 300), witness: clean(witness) });
  await log.save();
  await audit(req, "Gate", "Added entry note", `${log.name} (${log.adm})`, changed([
    ["Entry note", before.flag, log.flag], ["Found", before.found, log.found],
    ["Action taken", before.action, log.action], ["Witness", before.witness, log.witness],
  ]));
  res.json({ log: logOut(log, req.user) });
});

export const undoLog = handle(async (req, res) => {
  const reason = clean(req.body.reason, 200) || fail("Choose why you are undoing it");
  const log = await GateLog.findOne({ _id: checkId(req.params.id), undoneAt: null });
  if (!log) fail("Record not found", 404);
  if (await GateLog.exists({ student: log.student, undoneAt: null, at: { $gt: log.at } })) {
    fail("Only the latest record of a student can be undone");
  }
  if (!canUndo(req.user, log.at, log.by)) fail("Ask an admin to undo this record", 403);

  Object.assign(log, { undoneAt: new Date(), undoneBy: req.user._id, undoReason: reason });
  await log.save();
  await audit(req, "Undo", `Undid ${log.dir.toUpperCase()}`, `${log.name} (${log.adm})`,
    removed([["Direction", log.dir], ["Time", `${dayOf(log.at)} ${timeOf(log.at)}`], ["Watchman", log.byName]]), reason);
  res.json({ ok: true });
});

/* ---------- VISITORS ---------- */
export const lookupVisitor = handle(async (req, res) => {
  const v = await GateVisitor.findOne({ phone: clean(req.query.phone, 20), undoneAt: null }).sort({ inAt: -1 }).lean();
  res.json({ visitor: v ? visitorOut(v) : null });
});

export const signIn = handle(async (req, res) => {
  const b = req.body;
  const name = clean(b.name), phone = clean(b.phone, 20), tag = clean(b.tag, 10), host = clean(b.host);
  if (!name || !phone) fail("Enter the name and phone");
  if (!tag) fail("Enter the tag number");
  const s = b.studentId ? await findStudent(b.studentId) : null;
  if (!s && !host) fail("Enter who they are visiting");

  const v = await GateVisitor.create({
    name, phone, tag, host, idNumber: clean(b.idNumber, 30), vehicle: clean(b.vehicle, 30),
    ...(s ? { student: s._id, adm: s.admissionNumber, studentName: fullName(s) } : {}),
    by: req.user._id, byName: req.user.fullName,
  });
  await audit(req, "Visitor", "Visitor signed in", name, added([
    ["Phone", phone], ["ID number", v.idNumber], ["Visiting", v.studentName || host],
    ["Car", v.vehicle], ["Tag", tag],
  ]));
  res.status(201).json({ visitor: visitorOut(v) });
});

export const signOut = handle(async (req, res) => {
  const v = await GateVisitor.findOneAndUpdate(
    { _id: checkId(req.params.id), inside: true, undoneAt: null },
    { inside: false, outAt: new Date() },
    { new: true }
  );
  if (!v) fail("This visitor is not inside", 404);
  await audit(req, "Visitor", "Visitor signed out", v.name, added([["Signed out", timeOf(v.outAt)]]));
  res.json({ visitor: visitorOut(v) });
});

export const undoVisitor = handle(async (req, res) => {
  const reason = clean(req.body.reason, 200) || fail("Choose why you are undoing it");
  const v = await GateVisitor.findOne({ _id: checkId(req.params.id), undoneAt: null });
  if (!v) fail("Record not found", 404);
  if (!canUndo(req.user, v.outAt || v.inAt, v.by)) fail("Ask an admin to undo this record", 403);

  const wasOut = !!v.outAt;
  if (wasOut) Object.assign(v, { inside: true, outAt: undefined });
  else Object.assign(v, { inside: false, undoneAt: new Date(), undoneBy: req.user._id, undoReason: reason });
  await v.save();
  await audit(req, "Undo", `Undid visitor sign-${wasOut ? "out" : "in"}`, v.name, [], reason);
  res.json({ ok: true });
});

/* ---------- RECORDS AND PROFILE ---------- */
export const getRecords = handle(async (req, res) => {
  const day = range(dayParam(req.query.date));
  const [logs, visitors] = await Promise.all([
    GateLog.find({ at: day, undoneAt: null }).sort({ at: -1 }).lean(),
    GateVisitor.find({ inAt: day, undoneAt: null }).sort({ inAt: -1 }).lean(),
  ]);
  const last = await lastLogs(logs.map((l) => l.student));
  res.json({
    logs: logs.map((l) => ({
      ...logOut(l, req.user),
      canUndo: String(last.get(String(l.student))?._id) === String(l._id) && canUndo(req.user, l.at, l.by),
    })),
    visitors: visitors.map((v) => ({ ...visitorOut(v), canUndo: canUndo(req.user, v.outAt || v.inAt, v.by) })),
  });
});

export const getStudentHistory = handle(async (req, res) => {
  const id = checkId(req.params.id);
  const [logs, visitors] = await Promise.all([
    GateLog.find({ student: id, undoneAt: null }).sort({ at: -1 }).limit(200).lean(),
    GateVisitor.find({ student: id, undoneAt: null }).sort({ inAt: -1 }).limit(100).lean(),
  ]);
  res.json({ logs: logs.map((l) => logOut(l, req.user)), visitors: visitors.map(visitorOut) });
});

export const updateStudent = handle(async (req, res) => {
  const s = await findStudent(req.params.id);
  const before = await GateStudent.findOne({ student: s._id }).lean();
  const set = {};
  if (req.body.pick !== undefined) set.pick = clean(req.body.pick, 200);
  if (req.body.hidden !== undefined) set.hidden = req.body.hidden === true;
  const after = await GateStudent.findOneAndUpdate({ student: s._id }, set, { upsert: true, new: true });

  const action = set.hidden === true ? "Student removed"
    : set.hidden === false && before?.hidden ? "Student restored" : "Student edited";
  await audit(req, "Student", action, `${fullName(s)} (${s.admissionNumber})`,
    changed([["Who may collect", before?.pick || "", after.pick]]));
  res.json({ ok: true });
});

/* ---------- NOTES, SETTINGS, EXPORT ---------- */
export const addNote = handle(async (req, res) => {
  const text = clean(req.body.text, 500) || fail("Write a note");
  await GateNote.create({ text, by: req.user._id, byName: req.user.fullName });
  await audit(req, "Gate", "Handover note saved", "", added([["Note", text]]));
  res.status(201).json({ ok: true });
});

export const updateSettings = handle(async (req, res) => {
  const { mode, late } = req.body;
  const settings = await getSettings();
  const before = { mode: settings.mode, late: settings.late };
  if (mode !== undefined) settings.mode = MODES.includes(mode) ? mode : fail("Unknown day type");
  if (late !== undefined) settings.late = /^([01]\d|2[0-3]):[0-5]\d$/.test(late) ? late : fail("Check the late time");
  await settings.save();
  await audit(req, "Settings", "Settings changed", "",
    changed([["Day type", before.mode, settings.mode], ["Late after", before.late, settings.late]]));
  res.json({ mode: settings.mode, late: settings.late });
});

export const logExport = handle(async (req, res) => {
  await audit(req, "Security", "Records exported", dayParam(req.body.date));
  res.json({ ok: true });
});

/* ---------- AUDIT, ACCESS, SWITCH ---------- */
export const getAudit = handle(async (req, res) => {
  const logs = await AuditLog.find({ action: /^GATE_/, createdAt: range(dayParam(req.query.date)) })
    .sort({ createdAt: -1 }).limit(1000).lean();
  res.json({
    entries: logs.map((l) => ({ id: l._id, t: l.createdAt, by: l.actorName, ...l.details })),
  });
});

export const listStaff = handle(async (req, res) =>
  res.json({ staff: await User.find({ role: { $in: [...SWITCHERS, "gate"] }, isActive: true })
    .select("fullName role moderatorTitle extraRoles").sort({ fullName: 1 }).lean() }));

export const setGateAccess = handle(async (req, res) => {
  const on = req.body.gate === true;
  const user = await User.findOneAndUpdate(
    { _id: checkId(req.params.userId), role: { $in: SWITCHERS } },
    on ? { $addToSet: { extraRoles: "gate" } } : { $pull: { extraRoles: "gate" } },
    { new: true }
  );
  if (!user) fail("Staff member not found", 404);
  await audit(req, "Settings", on ? "Gate access granted" : "Gate access removed", user.fullName);
  res.json({ user });
});

export const logSwitch = handle(async (req, res) => {
  await audit(req, "Security", "Switched dashboard", clean(req.body.to, 20) || "gate");
  res.json({ ok: true });
});
