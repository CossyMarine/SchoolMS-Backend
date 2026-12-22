import mongoose from "mongoose";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";

/** GET /api/students/:id/standing */
export const getStudentStanding = async (req, res) => {
  try {
    const { id } = req.params;
    const student = mongoose.isValidObjectId(id) && (await Student.findById(id).lean());
    if (!student) return res.status(404).json({ message: "Student not found" });

    const me = String(req.user._id);
    const allowed =
      req.user.role === "admin" ||
      String(student.user) === me ||
      (student.guardians || []).some((g) => String(g.user) === me);
    if (!allowed) return res.status(403).json({ message: "Not authorized" });

    const teachers = await Teacher.find({ "classTeacherOf.class": student.class })
      .populate("user", "fullName")
      .lean();
    const lead =
      teachers.find((t) => t.classTeacherOf.stream === student.stream) ||
      teachers.find((t) => !t.classTeacherOf.stream);

    // latest approved exam this student sat
    const sat = await Result.distinct("exam", { student: student._id });
    const exam = await Exam.findOne({ _id: { $in: sat }, status: "approved" }).sort({ createdAt: -1 }).lean();

    let position = null;
    let size = null;
    if (exam) {
      const own = await Result.findOne({ exam: exam._id, student: student._id }).select("class").lean();
      const rows = await Result.find({ exam: exam._id, class: own.class }).select("student totalPercentage").lean();
      const peers = await Student.find({
        _id: { $in: rows.map((r) => r.student) },
        stream: student.stream,
      }).distinct("_id");
      const inStream = new Set(peers.map(String));

      const totals = new Map();
      for (const r of rows) {
        const key = String(r.student);
        if (!inStream.has(key)) continue;
        const t = totals.get(key) || { sum: 0, n: 0 };
        totals.set(key, { sum: t.sum + r.totalPercentage, n: t.n + 1 });
      }
      const mine = totals.get(String(student._id));
      if (mine) {
        const myMean = mine.sum / mine.n;
        position = 1 + [...totals.values()].filter((t) => t.sum / t.n > myMean + 1e-9).length;
        size = totals.size;
      }
    }

    res.json({ classTeacher: lead?.user?.fullName || null, position, size, exam: exam?.name || null });
  } catch (err) {
    res.status(500).json({ message: "Failed to load class standing", error: err.message });
  }
};
