import mongoose from "mongoose";
import Student from "../models/Student.js";
import School from "../models/School.js";
import FeeInvoice from "../models/FeeInvoice.js";
import Attendance from "../models/Attendance.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import { gradeOf, idOf } from "../utils/results.js";

const ATT_WINDOW_DAYS = 90;
const r1 = (n) => Math.round(n * 10) / 10;

// GET /api/students/:id/profile — everything the admin "view student" modal shows
export const getStudentProfile = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid student" });

    const student = await Student.findById(id)
      .populate("class", "name level streams")
      .populate("dorm", "name genderRestriction")
      .populate("classHistory.class", "name")
      .lean();
    if (!student) return res.status(404).json({ message: "Student not found" });

    const school = await School.getConfig();
    const year = school.academicYears.find((y) => y.isCurrent)?.year || null;
    const since = new Date(Date.now() - ATT_WINDOW_DAYS * 864e5);

    const [invoices, attRows, approvedExams] = await Promise.all([
      FeeInvoice.find({ student: student._id })
        .sort({ academicYear: -1, term: 1 })
        .select("academicYear term totalExpected totalPaid balance status")
        .lean(),
      Attendance.aggregate([
        { $match: { "records.student": student._id, date: { $gte: since } } },
        { $unwind: "$records" },
        { $match: { "records.student": student._id } },
        {
          $group: {
            _id: null,
            days: { $sum: 1 },
            present: { $sum: { $cond: [{ $in: ["$records.status", ["present", "late"]] }, 1, 0] } },
          },
        },
      ]),
      Exam.find({ status: "approved" })
        .select("name term academicYear gradings")
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    // fees — current year headline + full invoice list
    const yearInvoices = year ? invoices.filter((i) => i.academicYear === year) : invoices;
    const billed = yearInvoices.reduce((a, i) => a + (i.totalExpected || 0), 0);
    const paid = yearInvoices.reduce((a, i) => a + (i.totalPaid || 0), 0);
    const att = attRows[0];

    // academics — only approved exams count
    const perExam = approvedExams.length
      ? await Result.aggregate([
          { $match: { student: student._id, exam: { $in: approvedExams.map((e) => e._id) } } },
          {
            $group: {
              _id: "$exam",
              class: { $first: "$class" },
              mean: { $avg: "$totalPercentage" },
              subjects: { $sum: 1 },
            },
          },
        ])
      : [];
    const byExam = new Map(perExam.map((r) => [idOf(r._id), r]));
    const sat = approvedExams.filter((e) => byExam.has(idOf(e))); // newest first

    const exams = sat.map((e) => {
      const row = byExam.get(idOf(e));
      return {
        id: idOf(e),
        name: e.name,
        term: e.term,
        academicYear: e.academicYear,
        mean: r1(row.mean),
        grade: gradeOf(e, row.class, row.mean, school.gradingSystem).grade,
        subjects: row.subjects,
      };
    });

    const count = perExam.reduce((a, r) => a + r.subjects, 0);
    const overall = count ? perExam.reduce((a, r) => a + r.mean * r.subjects, 0) / count : null;
    // the overall grade follows the latest exam's policy
    const latest = sat[0];

    res.json({
      student,
      fees: {
        academicYear: year,
        billed,
        paid,
        balance: Math.max(0, billed - paid),
        hasInvoice: yearInvoices.length > 0,
        invoices,
      },
      attendance: {
        windowDays: ATT_WINDOW_DAYS,
        days: att?.days || 0,
        present: att?.present || 0,
        pct: att?.days ? Math.round((att.present / att.days) * 100) : null,
      },
      academics: {
        mean: overall === null ? null : r1(overall),
        grade: latest
          ? gradeOf(latest, byExam.get(idOf(latest)).class, overall, school.gradingSystem).grade
          : null,
        exams,
      },
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load student profile", error: err.message });
  }
};
