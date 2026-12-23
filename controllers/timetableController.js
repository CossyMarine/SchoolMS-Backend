import mongoose from "mongoose";
import TimetableSlot from "../models/TimetableSlot.js";
import Teacher from "../models/Teacher.js";
import Student from "../models/Student.js";
import Class from "../models/Class.js";
import ClassSubject from "../models/ClassSubject.js";
import { logAction } from "../models/AuditLog.js";

const load = (filter) =>
  TimetableSlot.find(filter)
    .populate("class", "name room")
    .populate("subject", "name")
    .populate({ path: "teacher", select: "user", populate: { path: "user", select: "fullName" } })
    .lean();

/** GET /api/timetable?classId=&stream= */
export const getClassTimetable = async (req, res) => {
  const { classId, stream = "" } = req.query;
  if (!mongoose.isValidObjectId(classId)) return res.status(400).json({ message: "Select a class" });
  res.json({ slots: await load({ class: classId, stream }) });
};

/** GET /api/timetable/options?classId=&stream= — what the editor can pick from */
export const getOptions = async (req, res) => {
  const { classId, stream = "" } = req.query;
  if (!mongoose.isValidObjectId(classId)) return res.status(400).json({ message: "Select a class" });

  const [links, teachers, slots] = await Promise.all([
    ClassSubject.find({ class: classId }).populate("subject", "name").lean(),
    Teacher.find({ isActive: true }).populate("user", "fullName").select("user assignments").lean(),
    TimetableSlot.find({ teacher: { $ne: null } }).populate("class", "name").lean(),
  ]);

  res.json({
    subjects: links.filter((l) => l.subject).map((l) => ({ _id: l.subject._id, name: l.subject.name })),
    teachers: teachers.map((t) => ({
      _id: t._id,
      name: t.user?.fullName || "Unnamed",
      subjects: (t.assignments || [])
        .filter((a) => String(a.class) === classId && (!a.stream || !stream || a.stream === stream))
        .map((a) => String(a.subject)),
    })),
    busy: slots
      .filter((s) => String(s.class?._id) !== classId || s.stream !== stream)
      .map((s) => ({ teacher: s.teacher, day: s.day, period: s.period, where: `${s.class?.name || ""} ${s.stream}`.trim() })),
  });
};

/** GET /api/timetable/mine */
export const getMyTimetable = async (req, res) => {
  const teacher = await Teacher.findOne({ user: req.user._id });
  res.json({ slots: teacher ? await load({ teacher: teacher._id }) : [] });
};

/** GET /api/timetable/student/:studentId */
export const getStudentTimetable = async (req, res) => {
  const { studentId } = req.params;
  const student = mongoose.isValidObjectId(studentId) && (await Student.findById(studentId).lean());
  if (!student) return res.status(404).json({ message: "Student not found" });

  const me = String(req.user._id);
  const allowed =
    ["admin", "teacher", "moderator"].includes(req.user.role) ||
    String(student.user) === me ||
    (student.guardians || []).some((g) => String(g.user) === me);
  if (!allowed) return res.status(403).json({ message: "Not authorized" });

  res.json({ slots: await load({ class: student.class, stream: student.stream || "" }) });
};

/** PUT /api/timetable  { classId, stream, day, period, subjectId, teacherId, room } */
export const saveSlot = async (req, res) => {
  const { classId, stream = "", day, period, subjectId, teacherId, room = "" } = req.body;
  const cls = mongoose.isValidObjectId(classId) && (await Class.findById(classId));
  if (!cls) return res.status(404).json({ message: "Class not found" });
  if (cls.streams.length && !cls.streams.some((s) => s.name === stream)) {
    return res.status(400).json({ message: "Select a stream" });
  }

  const key = { class: classId, stream, day, period: Number(period) };

  // an empty subject clears the lesson
  if (!subjectId) {
    await TimetableSlot.deleteOne(key);
  } else {
    if (!mongoose.isValidObjectId(subjectId) || !(await ClassSubject.exists({ class: classId, subject: subjectId }))) {
      return res.status(400).json({ message: "This class doesn't take that subject" });
    }
    if (teacherId) {
      const others = await TimetableSlot.find({ teacher: teacherId, day, period: key.period })
        .populate("class", "name")
        .lean();
      const clash = others.find((o) => String(o.class?._id) !== String(classId) || o.stream !== stream);
      if (clash) {
        return res.status(409).json({
          message: `That teacher is already in ${clash.class?.name} ${clash.stream} at this time`,
        });
      }
    }
    await TimetableSlot.findOneAndUpdate(
      key,
      { subject: subjectId, teacher: teacherId || null, room: String(room).trim() },
      { upsert: true, runValidators: true, setDefaultsOnInsert: true }
    );
  }

  await logAction({ actor: req.user, action: "TIMETABLE_UPDATED", targetType: "Class", targetId: cls._id, details: { stream, day, period: key.period }, req });
  res.json({ slots: await load({ class: classId, stream }) });
};
