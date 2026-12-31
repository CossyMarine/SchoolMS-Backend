// controllers/classTeacherController.js
import Teacher from "../models/Teacher.js";
import Student from "../models/Student.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import ReportRemark from "../models/ReportRemark.js";
import Attendance from "../models/Attendance.js";
import { dueByStudent } from "../utils/feeDue.js";
import { standings } from "../utils/results.js";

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
    dueByStudent(ids), // school fees due now, including earlier years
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

  const full = exam ? await Exam.findById(exam._id).lean() : null;
  const ranked = full ? (await standings(full, own.class._id)).rows : [];
  const standing = new Map(ranked.map((r) => [r.id, r]));

  const rows = students.map((s) => {
    const id = String(s._id);
    const st = standing.get(id);
    return {
      id,
      admissionNumber: s.admissionNumber,
      name: `${s.firstName} ${s.lastName}`,
      scores: marks.get(id) || {},
      mean: st?.mean ?? null,
      grade: st?.grade ?? null,
      passed: st?.passed ?? null,
      suggestedRemark: st?.suggestedRemark || "",
      position: (own.stream ? st?.streamRank : st?.rank) ?? null,
      attendance: attBy.get(id) ?? null,
      balance: fees.get(id)?.totalDue || 0,
      remark: remarkBy.get(id) || "",
    };
  });

  res.json({
    classId: own.class._id,
    className: `${own.class.name} ${own.stream || ""}`.trim(),
    exams,
    exam,
    subjects: [...subjects].map(([id, name]) => ({ id, name })),
    students: rows,
  });
};
