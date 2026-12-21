// controllers/rosterController.js
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";

const same = (a, b) => String(a) === String(b);
// a blank stream on the teacher's side means "all streams"
const covers = (own, wanted) => !own || own === wanted;

// GET /api/exams/my-assignments
export const getMyAssignments = async (req, res) => {
  try {
    const teacher = await Teacher.findOne({ user: req.user._id })
      .populate("assignments.class", "name streams")
      .populate("assignments.subject", "name")
      .populate("classTeacherOf.class", "name streams");
    if (!teacher) return res.status(404).json({ message: "Teacher profile not found" });
    res.json({ assignments: teacher.assignments, classTeacherOf: teacher.classTeacherOf });
  } catch (err) {
    res.status(500).json({ message: "Failed to load your classes", error: err.message });
  }
};

// GET /api/students/roster?classId=&stream=  (names only, no fees or guardians)
export const getClassRoster = async (req, res) => {
  try {
    const { classId, stream } = req.query;
    if (!classId) return res.status(400).json({ message: "Class is required" });

    if (req.user.role === "teacher") {
      const t = await Teacher.findOne({ user: req.user._id });
      const teaches = t?.assignments.some((a) => same(a.class, classId) && covers(a.stream, stream));
      const leads = t?.classTeacherOf?.class && same(t.classTeacherOf.class, classId) && covers(t.classTeacherOf.stream, stream);
      if (!teaches && !leads) return res.status(403).json({ message: "You are not assigned to this class" });
    }

    const filter = { class: classId, status: "active" };
    if (stream) filter.stream = stream;
    const students = await Student.find(filter)
      .select("firstName lastName admissionNumber stream")
      .sort({ lastName: 1, firstName: 1 })
      .lean();
    res.json({ students });
  } catch (err) {
    res.status(500).json({ message: "Failed to load class list", error: err.message });
  }
};

// teachers may only record attendance for their own class
export const requireClassTeacher = async (req, res, next) => {
  try {
    const t = await Teacher.findOne({ user: req.user._id });
    const own = t?.classTeacherOf;
    if (!own?.class || !same(own.class, req.body.classId) || !covers(own.stream, req.body.stream)) {
      return res.status(403).json({ message: "You are not the class teacher for this class" });
    }
    next();
  } catch (err) {
    res.status(500).json({ message: "Failed to check class teacher", error: err.message });
  }
};
