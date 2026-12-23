import mongoose from "mongoose";
import Teacher from "../models/Teacher.js";
import Student from "../models/Student.js";

const same = (a, b) => String(a) === String(b);
const deny = (res, message) => res.status(403).json({ message });
const privileged = (u) => u.role === "admin" || (u.role === "moderator" && u.permissions?.results);

export const requireSubjectAssignment = async (req, res, next) => {
  if (privileged(req.user)) return next();
  if (req.user.role !== "teacher") return deny(res, "Only teachers can enter results");
  try {
    const { classId, subjectId, entries } = req.body;
    const teacher = await Teacher.findOne({ user: req.user._id });
    const mine = teacher?.assignments.filter((a) => same(a.class, classId) && same(a.subject, subjectId)) || [];
    if (!mine.length) return deny(res, "You are not assigned to this class/subject");

    if (Array.isArray(entries)) {
      const ids = [...new Set(entries.map((e) => String(e.studentId)))];
      const filter = { _id: { $in: ids }, class: classId };
      if (mine.every((a) => a.stream)) filter.stream = { $in: mine.map((a) => a.stream) };
      if ((await Student.countDocuments(filter)) !== ids.length) return deny(res, "Some students are not in your class or stream");
    }
    req.teacherProfile = teacher;
    next();
  } catch (err) {
    res.status(500).json({ message: "Failed to check access", error: err.message });
  }
};

export const requireClassAccess = async (req, res, next) => {
  if (req.user.role !== "teacher") return next();
  try {
    const { classId } = req.params;
    if (!mongoose.isValidObjectId(classId)) return res.status(400).json({ message: "Invalid class" });
    const t = await Teacher.findOne({ user: req.user._id });
    const allowed =
      t?.assignments.some((a) => same(a.class, classId)) ||
      (t?.classTeacherOf?.class && same(t.classTeacherOf.class, classId));
    return allowed ? next() : deny(res, "You are not assigned to this class");
  } catch (err) {
    res.status(500).json({ message: "Failed to check access", error: err.message });
  }
};
