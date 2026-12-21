// controllers/classTeacherController.js
import Teacher from "../models/Teacher.js";
import Student from "../models/Student.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import ReportRemark from "../models/ReportRemark.js";
import Attendance from "../models/Attendance.js";
import FeeInvoice from "../models/FeeInvoice.js";

const r1 = (n) => Math.round(n * 10) / 10;

/** GET /api/teachers/my-class?examId= */
export const getMyClass = async (req, res) => {
  const teacher = await Teacher.findOne({ user: req.user._id }).populate("classTeacherOf.class", "name");
  const own = teacher?.classTeacherOf;
  if (!own?.class) return res.status(403).json({ message: "You are not a class teacher" });

  const filter = { class: own.class._id, status: "active" };
  if (own.stream) filter.stream = own.stream;

  const [students, exams] = await Promise.all([
    Student.find(filter).select("firstName lastName admissionNumber").sort({ firstName: 1 }).lean(),
    Exam.find({ classes: own.class._id }).select("name term status").sort({ createdAt: -1 }).lean(),
  ]);
  const exam = exams.find((e) => String(e._id) === String(req.query.examId)) || exams[0] || null;
  const ids = students.map((s) => s._id);

  const [results, remarks, attendance, fees] = await Promise.all([
    exam
      ? Result.find({ exam: exam._id, student: { $in: ids } }).populate("subject", "name").lean()
      : [],
    exam ? ReportRemark.find({ exam: exam._id, student: { $in: ids } }).lean() : [],
    Attendance.aggregate([
      { $match: { date: { $gte: new Date(Date.now() - 90 * 864e5) }, "records.student": { $in: ids } } },
      { $unwind: "$records" },
      { $match: { "records.student": { $in: ids } } },
      {
        $group: {
          _id: "$records.student",
          days: { $sum: 1 },
          present: { $sum: { $cond: [{ $in: ["$records.status", ["present", "late"]] }, 1, 0] } },
        },
      },
    ]),
    FeeInvoice.aggregate([
      { $match: { student: { $in: ids } } },
      { $group: { _id: "$student", balance: { $sum: "$balance" } } },
    ]),
  ]);

  const subjects = new Map();
  const marks = new Map();
  for (const r of results) {
    if (!r.subject) continue;
    subjects.set(String(r.subject._id), r.subject.name);
    const key = String(r.student);
    marks.set(key, { ...marks.get(key), [r.subject._id]: r.totalPercentage });
  }

  const remarkBy = new Map(remarks.map((r) => [String(r.student), r.remark]));
  const attBy = new Map(attendance.map((a) => [String(a._id), Math.round((a.present / a.days) * 100)]));
  const feeBy = new Map(fees.map((f) => [String(f._id), f.balance]));

  const rows = students.map((s) => {
    const id = String(s._id);
    const scores = marks.get(id) || {};
    const values = Object.values(scores);
    return {
      id,
      admissionNumber: s.admissionNumber,
      name: `${s.firstName} ${s.lastName}`,
      scores,
      mean: values.length ? r1(values.reduce((a, b) => a + b, 0) / values.length) : null,
      attendance: attBy.get(id) ?? null,
      balance: Math.max(0, feeBy.get(id) || 0),
      remark: remarkBy.get(id) || "",
    };
  });

  // equal means share a position
  for (const row of rows) {
    row.position = row.mean === null ? null : 1 + rows.filter((o) => o.mean > row.mean).length;
  }

  res.json({
    classId: own.class._id,
    className: `${own.class.name} ${own.stream || ""}`.trim(),
    exams,
    exam,
    subjects: [...subjects].map(([id, name]) => ({ id, name })),
    students: rows,
  });
};
