import User from "../models/User.js";
import AuditLog from "../models/AuditLog.js";
import { GateVisitor } from "../models/GateRecords.js";
import { DeskRecord, DeskSeen, StudioDocument } from "../models/DeskRecords.js";
import {
  deskBus, TZ, dayOf, timeOf, SWITCHERS, isDesk, fail, handle, clean, checkId, escapeRx, audit, diff,
} from "../utils/deskKit.js";

const KINDS = {
  enquiry: { need: ["name", "details"], status: ["Pending", "Assigned", "Responded", "Closed"] },
  message: { need: ["name", "details"], status: ["Pending", "Delivered"] },
  letter: { need: ["name", "details", "date"], status: ["Open", "Actioned", "Filed"] },
  visitor: { need: ["name", "details", "date", "time"], status: ["Inside", "Left"] },
  appointment: { need: ["name", "date", "time"], status: ["Booked", "Arrived", "Done", "Missed"] },
  meeting: { need: ["name", "date", "time"], status: ["Planned", "Held", "Cancelled"] },
  task: { need: ["name", "date"], status: ["Open", "Follow-up", "Done"] },
};
const FIELDS = ["name", "phone", "person", "details", "response", "date", "time", "timeOut", "direction", "recipient", "refNo", "status"];
const kindOf = (k) => (Object.hasOwn(KINDS, k) ? KINDS[k] : fail("Unknown record type", 404));

const read = (body, kind, old) => {
  const spec = kindOf(kind), data = {};
  for (const f of FIELDS) if (body[f] !== undefined) data[f] = clean(body[f], ["details", "response"].includes(f) ? 3000 : 200);
  const next = { ...(old || {}), ...data };
  const missing = spec.need.find((f) => !next[f]);
  if (missing) fail(`Fill in: ${missing}`);
  if (next.date && !/^\d{4}-\d{2}-\d{2}$/.test(next.date)) fail("Check the date");
  for (const f of ["time", "timeOut"]) if (next[f] && !/^([01]\d|2[0-3]):[0-5]\d$/.test(next[f])) fail("Check the time");
  if (!next.status) data.status = spec.status[0];
  else if (!spec.status.includes(next.status)) fail("Unknown status");
  return data;
};

export const listRecords = handle(async (req, res) => {
  const { kind } = req.params;
  const spec = kindOf(kind);
  const { q, status } = req.query;
  const page = Math.max(1, Number(req.query.page) || 1);
  const filter = { kind, voidAt: status === "Voided" ? { $ne: null } : null };
  if (spec.status.includes(status)) filter.status = status;
  if (q) {
    const rx = new RegExp(escapeRx(q), "i");
    filter.$or = ["name", "phone", "person", "details", "refNo"].map((f) => ({ [f]: rx }));
  }
  const [records, total] = await Promise.all([
    DeskRecord.find(filter).sort({ createdAt: -1 }).skip((page - 1) * 30).limit(30).lean(),
    DeskRecord.countDocuments(filter),
  ]);
  res.json({ records, total, page, statuses: spec.status });
});

export const createRecord = handle(async (req, res) => {
  const { kind } = req.params;
  const data = read(req.body, kind);
  const r = await DeskRecord.create({ ...data, kind, by: req.user._id, byName: req.user.fullName });
  await audit(req, { cat: kind, action: `Added ${kind}`, who: r.name, changes: diff({}, r, FIELDS) });
  res.status(201).json({ record: r });
});

export const updateRecord = handle(async (req, res) => {
  const r = await DeskRecord.findOne({ _id: checkId(req.params.id), kind: req.params.kind, voidAt: null });
  if (!r) fail("Record not found", 404);
  const before = r.toObject();
  r.set(read(req.body, r.kind, before));
  await r.save();
  await audit(req, { cat: r.kind, action: `Edited ${r.kind}`, who: r.name, changes: diff(before, r, FIELDS) });
  res.json({ record: r });
});

export const voidRecord = handle(async (req, res) => {
  const restore = req.body.restore === true;
  const reason = clean(req.body.reason);
  if (!restore && !reason) fail("Choose why you are removing it");
  const r = await DeskRecord.findOneAndUpdate(
    { _id: checkId(req.params.id), kind: req.params.kind, voidAt: restore ? { $ne: null } : null },
    { voidAt: restore ? null : new Date(), voidReason: restore ? "" : reason },
    { new: true }
  );
  if (!r) fail("Record not found", 404);
  await audit(req, { cat: r.kind, action: `${restore ? "Restored" : "Voided"} ${r.kind}`, who: r.name, why: reason });
  res.json({ record: r });
});

export const dashboard = handle(async (req, res) => {
  const today = dayOf();
  const find = (kind, extra) => DeskRecord.find({ kind, voidAt: null, ...extra }).sort({ date: 1, time: 1 }).limit(8).lean();
  const count = (kind, status) => DeskRecord.countDocuments({ kind, voidAt: null, status: { $in: status } });
  const [enquiries, inside, drafts, messages, appointments, meetings, tasks] = await Promise.all([
    count("enquiry", ["Pending", "Assigned"]),
    count("visitor", ["Inside"]),
    StudioDocument.countDocuments({ area: "desk", status: "Draft" }),
    count("message", ["Pending"]),
    find("appointment", { date: { $gte: today }, status: "Booked" }),
    find("meeting", { date: { $gte: today }, status: "Planned" }),
    find("task", { status: { $ne: "Done" } }),
  ]);
  res.json({ today, timeZone: TZ, stats: { enquiries, inside, drafts, messages }, appointments, meetings, tasks });
});

/* ---------- gate visitors ---------- */
const gateOut = (v) => ({
  id: String(v._id), name: v.name, phone: v.phone, host: v.host, studentName: v.studentName,
  adm: v.adm, tag: v.tag, at: v.inAt,
});

export const gateVisitors = handle(async (req, res) => {
  const used = await DeskSeen.distinct("visitor");
  const since = new Date(Date.now() - 86400000);
  const rows = await GateVisitor.find({ _id: { $nin: used }, undoneAt: null, inAt: { $gte: since } })
    .sort({ inAt: -1 }).limit(50).lean();
  res.json({ visitors: rows.filter((v) => dayOf(v.inAt) === dayOf()).map(gateOut) });
});

export const useGateVisitor = handle(async (req, res) => {
  const { action } = req.body;
  if (!["visitor", "appointment", "enquiry", "dismiss"].includes(action)) fail("Choose what to do");
  const v = await GateVisitor.findOne({ _id: checkId(req.params.id), undoneAt: null }).lean();
  if (!v) fail("Visitor not found", 404);
  await DeskSeen.create({ visitor: v._id, action, by: req.user._id }); // unique: first secretary wins
  let record = null;
  if (action !== "dismiss") {
    try {
      record = await DeskRecord.create({
        kind: action, gateVisitor: v._id, name: v.name, phone: v.phone,
        person: v.host || v.studentName || "",
        details: clean(req.body.details, 3000) || `Signed in at the gate, tag ${v.tag}`,
        date: dayOf(v.inAt), time: timeOf(v.inAt),
        status: { visitor: "Inside", appointment: "Arrived", enquiry: "Pending" }[action],
        by: req.user._id, byName: req.user.fullName,
      });
    } catch (err) {
      await DeskSeen.deleteOne({ visitor: v._id });
      throw err;
    }
  }
  await audit(req, { cat: "gate", action: action === "dismiss" ? "Dismissed gate visitor" : `Gate visitor to ${action}`, who: v.name });
  res.json({ record });
});

// live feed (server-sent events), signed-in desk staff only
const clients = new Set();
deskBus.on("visitor", (v) => {
  const msg = `event: visitor\ndata: ${JSON.stringify(gateOut(v))}\n\n`;
  clients.forEach((res) => res.write(msg));
});
export const stream = (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  res.write("retry: 3000\n\n");
  clients.add(res);
  const beat = setInterval(() => res.write(": ping\n\n"), 25000);
  const expire = setTimeout(() => res.end(), 900000); // reconnect re-checks access
  res.on("close", () => { clearInterval(beat); clearTimeout(expire); clients.delete(res); });
};

/* ---------- audit log and access ---------- */
export const getAudit = handle(async (req, res) => {
  const { q, cat, from, to } = req.query;
  const page = Math.max(1, Number(req.query.page) || 1);
  const filter = { action: /^DESK_/, "details.area": "desk" };
  if (cat) filter["details.cat"] = clean(cat, 20);
  if (q) {
    const rx = new RegExp(escapeRx(q), "i");
    filter.$or = [{ actorName: rx }, { "details.who": rx }, { "details.action": rx }];
  }
  const valid = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (valid(from) || valid(to)) {
    const at = (d, t) => ({ $dateFromString: { dateString: `${d}T${t}`, timezone: TZ } });
    filter.$expr = { $and: [
      ...(valid(from) ? [{ $gte: ["$createdAt", at(from, "00:00:00")] }] : []),
      ...(valid(to) ? [{ $lte: ["$createdAt", at(to, "23:59:59.999")] }] : []),
    ] };
  }
  const [rows, total] = await Promise.all([
    AuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * 40).limit(40).lean(),
    AuditLog.countDocuments(filter),
  ]);
  res.json({ total, page, entries: rows.map((l) => ({ id: l._id, at: l.createdAt, by: l.actorName, ...l.details })) });
});

export const listStaff = handle(async (req, res) =>
  res.json({ staff: await User.find({ role: { $in: SWITCHERS }, isActive: true })
    .select("fullName role moderatorTitle extraRoles").sort({ fullName: 1 }).lean() }));

export const setAccess = handle(async (req, res) => {
  const on = req.body.secretary === true;
  const user = await User.findOneAndUpdate(
    { _id: checkId(req.params.userId), role: { $in: SWITCHERS } },
    on ? { $addToSet: { extraRoles: "secretary" } } : { $pull: { extraRoles: "secretary" } },
    { new: true }
  );
  if (!user) fail("Staff member not found", 404);
  await audit(req, { cat: "access", action: on ? "Secretary access granted" : "Secretary access removed", who: user.fullName });
  res.json({ user });
});

export const logSwitch = handle(async (req, res) => {
  if (!isDesk(req.user)) fail("No access", 403);
  await audit(req, { cat: "security", action: "Switched dashboard", who: clean(req.body.to, 20) });
  res.json({ ok: true });
});
