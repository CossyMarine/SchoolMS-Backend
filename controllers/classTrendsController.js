import Teacher from "../models/Teacher.js";
import Student from "../models/Student.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import Attendance from "../models/Attendance.js";

const r1 = (n) => Math.round(n * 10) / 10;
const meanOf = async (match) => {
  const [row] = await Result.aggregate([
    { $match: match },
    { $group: { _id: null, mean: { $avg: "$totalPercentage" } } },
  ]);
  return row ? r1(row.mean) : null;
};

/** GET /api/teachers/my-class/trends */
export const getClassTrends = async (req, res) => {
  try {
    const own = (await Teacher.findOne({ user: req.user._id }))?.classTeacherOf;
    if (!own?.class) return res.status(403).json({ message: "You are not a class teacher" });

    const filter = { class: own.class, status: "active" };
    if (own.stream) filter.stream = own.stream;
    const ids = await Student.find(filter).distinct("_id");

    const exams = await Exam.find({ classes: own.class, status: "approved" }).sort({ createdAt: -1 }).limit(6).lean();
    const terms = await Promise.all(
      exams.reverse().map(async (e) => ({
        name: `${e.name} (${e.term})`,
        classMean: await meanOf({ exam: e._id, student: { $in: ids } }),
        schoolMean: await meanOf({ exam: e._id }),
      }))
    );

    const days = await Attendance.aggregate([
      { $match: { "records.student": { $in: ids } } },
      { $unwind: "$records" },
      { $match: { "records.student": { $in: ids } } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$date", timezone: "Africa/Nairobi" } },
          total: { $sum: 1 },
          present: { $sum: { $cond: [{ $in: ["$records.status", ["present", "late"]] }, 1, 0] } },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: 10 },
    ]);

    res.json({
      terms,
      attendance: days.reverse().map((d) => ({ date: d._id.slice(5), pct: Math.round((d.present / d.total) * 100) })),
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load class trends", error: err.message });
  }
};
