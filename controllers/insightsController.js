// controllers/insightsController.js
import mongoose from "mongoose";
import Student from "../models/Student.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Attendance from "../models/Attendance.js";

const r1 = (n) => Math.round(n * 10) / 10;
const avg = (a) => r1(a.reduce((t, x) => t + x, 0) / a.length);

/** GET /api/students/:id/insights */
export const getStudentInsights = async (req, res) => {
  const { id } = req.params;
  const student = mongoose.isValidObjectId(id) && (await Student.findById(id).lean());
  if (!student) return res.status(404).json({ message: "Student not found" });

  const me = String(req.user._id);
  const allowed =
    req.user.role === "admin" ||
    String(student.user) === me ||
    (student.guardians || []).some((g) => String(g.user) === me);
  if (!allowed) return res.status(403).json({ message: "Not authorized" });

  const [attendance, approved] = await Promise.all([
    Attendance.aggregate([
      { $match: { date: { $gte: new Date(Date.now() - 365 * 864e5) }, "records.student": student._id } },
      { $unwind: "$records" },
      { $match: { "records.student": student._id } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: "$date", timezone: "Africa/Nairobi" } },
          days: { $sum: 1 },
          present: { $sum: { $cond: [{ $in: ["$records.status", ["present", "late"]] }, 1, 0] } },
        },
      },
      { $sort: { _id: 1 } },
    ]),
    Exam.find({ status: "approved" }).select("name term createdAt").sort({ createdAt: 1 }).lean(),
  ]);

  const mine = await Result.find({ student: student._id, exam: { $in: approved.map((e) => e._id) } })
    .populate("subject", "name")
    .lean();

  // compare against the class the student sat each exam in
  const pairs = [...new Map(mine.map((r) => [`${r.exam}${r.class}`, { exam: r.exam, class: r.class }])).values()];
  const others = pairs.length
    ? await Result.find({ $or: pairs }).select("exam subject totalPercentage").lean()
    : [];

  const scoresOf = (rows, examId, subjectId) =>
    rows
      .filter((r) => String(r.exam) === String(examId) && (!subjectId || String(r.subject) === String(subjectId)))
      .map((r) => r.totalPercentage);

  const sat = approved.filter((e) => mine.some((r) => String(r.exam) === String(e._id)));
  const latest = sat.at(-1);

  res.json({
    attendance: attendance.map((m) => ({
      month: new Date(`${m._id}-15`).toLocaleDateString("en-GB", { month: "short", year: "2-digit" }),
      pct: Math.round((m.present / m.days) * 100),
    })),
    trend: sat.map((e) => ({
      name: `${e.name} (${e.term})`,
      student: avg(scoresOf(mine, e._id)),
      classMean: avg(scoresOf(others, e._id)),
    })),
    latestExam: latest?.name || null,
    subjects: latest
      ? mine
          .filter((r) => String(r.exam) === String(latest._id) && r.subject)
          .map((r) => ({
            name: r.subject.name,
            student: r1(r.totalPercentage),
            classMean: avg(scoresOf(others, latest._id, r.subject._id)),
          }))
      : [],
  });
};
