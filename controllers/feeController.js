// controllers/feeController.js
import mongoose from "mongoose";
import FeeInvoice from "../models/FeeInvoice.js";
import Payment from "../models/Payment.js";
import Student from "../models/Student.js";
import School from "../models/School.js";
import { generateReceiptNumber } from "../utils/receiptNumber.js";
import { allocateToOpenInvoices } from "../utils/allocatePayment.js";
import { applyCredit, creditOf, listCredit } from "../utils/feeCredit.js";
import { listPeriods, currentPeriod } from "../utils/feePlanner.js";
import { logAction } from "../models/AuditLog.js";

const PARENT_METHODS = ["mpesa", "cash", "bank", "cheque", "other"];
const MAX = 10_000_000;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const owedOn = (li) => Math.max(0, li.amountExpected - li.amountPaid);

async function loadPeriods() {
  const periods = listPeriods(await School.getConfig());
  const cur = currentPeriod(periods);
  const ord = new Map(periods.map((p) => [p.key, p.ordinal]));
  const isUpcoming = (i) => !!cur && ord.get(`${i.academicYear}|${i.term}`) > cur.ordinal;
  const upcoming = cur
    ? periods.filter((p) => p.ordinal > cur.ordinal).map((p) => ({ academicYear: p.year, term: p.term }))
    : [];
  return { periods, cur, isUpcoming, upcoming };
}

// GET /api/fees/student/:studentId
// School fees and separate extra charges are totalled apart.
export const getStudentStatement = async (req, res) => {
  try {
    const { studentId } = req.params;
    const [invoices, payments, { periods, cur, isUpcoming }, credit] = await Promise.all([
      FeeInvoice.find({ student: studentId }).select("-lineItems.opening.by").sort({ academicYear: 1, term: 1 }).lean(),
      Payment.find({ student: studentId, status: "completed" })
        .select("-requestId -recordedBy -creditLog.by -creditLog.byName")
        .sort({ createdAt: -1 }).lean(),
      loadPeriods(),
      creditOf(studentId),
    ]);

    const summary = {
      academicYear: cur?.year || null,
      yearBilled: 0, yearPaid: 0, yearBalance: 0,
      arrearsBF: 0, // unpaid fees from earlier years
      dueNow: 0, upcoming: 0, extrasDue: 0, credit,
    };
    const byTerm = new Map();
    const extras = [];
    const opening = [];

    for (const i of invoices) {
      const thisYear = i.academicYear === cur?.year;
      const later = isUpcoming(i);
      for (const li of i.lineItems) {
        const balance = owedOn(li);
        if (li.opening) opening.push({ academicYear: i.academicYear, term: i.term, item: li.name, ...li.opening });
        if (li.separate) {
          summary.extrasDue += balance;
          extras.push({
            feeId: li.feeTypeId, name: li.name, academicYear: i.academicYear, term: i.term,
            billed: li.amountExpected, paid: li.amountPaid, balance, upcoming: later,
          });
          continue;
        }
        summary[later ? "upcoming" : "dueNow"] += balance;
        if (thisYear) {
          summary.yearBilled += li.amountExpected;
          summary.yearPaid += li.amountPaid;
          summary.yearBalance += balance;
          const t = byTerm.get(i.term) || { term: i.term, billed: 0, paid: 0, balance: 0, upcoming: later };
          t.billed += li.amountExpected;
          t.paid += li.amountPaid;
          t.balance += balance;
          byTerm.set(i.term, t);
        } else if (cur && i.academicYear.localeCompare(cur.year, undefined, { numeric: true }) < 0) {
          summary.arrearsBF += balance;
        }
      }
    }

    const terms = periods
      .filter((p) => p.year === cur?.year && byTerm.has(p.term))
      .map((p) => {
        const t = byTerm.get(p.term);
        const status = t.balance === 0 ? "Paid" : t.paid > 0 ? "Part-paid" : t.upcoming ? "Upcoming" : "Due";
        return { ...t, status };
      });

    res.json({ invoices, payments, summary, terms, extras, opening });
  } catch (err) {
    res.status(500).json({ message: "Failed to load statement", error: err.message });
  }
};

// POST /api/fees/payments  { studentId, amount, method, feeId?, reference?, paymentDate?, requestId? }
// feeId = pay that separate extra charge. Without it the money goes to school fees.
export const recordPayment = async (req, res) => {
  const { studentId, method } = req.body;
  const feeId = req.body.feeId || undefined;
  const value = Number(req.body.amount);
  const ref = String(req.body.reference || "").trim().slice(0, 60) || undefined;
  const requestId = String(req.body.requestId || "").trim().slice(0, 64) || undefined;

  const replay = async () => {
    const old = requestId && (await Payment.findOne({ requestId }));
    if (!old) return false;
    if (String(old.student) !== studentId || old.amount !== value) {
      res.status(409).json({ message: "This request was already used for another payment" });
    } else {
      res.json({ payment: old, duplicate: true });
    }
    return true;
  };

  let session;
  try {
    if (!mongoose.isValidObjectId(studentId)) throw fail("Choose a student");
    if (feeId && !mongoose.isValidObjectId(feeId)) throw fail("Invalid charge");
    if (!Number.isInteger(value) || value <= 0 || value > MAX) throw fail("Enter a whole amount above 0");
    if (!PARENT_METHODS.includes(method)) throw fail("Invalid payment method");
    const when = req.body.paymentDate ? new Date(req.body.paymentDate) : new Date();
    if (Number.isNaN(when.getTime()) || when > Date.now() + 864e5) throw fail("Invalid payment date");
    if (!(await Student.exists({ _id: studentId }))) throw fail("Student not found", 404);
    if (await replay()) return;

    session = await mongoose.startSession();
    let payment;
    let remaining = 0;
    let oldCreditUsed = 0;

    await session.withTransaction(async () => {
      if (ref && (await Payment.exists({ student: studentId, reference: ref, status: "completed" }).session(session))) {
        throw fail("A payment with this reference already exists for this student", 409);
      }
      oldCreditUsed = await applyCredit({ studentId, actor: req.user, session });

      if (feeId) {
        const invs = await FeeInvoice.find({ student: studentId, "lineItems.feeTypeId": feeId }).session(session);
        const owed = invs
          .flatMap((i) => i.lineItems)
          .filter((li) => li.separate && String(li.feeTypeId) === String(feeId))
          .reduce((t, li) => t + owedOn(li), 0);
        if (!owed) throw fail("Nothing is owed on this charge");
        if (value > owed) throw fail(`Only KES ${owed.toLocaleString("en-KE")} is owed on this charge`);
      }

      const alloc = await allocateToOpenInvoices({ studentId, amount: value, feeId, session });
      remaining = alloc.remaining;

      const receiptNumber = await generateReceiptNumber();
      [payment] = await Payment.create(
        [{ receiptNumber, student: studentId, amount: value, method, reference: ref, requestId,
           paymentDate: when, allocations: alloc.allocations, recordedBy: req.user._id }],
        { session }
      );
    });

    const base = { actor: req.user, targetType: "Payment", targetId: payment._id, req };
    const details = { student: studentId, receiptNumber: payment.receiptNumber, amount: value, method, ...(feeId && { feeId }) };
    await logAction({ ...base, action: "FEE_PAYMENT_RECORDED", details: { ...details, carriedForward: remaining } });
    if (remaining > 0) await logAction({ ...base, action: "FEE_CREDIT_ADDED", details: { ...details, credit: remaining } });
    if (oldCreditUsed > 0) await logAction({ ...base, action: "FEE_CREDIT_APPLIED", details: { student: studentId, amount: oldCreditUsed } });

    res.status(201).json({ payment, unallocatedBalance: remaining, credit: await creditOf(studentId) });
  } catch (err) {
    if (err.code === 11000 && (await replay())) return;
    res.status(err.status || 500).json({
      message: err.status ? err.message : "Payment failed — no changes were saved",
    });
  } finally {
    session?.endSession();
  }
};

// POST /api/fees/payments/:id/reverse  { reason }
export const reversePayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const reason = String(req.body.reason || "").trim().slice(0, 300);
    if (!reason) throw fail("A reason is required to reverse a payment");

    let payment;
    await session.withTransaction(async () => {
      payment = await Payment.findById(req.params.id).session(session);
      if (!payment) throw fail("Payment not found", 404);
      if (payment.status === "reversed") throw fail("Payment already reversed");

      // includes anything its credit paid later
      for (const a of payment.allocations) {
        const invoice = await FeeInvoice.findById(a.invoice).session(session);
        const li = invoice?.lineItems.id(a.lineItemId);
        if (!li) continue;
        li.amountPaid = Math.max(0, li.amountPaid - a.amount);
        invoice.recalculate();
        await invoice.save({ session });
      }

      payment.status = "reversed";
      payment.reversal = { reversedBy: req.user._id, reversedAt: new Date(), reason };
      await payment.save({ session });
    });

    await logAction({
      actor: req.user, action: "FEE_PAYMENT_REVERSED", targetType: "Payment", targetId: payment._id, req,
      details: { student: payment.student, receiptNumber: payment.receiptNumber, amount: payment.amount, reason },
    });
    res.json({ message: "Payment reversed", payment });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.status ? err.message : "Reversal failed" });
  } finally {
    session.endSession();
  }
};

// GET /api/fees/credit — who has money carried forward
export const getCredits = async (req, res) => {
  try {
    const rows = await listCredit();
    const students = await Student.find({ _id: { $in: rows.map((r) => r._id) } })
      .select("admissionNumber firstName lastName").lean();
    const by = new Map(students.map((s) => [String(s._id), s]));
    res.json({
      credits: rows.map((r) => {
        const s = by.get(String(r._id));
        return {
          studentId: r._id, credit: r.credit,
          admissionNumber: s?.admissionNumber || "—",
          name: s ? `${s.firstName} ${s.lastName}` : "Deleted student",
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load credit", error: err.message });
  }
};

// POST /api/fees/credit/apply  { studentId? } — no studentId = everyone
export const applyCreditNow = async (req, res) => {
  try {
    const { studentId } = req.body || {};
    if (studentId && !mongoose.isValidObjectId(studentId)) throw fail("Invalid student");
    const rows = await listCredit({ studentId });
    let total = 0;
    let students = 0;
    const errors = [];

    for (const r of rows) {
      const session = await mongoose.startSession();
      try {
        let used = 0;
        await session.withTransaction(async () => {
          used = await applyCredit({ studentId: r._id, actor: req.user, session });
        });
        if (!used) continue;
        total += used;
        students++;
        await logAction({ actor: req.user, action: "FEE_CREDIT_APPLIED", targetType: "Student", targetId: r._id, details: { student: r._id, amount: used }, req });
      } catch (e) {
        errors.push(`${r._id}: ${e.message}`);
      } finally {
        session.endSession();
      }
    }
    res.json({ students, total, errors });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message });
  }
};

// GET /api/fees/summary-by-class?academicYear=&term=
// arrears = school fees already due. Separate extras and upcoming terms are not arrears.
export const getFeeSummaryByClass = async (req, res) => {
  try {
    const { academicYear, term } = req.query;
    const match = {};
    if (academicYear) match.academicYear = academicYear;
    if (term) match.term = term;

    const { upcoming } = await loadPeriods();
    const notDue = upcoming.length
      ? { $or: upcoming.map((u) => ({ $and: [{ $eq: ["$academicYear", u.academicYear] }, { $eq: ["$term", u.term] }] })) }
      : false;
    const isExtra = { $eq: ["$lineItems.separate", true] };

    const summary = await FeeInvoice.aggregate([
      { $match: match },
      { $unwind: "$lineItems" },
      { $lookup: { from: "students", localField: "student", foreignField: "_id", as: "studentDoc" } },
      { $unwind: "$studentDoc" },
      {
        $group: {
          _id: "$studentDoc.class",
          collected: { $sum: { $cond: [isExtra, 0, "$lineItems.amountPaid"] } },
          extrasCollected: { $sum: { $cond: [isExtra, "$lineItems.amountPaid", 0] } },
          arrears: {
            $sum: {
              $cond: [{ $or: [isExtra, notDue] }, 0, { $subtract: ["$lineItems.amountExpected", "$lineItems.amountPaid"] }],
            },
          },
        },
      },
      { $lookup: { from: "classes", localField: "_id", foreignField: "_id", as: "classDoc" } },
      { $unwind: "$classDoc" },
      { $project: { _id: 0, name: "$classDoc.name", order: "$classDoc.order", collected: 1, extrasCollected: 1, arrears: 1 } },
      { $sort: { order: 1 } },
    ]);

    res.json({ summary });
  } catch (err) {
    res.status(500).json({ message: "Failed to load summary", error: err.message });
  }
};

// GET /api/fees/arrears?classId=&academicYear=&term=
export const getArrears = async (req, res) => {
  try {
    const { classId, academicYear, term } = req.query;
    const match = { balance: { $gt: 0 } };
    if (academicYear) match.academicYear = academicYear;
    if (term) match.term = term;
    const { upcoming } = await loadPeriods();
    if (upcoming.length) match.$nor = upcoming;

    const studentMatch = { "s.status": "active" };
    if (classId) studentMatch["s.class"] = new mongoose.Types.ObjectId(classId);

    const arrears = await FeeInvoice.aggregate([
      { $match: match },
      { $unwind: "$lineItems" },
      { $match: { "lineItems.separate": { $ne: true } } },
      {
        $group: {
          _id: "$student",
          billed: { $sum: "$lineItems.amountExpected" },
          paid: { $sum: "$lineItems.amountPaid" },
          balance: { $sum: { $subtract: ["$lineItems.amountExpected", "$lineItems.amountPaid"] } },
        },
      },
      { $match: { balance: { $gt: 0 } } },
      { $lookup: { from: "students", localField: "_id", foreignField: "_id", as: "s" } },
      { $unwind: "$s" },
      { $match: studentMatch },
      { $lookup: { from: "classes", localField: "s.class", foreignField: "_id", as: "c" } },
      { $unwind: { path: "$c", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0, studentId: "$_id", admissionNumber: "$s.admissionNumber",
          name: { $concat: ["$s.firstName", " ", "$s.lastName"] },
          className: "$c.name", stream: "$s.stream", balance: 1, billed: 1, paid: 1,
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
