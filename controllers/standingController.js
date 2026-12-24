import mongoose from "mongoose";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import School from "../models/School.js";
import { standings } from "../utils/results.js";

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
      .populate("user", "fullName").lean();
    const lead =
      teachers.find((t) => t.classTeacherOf.stream === student.stream) ||
      teachers.find((t) => !t.classTeacherOf.stream);

    const sat = await Result.distinct("exam", { student: student._id });
    const exam = await Exam.findOne({ _id: { $in: sat }, status: "approved" }).sort({ createdAt: -1 }).lean();

    let mine = null;
    if (exam) {
      const own = await Result.findOne({ exam: exam._id, student: student._id }).select("class").lean();
      const school = await School.getConfig();
      const { rows } = await standings(exam, own.class, school.gradingSystem);
      mine = rows.find((r) => r.id === id);
    }

    res.json({
      classTeacher: lead?.user?.fullName || null,
      position: mine?.streamRank ?? null,
      size: mine?.streamRank ? mine.streamSize : null,
      exam: exam?.name || null,
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load class standing", error: err.message });
  }
};
