// controllers/auditController.js — one audit trail for the general log and for Fees
import AuditLog from "../models/AuditLog.js";
import Student from "../models/Student.js";
import Payment from "../models/Payment.js";
import FeeAdjustment from "../models/FeeAdjustment.js";
import FeeStructure from "../models/FeeStructure.js";

const HIGH = /REVERSED|ADJUSTMENT_|SPONSORSHIP_|OVERRIDE|FEE_EDITED|FEE_DISABLED|FEE_DELETED|FEE_TYPE_DELETED/;
const MEDIUM = /IMPORTED|BILLED|FEE_CREATED|FEE_ENABLED|BURSARY|SPONSOR_PAYMENT|PAYMENT_RECORDED/;
const FEES = /FEE|SPONSOR|BURSAR|BILL|ADJUSTMENT|INVOICE|OPENING/;
const PRIVATE = /phone|email|password|token/i;

const riskOf = (a) => (HIGH.test(a) ? "high" : MEDIUM.test(a) ? "medium" : "low");
const rx = (s) => new RegExp(String(s).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
const safe = (v) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (PRIVATE.test(k) ? undefined : x)));
const nameOf = (s) => (s ? `${s.admissionNumber} · ${s.firstName} ${s.lastName}` : undefined);

export const listAuditLogs = async (req, res) => {
  try {
    const q = req.query;
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(q.limit, 10) || 25));
    const and = [];
    if (req.feesOnly) and.push({ action: FEES });
    if (q.hideLogins === "1") and.push({ action: { $ne: "USER_LOGIN" } });
    if (q.risk === "high") and.push({ action: HIGH });
    if (q.risk === "medium") and.push({ action: { $regex: MEDIUM, $not: HIGH } });
    if (q.risk === "low") and.push({ action: { $not: new RegExp(`${HIGH.source}|${MEDIUM.source}`) } });
    if (q.actor) and.push({ actorName: String(q.actor) });
    if (q.q?.trim()) and.push({ $or: [{ action: rx(String(q.q).replace(/ /g, "_")) }, { actorName: rx(q.q) }] });
    // dates are read as East Africa Time
    if (q.from) and.push({ createdAt: { $gte: new Date(`${q.from}T00:00:00+03:00`) } });
    if (q.to) and.push({ createdAt: { $lte: new Date(`${q.to}T23:59:59+03:00`) } });
    if (q.student?.trim()) {
      const r = rx(q.student);
      const ids = (await Student.find({ $or: [{ admissionNumber: r }, { firstName: r }, { lastName: r }] }).select("_id").limit(50).lean()).map((s) => s._id);
      const [pays, adjs] = await Promise.all([
        Payment.find({ student: { $in: ids } }).distinct("_id"),
        FeeAdjustment.find({ student: { $in: ids } }).distinct("_id"),
      ]);
      const text = ids.map(String);
      and.push({ $or: [{ targetId: { $in: [...ids, ...pays, ...adjs] } }, { "details.student": { $in: text } }, { "details.rows.studentId": { $in: text } }] });
    }
    const filter = and.length ? { $and: and } : {};

    const [logs, total, actors] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AuditLog.countDocuments(filter),
      AuditLog.distinct("actorName", req.feesOnly ? { action: FEES } : {}),
    ]);

    // look up linked records, so older entries get detail too
    const of = (type) => logs.filter((l) => l.targetType === type && l.targetId).map((l) => l.targetId);
    const [pays, adjs, fees] = await Promise.all([
      Payment.find({ _id: { $in: of("Payment") } }).lean(),
      FeeAdjustment.find({ _id: { $in: of("FeeAdjustment") } }).lean(),
      FeeStructure.find({ _id: { $in: of("FeeStructure") } }).select("name history").lean(),
    ]);
    const byId = (list) => new Map(list.map((x) => [String(x._id), x]));
    const P = byId(pays), A = byId(adjs), F = byId(fees);
    const studentIds = [...of("Student"), ...pays.map((p) => p.student), ...adjs.map((a) => a.student), ...logs.map((l) => l.details?.student).filter(Boolean)];
    const S = byId(await Student.find({ _id: { $in: studentIds } }).select("admissionNumber firstName lastName").lean());

    res.json({
      actors: actors.filter(Boolean).sort(),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      logs: logs.map((l) => {
        const id = String(l.targetId);
        const p = P.get(id), a = A.get(id), f = F.get(id);
        const d = l.details || {};
        const edit = l.action === "FEE_EDITED" && f?.history?.filter((h) => h.action === "edited")
          .sort((x, y) => Math.abs(x.at - l.createdAt) - Math.abs(y.at - l.createdAt))[0];
        const sid = p?.student || a?.student || d.student || (l.targetType === "Student" ? l.targetId : null);
        return {
          id: l._id,
          at: l.createdAt,
          actorName: l.actorName,
          action: l.action,
          risk: riskOf(l.action),
          ip: l.ipAddress,
          student: nameOf(S.get(String(sid))),
          fee: f?.name,
          amount: p?.amount ?? a?.amount ?? d.amount ?? d.total ?? d.pledge,
          reason: p?.reversal?.reason || a?.reason || d.reason || d.after?.reason,
          backdated: !!p && l.createdAt - new Date(p.paymentDate) > 2 * 864e5,
          changes: edit?.changes,
          details: safe(d),
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load the audit log", error: err.message });
  }
};

export const listFeeAuditLogs = (req, res) => {
  req.feesOnly = true;
  return listAuditLogs(req, res);
};
