// controllers/studentRecordController.js
import mongoose from "mongoose";
import Student from "../models/Student.js";
import StudentRecord from "../models/StudentRecord.js";
import BookIssue from "../models/BookIssue.js";
import "../models/Book.js";
import Payment from "../models/Payment.js";
import Result from "../models/Result.js";
import Exam from "../models/Exam.js";
import Teacher from "../models/Teacher.js";
import "../models/User.js";
import { logAction } from "../models/AuditLog.js";
import { closeExited } from "../utils/closeExited.js";

const bad = (message, status = 400) => ({ status, message });
const text = (v) => String(v ?? "").trim();
const today = () => new Date(new Date().toISOString().slice(0, 10));
const day = (v, label) => {
  const d = new Date(`${text(v)}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text(v)) throw bad(`${label} is not a valid date`);
  return d;
};
const handle = (fn) => async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw bad("Invalid student");
    const student = await Student.findById(req.params.id);
    if (!student) throw bad("Student not found", 404);
    await fn(req, res, student);
  } catch (err) {
    res.status(err.status || 500).json({ message: err.status ? err.message : "Request failed" });
  }
};
const audit = (req, action, student, details) =>
  logAction({ actor: req.user, action, targetType: "Student", targetId: student._id, details, req });

// lifts suspensions whose last day has passed
export const closeExpired = async (req, res, next) => {
  try {
    const due = await StudentRecord.find({ type: "suspension", liftedAt: null, endDate: { $lt: today() } });
    if (due.length) {
      await Student.updateMany({ _id: { $in: due.map((r) => r.student) }, status: "suspended" }, { status: "active" });
      await StudentRecord.updateMany(
        { _id: { $in: due.map((r) => r._id) } },
        { liftedAt: new Date(), liftNote: "Suspension period ended" }
      );
    }
    next();
  } catch (err) {
    next(err);
  }
};

export const suspend = handle(async (req, res, student) => {
  if (student.status !== "active") throw bad("Only an active learner can be suspended");
  const reason = text(req.body.reason);
  if (!reason) throw bad("Give the reason for suspension");
  const startDate = day(req.body.startDate, "Start date");
  if (startDate > today()) throw bad("Start date cannot be in the future");
  const endDate = req.body.endDate ? day(req.body.endDate, "End date") : undefined;
  if (endDate && (endDate < startDate || endDate < today())) throw bad("End date has already passed");

  student.status = "suspended";
  await student.save();
  const record = await StudentRecord.create({
    student: student._id, type: "suspension", reason, startDate, endDate, createdBy: req.user._id,
  });
  await audit(req, "STUDENT_SUSPENDED", student, { startDate, endDate });
  res.status(201).json({ record });
});

export const reinstate = handle(async (req, res, student) => {
  if (student.status !== "suspended") throw bad("This learner is not suspended");
  student.status = "active";
  await student.save();
  await StudentRecord.updateMany(
    { student: student._id, type: "suspension", liftedAt: null },
    { liftedAt: new Date(), liftedBy: req.user._id, liftNote: text(req.body.note) }
  );
  await audit(req, "STUDENT_REINSTATED", student);
  res.json({ student });
});

export const transferOut = handle(async (req, res, student) => {
  if (!["active", "suspended"].includes(student.status)) throw bad("This learner has already left");
  const reason = text(req.body.reason);
  if (!reason) throw bad("Give the reason for transfer");
  const startDate = day(req.body.date, "Transfer date");
  if (startDate > today()) throw bad("Transfer date cannot be in the future");

  student.status = "transferred";
  student.dorm = null; // frees the bed
  await student.save();
  await StudentRecord.updateMany(
    { student: student._id, type: "suspension", liftedAt: null },
    { liftedAt: new Date(), liftedBy: req.user._id, liftNote: "Transferred out" }
  );
  const record = await StudentRecord.create({
    student: student._id, type: "transfer_out", reason, startDate,
    destination: text(req.body.school), letterNo: text(req.body.letterNo), createdBy: req.user._id,
  });
  await closeExited(req.user);
  await audit(req, "STUDENT_TRANSFERRED_OUT", student, { startDate });
  res.status(201).json({ record });
});

async function examHistory(student) {
  const exams = await Exam.find({ status: "approved" }).select("name term academicYear").sort({ createdAt: -1 }).lean();
  const mine = await Result.aggregate([
    { $match: { student: student._id, exam: { $in: exams.map((e) => e._id) } } },
    { $group: { _id: "$exam", class: { $first: "$class" }, mean: { $avg: "$totalPercentage" } } },
  ]);
  const byExam = new Map(mine.map((r) => [String(r._id), r]));

  return Promise.all(
    exams.filter((e) => byExam.has(String(e._id))).map(async (e) => {
      const own = byExam.get(String(e._id));
      const all = await Result.aggregate([
        { $match: { exam: e._id, class: own.class } },
        { $group: { _id: "$student", mean: { $avg: "$totalPercentage" } } },
      ]);
      return {
        id: e._id, name: e.name, term: e.term, academicYear: e.academicYear,
        mean: Math.round(own.mean * 10) / 10,
        position: 1 + all.filter((r) => r.mean > own.mean).length,
        outOf: all.length,
      };
    })
  );
}

async function classTeacherOf(student) {
  const find = (stream) =>
    Teacher.findOne({ "classTeacherOf.class": student.class, "classTeacherOf.stream": stream })
      .populate("user", "fullName phone email");
  const t = (student.stream && (await find(student.stream))) || (await find({ $in: [null, ""] }));
  return t?.user ? { name: t.user.fullName, phone: t.user.phone, email: t.user.email } : null;
}

// GET /api/students/:id/history — everything /profile does not already return
export const getHistory = handle(async (req, res, student) => {
  await student.populate([
    { path: "user", select: "fullName phone email lastLoginAt" },
    { path: "guardians.user", select: "phone email lastLoginAt" },
  ]);
  const [records, books, payments, exams, classTeacher] = await Promise.all([
    StudentRecord.find({ student: student._id }).sort({ startDate: -1 }).populate("createdBy liftedBy", "fullName").lean(),
    BookIssue.find({ borrowerType: "student", borrower: student._id }).sort({ issuedDate: -1 }).populate("book", "title author").lean(),
    Payment.find({ student: student._id }).sort({ paymentDate: -1 })
      .select("receiptNumber amount method reference paymentDate status reversal.reason").lean(),
    examHistory(student),
    classTeacherOf(student),
  ]);
  res.json({
    login: student.user,
    guardianLogins: student.guardians.map((g) => ({ guardianId: g._id, account: g.user || null })),
    records, books, payments, exams, classTeacher,
  });
});
