// Fee CRUD
import Class from "../../models/Class.js";
import Student from "../../models/Student.js";
import FeeInvoice from "../../models/FeeInvoice.js";
import FeeStructure from "../../models/FeeStructure.js";
import StudentFeeOverride from "../../models/StudentFeeOverride.js";
import { appendBlock } from "../../models/LedgerBlock.js";
import { logAction } from "../../models/AuditLog.js";
import { cleanAudience, describeAudience } from "../../utils/audience.js";
import { yearTotal } from "../../utils/feePlanner.js";
import { fail, send, inTx, loadPlan } from "./shared.js";
import { cleanFeeInput, snapshot, diff, addHistory } from "./validation.js";
import { billTerms, dropUpcoming } from "./billingEngine.js";
import { createFee } from "./createFee.js";

const classNameMap = async () => new Map((await Class.find().select("name").lean()).map((c) => [String(c._id), c.name]));

// POST /api/fees/structures
export const createStructure = async (req, res) => {
  try {
    const { periods, cur } = await loadPlan();
    const { fee, billed } = await createFee(req.body, { req, periods, cur });
    await logAction({ actor: req.user, action: "FEE_CREATED", targetType: "FeeStructure", targetId: fee._id, details: { name: fee.name, ...billed }, req });
    res.status(201).json({ fee, billed });
  } catch (err) {
    send(res, err, "Failed to create fee");
  }
};

// PATCH /api/fees/structures/:id — terms already due keep their amounts; unpaid upcoming terms are re-billed
export const updateStructure = async (req, res) => {
  try {
    const { periods, cur } = await loadPlan();
    const names = await classNameMap();
    const { fee, changes, repriced, keptPaid } = await inTx(async (session) => {
      const doc = await FeeStructure.findOne({ _id: req.params.id, status: { $ne: "deleted" } }).session(session);
      if (!doc) throw fail("Fee not found", 404);
      const before = snapshot(doc, names);
      const who = JSON.stringify(cleanAudience(doc.audience));
      doc.set(await cleanFeeInput(req.body, { periods, existing: doc }));
      const changes = diff(before, snapshot(doc, names));
      if (who !== JSON.stringify(cleanAudience(doc.audience)) && !changes.some((c) => c.field === "Who is billed")) {
        changes.push({ field: "Who is billed", from: before["Who is billed"], to: `${describeAudience(doc.audience)} (list changed)` });
      }
      if (!changes.length) return { fee: doc, changes, repriced: 0, keptPaid: 0 };
      addHistory(doc, req, "edited", req.body.note, changes);
      await doc.save({ session });

      let dropped = { removed: 0, keptPaid: 0, students: new Set(), keys: new Set() };
      if (changes.some((c) => !["Name", "Code"].includes(c.field))) {
        dropped = await dropUpcoming({ fee: doc, periods, cur, session });
        if (dropped.removed && doc.status === "active") {
          const terms = periods.filter((p) => p.ordinal > cur.ordinal && (p.year === cur.year || dropped.keys.has(p.key)));
          await billTerms({ terms, periods, fees: [doc], studentIds: [...dropped.students], actor: req.user, session });
        }
      }

      await appendBlock({
        action: "FEE_EDITED",
        payload: { feeId: String(doc._id), name: doc.name, fields: changes.map((c) => c.field), repriced: dropped.removed, keptPaid: dropped.keptPaid },
        actorName: req.user.fullName,
        session,
      });
      return { fee: doc, changes, repriced: dropped.removed, keptPaid: dropped.keptPaid };
    });
    if (changes.length) {
      await logAction({ actor: req.user, action: "FEE_EDITED", targetType: "FeeStructure", targetId: fee._id, details: { fields: changes.map((c) => c.field), repriced, keptPaid }, req });
    }
    res.json({ fee, changed: changes.length, repriced, keptPaid });
  } catch (err) {
    send(res, err, "Failed to update fee");
  }
};

// PATCH /api/fees/structures/:id/status  { status: "active"|"disabled", reason }
// Disabling stops new billing and removes unpaid upcoming terms. Due and paid lines stay.
export const setStructureStatus = async (req, res) => {
  try {
    const status = req.body.status;
    if (!["active", "disabled"].includes(status)) return res.status(400).json({ message: "Invalid status" });
    const reason = String(req.body.reason || "").trim();
    if (status === "disabled" && reason.length < 4) return res.status(400).json({ message: "Give a short reason for disabling this fee" });
    const { periods, cur } = await loadPlan();

    const fee = await inTx(async (session) => {
      const doc = await FeeStructure.findOne({ _id: req.params.id, status: { $ne: "deleted" } }).session(session);
      if (!doc) throw fail("Fee not found", 404);
      if (doc.status === status) return doc;
      doc.status = status;
      doc.disabledReason = status === "disabled" ? reason : undefined;
      addHistory(doc, req, status === "disabled" ? "disabled" : "enabled", reason);
      await doc.save({ session });
      const dropped = status === "disabled" ? await dropUpcoming({ fee: doc, periods, cur, session }) : null;
      await appendBlock({
        action: status === "disabled" ? "FEE_DISABLED" : "FEE_ENABLED",
        payload: { feeId: String(doc._id), name: doc.name, ...(dropped && { removed: dropped.removed, keptPaid: dropped.keptPaid }) },
        actorName: req.user.fullName,
        session,
      });
      return doc;
    });
    await logAction({ actor: req.user, action: status === "disabled" ? "FEE_DISABLED" : "FEE_ENABLED", targetType: "FeeStructure", targetId: fee._id, details: { name: fee.name, reason }, req });
    res.json({ fee });
  } catch (err) {
    send(res, err, "Failed to change fee status");
  }
};

// DELETE /api/fees/structures/:id  { reason }
// Hides the fee and stops billing it. Payments and due balances are not touched.
export const deleteStructure = async (req, res) => {
  try {
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 4) return res.status(400).json({ message: "Give a short reason for deleting this fee" });
    const { periods, cur } = await loadPlan();

    const { fee, record } = await inTx(async (session) => {
      const doc = await FeeStructure.findOne({ _id: req.params.id, status: { $ne: "deleted" } }).session(session);
      if (!doc) throw fail("Fee not found", 404);
      const [sum] = await FeeInvoice.aggregate([
        { $unwind: "$lineItems" },
        { $match: { "lineItems.feeTypeId": doc._id } },
        { $group: { _id: null, billed: { $sum: "$lineItems.amountExpected" }, paid: { $sum: "$lineItems.amountPaid" }, invoices: { $sum: 1 } } },
      ]).session(session);
      const statusBefore = doc.status;
      doc.status = "deleted";
      addHistory(doc, req, "deleted", reason);
      await doc.save({ session });
      const dropped = await dropUpcoming({ fee: doc, periods, cur, session });
      const record = {
        name: doc.name,
        reason,
        statusBefore,
        billedSoFar: sum?.billed || 0,
        collectedSoFar: sum?.paid || 0,
        invoicesKept: (sum?.invoices || 0) - dropped.removed,
        upcomingRemoved: dropped.removed,
      };
      await appendBlock({ action: "FEE_DELETED", payload: { feeId: String(doc._id), ...record }, actorName: req.user.fullName, session });
      return { fee: doc, record };
    });

    await logAction({ actor: req.user, action: "FEE_DELETED", targetType: "FeeStructure", targetId: fee._id, details: record, req });
    res.json({ message: "Fee deleted" });
  } catch (err) {
    send(res, err, "Failed to delete fee");
  }
};

// GET /api/fees/structures
export const listStructures = async (req, res) => {
  try {
    const [{ periods, cur }, fees, names, stuAgg, ovAgg, billAgg] = await Promise.all([
      loadPlan(),
      FeeStructure.find({ status: { $ne: "deleted" } }).sort({ category: 1, status: 1, name: 1 }).select("-history").lean(),
      classNameMap(),
      Student.aggregate([{ $match: { status: "active" } }, { $group: { _id: "$class", n: { $sum: 1 } } }]),
      StudentFeeOverride.aggregate([{ $group: { _id: { fee: "$fee", mode: "$mode" }, n: { $sum: 1 } } }]),
      FeeInvoice.aggregate([
        { $unwind: "$lineItems" },
        { $group: { _id: "$lineItems.feeTypeId", billed: { $sum: "$lineItems.amountExpected" }, paid: { $sum: "$lineItems.amountPaid" }, lines: { $sum: 1 } } },
      ]),
    ]);
    const stuBy = new Map(stuAgg.map((r) => [String(r._id), r.n]));
    const everyone = [...stuBy.values()].reduce((a, b) => a + b, 0);
    const ovBy = new Map(ovAgg.map((r) => [`${r._id.fee}|${r._id.mode}`, r.n]));
    const billBy = new Map(billAgg.map((r) => [String(r._id), r]));

    res.json({
      current: cur,
      structures: fees.map((f) => {
        const b = billBy.get(String(f._id));
        return {
          id: String(f._id),
          name: f.name, code: f.code || "", category: f.category, frequency: f.frequency, audience: f.audience,
          termAmounts: f.termAmounts || [], amount: f.amount || 0, billTerm: f.billTerm || "",
          components: f.components || [],
          classIds: (f.classes || []).map(String),
          classNames: (f.classes || []).map((c) => names.get(String(c)) || "?"),
          optional: !!f.optional, addToFees: !!f.addToFees, isDefault: !!f.isDefault, academicYear: f.academicYear || "",
          startsAt: f.startsAt || null, status: f.status, disabledReason: f.disabledReason || "",
          yearTotal: yearTotal(f, periods, f.academicYear || cur?.year),
          inScope: f.classes?.length ? f.classes.reduce((a, c) => a + (stuBy.get(String(c)) || 0), 0) : everyone,
          excluded: ovBy.get(`${f._id}|exclude`) || 0,
          optedIn: ovBy.get(`${f._id}|include`) || 0,
          billed: b?.billed || 0, collected: b?.paid || 0, lines: b?.lines || 0,
        };
      }),
    });
  } catch (err) {
    send(res, err, "Failed to load fees");
  }
};

// GET /api/fees/structures/:id — with full change history
export const getStructure = async (req, res) => {
  try {
    const fee = await FeeStructure.findById(req.params.id).lean();
    if (!fee) return res.status(404).json({ message: "Fee not found" });
    fee.history = [...(fee.history || [])].reverse().slice(0, 100);
    res.json({ fee });
  } catch (err) {
    send(res, err, "Failed to load fee");
  }
};
