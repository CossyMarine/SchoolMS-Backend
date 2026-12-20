// controllers/feeController.js
import mongoose from "mongoose";
import FeeInvoice from "../models/FeeInvoice.js";
import Payment from "../models/Payment.js";
import Student from "../models/Student.js";
import School from "../models/School.js";
import { generateReceiptNumber } from "../utils/receiptNumber.js";
import { allocateToOpenInvoices } from "../utils/allocatePayment.js";
import { logAction } from "../models/AuditLog.js";

const PARENT_METHODS = ["mpesa", "cash", "bank", "cheque", "other"];

// POST /api/fees/generate-invoices  { classId, academicYear, term, feeTypeIds: [], amounts: { [feeTypeId]: number } }
// Creates/updates invoices for every active student in a class for the given term.
export const generateInvoicesForClass = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { classId, academicYear, term, feeTypeIds } = req.body;
    if (!classId || !academicYear || !term || !Array.isArray(feeTypeIds) || !feeTypeIds.length) {
      return res.status(400).json({ message: "Class, academic year, term and at least one fee type are required" });
    }

    const school = await School.getConfig();
    const feeTypes = school.feeTypes.filter((ft) => feeTypeIds.includes(String(ft._id)));
    if (!feeTypes.length) return res.status(400).json({ message: "No valid fee types selected" });

    const students = await Student.find({ class: classId, status: "active" });

    let created = 0;
    let updated = 0;

    await session.withTransaction(async () => {
      created = 0;
      updated = 0;
      for (const student of students) {
        let invoice = await FeeInvoice.findOne({ student: student._id, academicYear, term }).session(session);
        const isNew = !invoice;

        if (!invoice) {
          invoice = new FeeInvoice({ student: student._id, academicYear, term, lineItems: [] });
        }

        for (const ft of feeTypes) {
          const alreadyHas = invoice.lineItems.some((li) => String(li.feeTypeId) === String(ft._id));
          if (!alreadyHas) {
            invoice.lineItems.push({ feeTypeId: ft._id, name: ft.name, amountExpected: req.body.amounts?.[ft._id] || 0 });
          }
        }
        invoice.recalculate();
        await invoice.save({ session });
        isNew ? created++ : updated++;
      }
    });

    await logAction({
      actor: req.user,
      action: "INVOICES_GENERATED",
      targetType: "Class",
      targetId: classId,
      details: { academicYear, term, studentCount: students.length, created, updated },
      req,
    });
    res.json({ message: `Invoices processed for ${students.length} students (${created} new, ${updated} updated)` });
  } catch (err) {
    res.status(500).json({ message: "Failed to generate invoices", error: err.message });
  } finally {
    session.endSession();
  }
};

// GET /api/fees/student/:studentId — full statement across all terms (also used by the parent/student portal)
export const getStudentStatement = async (req, res) => {
  const invoices = await FeeInvoice.find({ student: req.params.studentId }).sort({ academicYear: 1, term: 1 });
  const payments = await Payment.find({ student: req.params.studentId, status: "completed" }).sort({ createdAt: -1 });
  res.json({ invoices, payments });
};

// POST /api/fees/payments  { studentId, amount, method, reference?, paymentDate? }
// Records a parent payment transactionally, allocated across open invoices (oldest first).
// Sponsor payments go through /fees/sponsors/:id/payments instead.
export const recordPayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { studentId, amount, method, reference, paymentDate } = req.body;
    const value = Number(amount);
    if (!studentId || !Number.isFinite(value) || value <= 0) {
      return res.status(400).json({ message: "Valid student and amount are required" });
    }
    if (!PARENT_METHODS.includes(method)) {
      return res.status(400).json({ message: "Invalid payment method" });
    }
    const when = paymentDate ? new Date(paymentDate) : new Date();
    if (Number.isNaN(when.getTime())) return res.status(400).json({ message: "Invalid payment date" });

    const ref = reference?.trim() || undefined;
    if (ref && (await Payment.exists({ student: studentId, reference: ref, status: "completed" }))) {
      return res.status(409).json({ message: "A payment with this reference already exists for this student" });
    }

    let payment;
    let remaining = 0;

    await session.withTransaction(async () => {
      const alloc = await allocateToOpenInvoices({ studentId, amount: value, session });
      remaining = alloc.remaining;

      const receiptNumber = await generateReceiptNumber();
      [payment] = await Payment.create(
        [
          {
            receiptNumber,
            student: studentId,
            amount: value,
            method,
            reference: ref,
            paymentDate: when,
            allocations: alloc.allocations,
            recordedBy: req.user._id,
          },
        ],
        { session }
      );
    });

    await logAction({
      actor: req.user,
      action: "FEE_PAYMENT_RECORDED",
      targetType: "Payment",
      targetId: payment._id,
      details: { receiptNumber: payment.receiptNumber, amount: value, method, unallocated: remaining },
      req,
    });

    res.status(201).json({
      payment,
      unallocatedBalance: remaining, // e.g. student overpaid — no open invoice to apply it to yet
    });
  } catch (err) {
    res.status(500).json({ message: "Payment failed — no changes were saved", error: err.message });
  } finally {
    session.endSession();
  }
};

// POST /api/fees/payments/:id/reverse  { reason }
// Never deletes — reverses the allocation and marks the payment, preserving full audit trail.
export const reversePayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { reason } = req.body;
    if (!reason?.trim()) return res.status(400).json({ message: "A reason is required to reverse a payment" });

    let payment;
    await session.withTransaction(async () => {
      payment = await Payment.findById(req.params.id).session(session);
      if (!payment) throw new Error("Payment not found");
      if (payment.status === "reversed") throw new Error("Payment already reversed");

      for (const alloc of payment.allocations) {
        const invoice = await FeeInvoice.findById(alloc.invoice).session(session);
        if (!invoice) continue;
        const li = invoice.lineItems.id(alloc.lineItemId);
        if (li) li.amountPaid -= alloc.amount;
        invoice.recalculate();
        await invoice.save({ session });
      }

      payment.status = "reversed";
      payment.reversal = { reversedBy: req.user._id, reversedAt: new Date(), reason: reason.trim() };
      await payment.save({ session });
    });

    await logAction({
      actor: req.user,
      action: "FEE_PAYMENT_REVERSED",
      targetType: "Payment",
      targetId: payment._id,
      details: { receiptNumber: payment.receiptNumber, reason },
      req,
    });

    res.json({ message: "Payment reversed", payment });
  } catch (err) {
    res.status(400).json({ message: err.message });
  } finally {
    session.endSession();
  }
};

// GET /api/fees/summary-by-class?academicYear=&term=
// Real aggregation instead of N client-side calls — one query, grouped server-side.
export const getFeeSummaryByClass = async (req, res) => {
  const { academicYear, term } = req.query;
  const match = {};
  if (academicYear) match.academicYear = academicYear;
  if (term) match.term = term;

  const summary = await FeeInvoice.aggregate([
    { $match: match },
    { $lookup: { from: "students", localField: "student", foreignField: "_id", as: "studentDoc" } },
    { $unwind: "$studentDoc" },
    { $group: { _id: "$studentDoc.class", collected: { $sum: "$totalPaid" }, arrears: { $sum: "$balance" } } },
    { $lookup: { from: "classes", localField: "_id", foreignField: "_id", as: "classDoc" } },
    { $unwind: "$classDoc" },
    { $project: { _id: 0, name: "$classDoc.name", order: "$classDoc.order", collected: 1, arrears: 1 } },
    { $sort: { order: 1 } },
  ]);

  res.json({ summary });
};

// GET /api/fees/arrears?classId=&academicYear=&term=
// Students with an outstanding balance, largest first.
export const getArrears = async (req, res) => {
  try {
    const { classId, academicYear, term } = req.query;
    const match = { balance: { $gt: 0 } };
    if (academicYear) match.academicYear = academicYear;
    if (term) match.term = term;

    const studentMatch = { "s.status": "active" };
    if (classId) studentMatch["s.class"] = new mongoose.Types.ObjectId(classId);

    const arrears = await FeeInvoice.aggregate([
      { $match: match },
      {
        $group: {
          _id: "$student",
          balance: { $sum: "$balance" },
          billed: { $sum: "$totalExpected" },
          paid: { $sum: "$totalPaid" },
        },
      },
      { $lookup: { from: "students", localField: "_id", foreignField: "_id", as: "s" } },
      { $unwind: "$s" },
      { $match: studentMatch },
      { $lookup: { from: "classes", localField: "s.class", foreignField: "_id", as: "c" } },
      { $unwind: { path: "$c", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          studentId: "$_id",
          admissionNumber: "$s.admissionNumber",
          name: { $concat: ["$s.firstName", " ", "$s.lastName"] },
          className: "$c.name",
          stream: "$s.stream",
          balance: 1,
          billed: 1,
          paid: 1,
        },
      },
      { $sort: { balance: -1 } },
      { $limit: 300 },
    ]);

    res.json({ arrears });
  } catch (err) {
    res.status(500).json({ message: "Failed to load arrears", error: err.message });
  }
};
