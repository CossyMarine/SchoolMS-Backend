// controllers/adjustmentController.js
import mongoose from "mongoose";
import FeeAdjustment from "../models/FeeAdjustment.js";
import FeeInvoice from "../models/FeeInvoice.js";
import Student from "../models/Student.js";
import Payment from "../models/Payment.js";
import LedgerBlock, { LedgerHead, appendBlock, hashBlock } from "../models/LedgerBlock.js";
import { logAction } from "../models/AuditLog.js";

/** GET /api/fees/adjustments */
export const listAdjustments = async (req, res) => {
  const adjustments = await FeeAdjustment.find()
    .sort({ createdAt: -1 })
    .limit(200)
    .populate("student", "firstName lastName admissionNumber")
    .populate("requestedBy reviewedBy", "fullName")
    .lean();
  res.json({ adjustments });
};

/** POST /api/fees/adjustments  { studentId, type, amount, reason } */
export const requestAdjustment = async (req, res) => {
  const { studentId, type, reason } = req.body;
  const amount = Number(req.body.amount);
  if (!mongoose.isValidObjectId(studentId) || !(await Student.exists({ _id: studentId }))) {
    return res.status(400).json({ message: "Select a student" });
  }
  if (!["waiver", "surcharge"].includes(type) || !Number.isInteger(amount) || amount < 1) {
    return res.status(400).json({ message: "Enter a type and a whole amount" });
  }
  if (String(reason || "").trim().length < 6) {
    return res.status(400).json({ message: "Give a reason of at least 6 characters" });
  }

  const adjustment = await FeeAdjustment.create({
    student: studentId, type, amount, reason, requestedBy: req.user._id,
  });
  await logAction({ actor: req.user, action: "ADJUSTMENT_REQUESTED", targetType: "FeeAdjustment", targetId: adjustment._id, details: { type, amount }, req });
  res.status(201).json({ adjustment });
};

async function applyToInvoices(adj, session) {
  const invoices = await FeeInvoice.find({ student: adj.student })
    .sort({ academicYear: 1, term: 1 })
    .session(session);
  if (!invoices.length) throw new Error("This student has no invoice yet");

  if (adj.type === "surcharge") {
    const invoice = invoices.at(-1);
    invoice.lineItems.push({
      feeTypeId: new mongoose.Types.ObjectId(),
      name: "Surcharge (adjustment)",
      amountExpected: adj.amount,
    });
    invoice.recalculate();
    return invoice.save({ session });
  }

  // a waiver can only remove money that is still unpaid
  let left = adj.amount;
  for (const invoice of invoices) {
    for (const li of invoice.lineItems) {
      const cut = Math.max(0, Math.min(left, li.amountExpected - li.amountPaid));
      li.amountExpected -= cut;
      left -= cut;
    }
    invoice.recalculate();
    await invoice.save({ session });
  }
  if (left > 0) throw new Error("The waiver is larger than the unpaid balance");
}

/** PATCH /api/fees/adjustments/:id  { approve } */
export const reviewAdjustment = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid request" });
  }
  const status = req.body.approve === true ? "approved" : "rejected";
  const session = await mongoose.startSession();
  try {
    let adj;
    await session.withTransaction(async () => {
      adj = await FeeAdjustment.findOneAndUpdate(
        { _id: req.params.id, status: "pending", requestedBy: { $ne: req.user._id } },
        { status, reviewedBy: req.user._id, reviewedAt: new Date() },
        { new: true, session }
      );
      if (!adj) throw new Error("Already reviewed, or it is your own request");
      if (status === "approved") await applyToInvoices(adj, session);
      await appendBlock({
        action: `ADJUSTMENT_${status.toUpperCase()}`,
        payload: { adjustmentId: String(adj._id), type: adj.type, amount: adj.amount },
        actorName: req.user.fullName,
        session,
      });
    });
    await logAction({ actor: req.user, action: `ADJUSTMENT_${status.toUpperCase()}`, targetType: "FeeAdjustment", targetId: adj._id, req });
    res.json({ adjustment: adj });
  } catch (err) {
    res.status(400).json({ message: err.message });
  } finally {
    session.endSession();
  }
};

/** GET /api/fees/ledger-chain — verifies the whole chain */
export const getLedgerChain = async (req, res) => {
  const [blocks, head, payments] = await Promise.all([
    LedgerBlock.find().sort({ index: 1 }).lean(),
    LedgerHead.findById("fees").lean(),
    Payment.find().select("amount").lean(),
  ]);
  const amounts = new Map(payments.map((p) => [String(p._id), p.amount]));

  let problem = null;
  let prev = "";
  blocks.forEach((b, i) => {
    if (problem) return;
    if (b.index !== i + 1 || b.prevHash !== prev || hashBlock(b) !== b.hash) {
      problem = `Block ${b.index} does not match the chain`;
    } else if (b.action === "PAYMENT_RECORDED") {
      const data = JSON.parse(b.payload);
      if (amounts.get(data.paymentId) !== data.amount) problem = `Receipt ${data.receipt} was changed or removed`;
    }
    prev = b.hash;
  });
  if (!problem && (head?.hash || "") !== prev) problem = "The newest blocks are missing";

  res.json({ valid: !problem, problem, total: blocks.length, blocks: blocks.slice(-30).reverse() });
};
