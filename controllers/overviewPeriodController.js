import mongoose from "mongoose";
import Student from "../models/Student.js";
import Class from "../models/Class.js";
import School from "../models/School.js";
import Subject from "../models/Subject.js";
import FeeInvoice from "../models/FeeInvoice.js";
import Payment from "../models/Payment.js";
import Attendance from "../models/Attendance.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import { feeContext } from "../utils/feeDue.js";

const TZ = "+03:00";
const TERMS = { t1: 0, t2: 1, t3: 2 };
const sum = (a, f) => a.reduce((t, x) => t + (f(x) || 0), 0);
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
const day = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
const start = (d) => new Date(`${d}T00:00:00.000${TZ}`);
const end = (d) => new Date(`${d}T23:59:59.999${TZ}`);

export const getOverviewPeriod = async (req, res) => {
  try {
    const { classId, period = "year", from, to } = req.query;
    if (classId && !mongoose.isValidObjectId(classId)) {
      return res.status(400).json({ message: "Invalid class" });
    }

    const school = await School.getConfig();
    const year = school.academicYears.find((y) => y.isCurrent);
    const terms = [...(year?.terms || [])].sort((a, b) => (a.startDate || 0) - (b.startDate || 0));
    const term = period in TERMS ? terms[TERMS[period]] : null;
    if (period in TERMS && !term) {
      return res.status(400).json({ message: "That term is not set up in the academic calendar" });
    }

    const today = day(Date.now());
    const calendarYear = year?.year?.match(/\d{4}/)?.[0] || today.slice(0, 4);
    let range;
    if (period === "today") range = [start(today), end(today)];
    else if (period === "custom") {
      range = [start(from), end(to)];
      if (Number.isNaN(+range[0]) || Number.isNaN(+range[1]) || range[0] > range[1]) {
        return res.status(400).json({ message: "Choose a valid date range" });
      }
    } else if (term) {
      if (!term.startDate || !term.endDate) {
        return res.status(400).json({ message: `${term.name} has no start and end dates` });
      }
      range = [start(day(term.startDate)), end(day(term.endDate))];
    } else {
      range = [
        terms[0]?.startDate ? start(day(terms[0].startDate)) : start(`${calendarYear}-01-01`),
        end(today),
      ];
    }
    const between = { $gte: range[0], $lte: range[1] };
    const byDate = period === "today" || period === "custom";
    const yearFilter = year ? { academicYear: year.year } : {};
    const termFilter = term ? { term: term.name } : {};

    const [students, classes, exams] = await Promise.all([
      Student.find({ status: "active", ...(classId ? { class: classId } : {}) })
        .select("firstName lastName class stream admissionDate").lean(),
      Class.find(classId ? { _id: classId } : {}).sort({ order: 1, name: 1 }).lean(),
      Exam.find({ status: "approved", ...yearFilter, ...termFilter }).select("_id").lean(),
    ]);
    const ids = students.map((s) => s._id);
    const studentBy = new Map(students.map((s) => [String(s._id), s]));
    const className = new Map(classes.map((c) => [String(c._id), c.name]));

    const [bills, ctx, payments, attendance, subjectMeans] = await Promise.all([
      FeeInvoice.find({ student: { $in: ids }, ...yearFilter, ...termFilter })
        .select("student academicYear term lineItems.amountExpected lineItems.amountPaid lineItems.separate").lean(),
      feeContext(),
      Payment.find({ student: { $in: ids }, paymentDate: between })
        .select("receiptNumber student amount status paymentDate")
        .sort({ paymentDate: -1 }).lean(),
      Attendance.aggregate([
        { $match: { date: between } },
        { $unwind: "$records" },
        { $match: { "records.student": { $in: ids } } },
        {
          $group: {
            _id: "$date",
            total: { $sum: 1 },
            present: { $sum: { $cond: [{ $in: ["$records.status", ["present", "late"]] }, 1, 0] } },
          },
        },
      ]),
      Result.aggregate([
        {
          $match: {
            exam: { $in: exams.map((e) => e._id) },
            ...(classId ? { class: new mongoose.Types.ObjectId(classId) } : {}),
          },
        },
        { $group: { _id: "$subject", mean: { $avg: "$totalPercentage" } } },
      ]),
    ]);

    const subjects = await Subject.find({ _id: { $in: subjectMeans.map((s) => s._id) } }).select("name").lean();
    const subjectName = new Map(subjects.map((s) => [String(s._id), s.name]));

    // school fees only; a term counts as owed once it has started
    const invoices = bills.map((i) => {
      const lines = i.lineItems.filter((li) => !li.separate);
      const expected = sum(lines, (li) => li.amountExpected);
      const paid = sum(lines, (li) => li.amountPaid);
      const due = !ctx.isUpcoming(i);
      return {
        student: i.student,
        paid,
        billed: due ? expected : 0,
        duePaid: due ? paid : 0,
        balance: due ? Math.max(0, expected - paid) : 0,
      };
    });

    const completed = payments.filter((p) => p.status === "completed");
    const billed = sum(invoices, (i) => i.billed);
    const arrears = sum(invoices, (i) => i.balance);
    const collected = byDate ? sum(completed, (p) => p.amount) : sum(invoices, (i) => i.paid);
    const classOf = (studentId) => String(studentBy.get(String(studentId))?.class);

    const classFees = classes.map((c) => {
      const mine = (x) => classOf(x.student) === String(c._id);
      const inv = invoices.filter(mine);
      return {
        name: c.name,
        collected: byDate ? sum(completed.filter(mine), (p) => p.amount) : sum(inv, (i) => i.paid),
        arrears: sum(inv, (i) => i.balance),
      };
    });

    const marked = sum(attendance, (a) => a.total);
    const present = sum(attendance, (a) => a.present);

    res.json({
      students: students.length,
      admitted: students.filter((s) => s.admissionDate >= range[0] && s.admissionDate <= range[1]).length,
      billed,
      collected,
      arrears,
      collectionRate: byDate ? null : pct(sum(invoices, (i) => i.duePaid), billed),
      owing: new Set(invoices.filter((i) => i.balance > 0).map((i) => String(i.student))).size,
      attendance: pct(present, marked),
      absentPerDay: attendance.length ? Math.round((marked - present) / attendance.length) : null,
      subjects: subjectMeans
        .map((s) => ({ name: subjectName.get(String(s._id)) || "Subject", mean: Math.round(s.mean * 10) / 10 }))
        .sort((a, b) => b.mean - a.mean),
      classFees,
      receipts: payments.slice(0, 500).map((p) => {
        const s = studentBy.get(String(p.student));
        return {
          id: p._id,
          studentId: p.student,
          receipt: p.receiptNumber,
          student: s ? `${s.firstName} ${s.lastName}` : "—",
          className: s ? `${className.get(String(s.class)) || ""} ${s.stream || ""}`.trim() : "—",
          amount: p.amount,
          status: p.status,
          date: day(p.paymentDate),
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load period summary", error: err.message });
  }
};
