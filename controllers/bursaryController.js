// controllers/bursaryController.js — one bursary shared across one or more students
import mongoose from "mongoose";
import Student from "../models/Student.js";
import Payment from "../models/Payment.js";
import { logAction } from "../models/AuditLog.js";
import { allocateToOpenInvoices } from "../utils/allocatePayment.js";
import { applyCredit } from "../utils/feeCredit.js";
import { generateReceiptNumber } from "../utils/receiptNumber.js";

// POST /api/fees/bursaries  { total, source?, reference?, paymentDate?, rows: [{ studentId, amount }] }
export const recordBursary = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { type = "bursary", total, source, reference, paymentDate, rows } = req.body;
    if (type !== "bursary") throw new Error("Invalid award type");
    if (!Array.isArray(rows) || !rows.length || rows.length > 200) throw new Error("Pick between 1 and 200 students");
    if (new Set(rows.map((r) => r.studentId)).size !== rows.length) throw new Error("A student appears twice");
    if (rows.some((r) => !mongoose.isValidObjectId(r.studentId) || !Number.isInteger(Number(r.amount)) || !(Number(r.amount) > 0) || Number(r.amount) > 10_000_000)) {
      throw new Error("Every student needs a whole amount above 0");
    }
    const sum = rows.reduce((t, r) => t + Number(r.amount), 0);
    if (sum !== Number(total)) throw new Error(`Student amounts add up to ${sum}, not the cheque total ${total}`);
    const when = paymentDate ? new Date(paymentDate) : new Date();
    if (Number.isNaN(when.getTime()) || when > Date.now() + 864e5) throw new Error("Invalid payment date");

    const from = String(source || "").trim().slice(0, 80) || undefined;
    const no = String(reference || "").trim().slice(0, 60) || undefined;
    const ref = [from, no].filter(Boolean).join(" · ") || undefined;
    let done = [];

    await session.withTransaction(async () => {
      done = []; // the transaction may retry
      for (const r of rows) {
        const student = await Student.findById(r.studentId).select("firstName lastName").session(session);
        if (!student) throw new Error("Student not found");
        if (no && (await Payment.exists({ student: student._id, reference: ref, status: "completed" }).session(session))) {
          throw new Error(`This reference is already recorded for ${student.firstName} ${student.lastName}`);
        }
        const amount = Number(r.amount);
        await applyCredit({ studentId: student._id, actor: req.user, session });
        const { allocations, remaining } = await allocateToOpenInvoices({ studentId: student._id, amount, session });
        const receiptNumber = await generateReceiptNumber();
        const [payment] = await Payment.create(
          [{ receiptNumber, student: student._id, amount, method: type, bursarySource: from, reference: ref, paymentDate: when, allocations, recordedBy: req.user._id }],
          { session }
        );
        done.push({ student: student._id, paymentId: payment._id, receiptNumber, amount, credit: remaining });
      }
    });

    await logAction({ actor: req.user, action: "BURSARY_RECORDED", targetType: "Payment", details: { type, source: from, chequeNo: no, total: sum, rows: done }, req });
    for (const d of done.filter((x) => x.credit > 0)) {
      await logAction({ actor: req.user, action: "FEE_CREDIT_ADDED", targetType: "Payment", targetId: d.paymentId, details: d, req });
    }
    res.status(201).json({ total: sum, students: rows.length, receipts: done.map((d) => d.receiptNumber) });
  } catch (err) {
    res.status(400).json({ message: err.message || "The award was not saved" });
  } finally {
    session.endSession();
  }
};
