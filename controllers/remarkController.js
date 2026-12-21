// controllers/remarkController.js
// Class-teacher remarks printed on report cards.
//  - admin, and moderators with the "results" permission: any class, any time
//  - a teacher: only the class (and stream) they are class teacher of, and only until the exam is approved
//  - students/parents: read-only, own record, once the exam is approved
import mongoose from "mongoose";
import Exam from "../models/Exam.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import ReportRemark from "../models/ReportRemark.js";
import { logAction } from "../models/AuditLog.js";

const MAX_LEN = 500;
const MAX_PER_REQUEST = 200;
const bad = (res, message, status = 400) => res.status(status).json({ message });
const validId = (id) => mongoose.isValidObjectId(id);

// Who may read/write remarks for a class? -> { ok, full, stream }
async function remarkAccess(user, classId) {
  if (user.role === "admin") return { ok: true, full: true };
  if (user.role === "moderator" && user.permissions?.results) return { ok: true, full: true };
  if (user.role === "teacher") {
    const teacher = await Teacher.findOne({ user: user._id });
    if (teacher && String(teacher.classTeacherOf?.class) === String(classId)) {
      return { ok: true, full: false, stream: (teacher.classTeacherOf.stream || "").trim() };
    }
  }
  return { ok: false };
}

// GET /api/exams/:examId/class/:classId/remarks
export const listClassRemarks = async (req, res) => {
  try {
    const { examId, classId } = req.params;
    if (!validId(examId) || !validId(classId)) return bad(res, "Invalid exam or class");

    const exam = await Exam.findById(examId).select("classes");
    if (!exam) return bad(res, "Exam not found", 404);
    if (!exam.classes.map(String).includes(String(classId))) return bad(res, "This exam is not set for that class");

    const access = await remarkAccess(req.user, classId);
    if (!access.ok) return bad(res, "You can't view remarks for this class", 403);

    const remarks = await ReportRemark.find({ exam: examId, class: classId }).select("student remark").lean();
    res.json({ remarks: remarks.map((r) => ({ studentId: String(r.student), remark: r.remark })) });
  } catch (err) {
    res.status(500).json({ message: "Failed to load remarks", error: err.message });
  }
};

// PUT /api/exams/:examId/remarks   { classId, remarks: [{ studentId, remark }] }
// An empty remark deletes the saved one.
export const saveRemarks = async (req, res) => {
  try {
    const { examId } = req.params;
    const { classId, remarks } = req.body;
    if (!validId(examId) || !validId(classId)) return bad(res, "Invalid exam or class");
    if (!Array.isArray(remarks) || remarks.length === 0) return bad(res, "No remarks to save");
    if (remarks.length > MAX_PER_REQUEST) return bad(res, `Save at most ${MAX_PER_REQUEST} remarks at a time`);

    const exam = await Exam.findById(examId).select("classes status name");
    if (!exam) return bad(res, "Exam not found", 404);
    if (!exam.classes.map(String).includes(String(classId))) return bad(res, "This exam is not set for that class");

    const access = await remarkAccess(req.user, classId);
    if (!access.ok) return bad(res, "Only the class teacher or an administrator can edit remarks for this class", 403);
    if (exam.status === "approved" && !access.full) {
      return bad(res, "This exam is approved — ask an administrator to change remarks", 403);
    }

    if (remarks.some((r) => !validId(r?.studentId))) return bad(res, "Invalid student in remarks");
    const students = await Student.find({ _id: { $in: remarks.map((r) => r.studentId) }, class: classId })
      .select("stream")
      .lean();
    const known = new Map(students.map((s) => [String(s._id), s]));

    const ops = [];
    let saved = 0;
    let cleared = 0;
    let skipped = 0;
    for (const r of remarks) {
      const student = known.get(String(r.studentId));
      const outsideStream = access.stream && (student?.stream || "").trim() !== access.stream;
      if (!student || outsideStream) {
        skipped++;
        continue;
      }
      const text = String(r.remark ?? "").trim();
      if (text.length > MAX_LEN) return bad(res, `Remarks can be at most ${MAX_LEN} characters`);

      if (!text) {
        ops.push({ deleteOne: { filter: { exam: examId, student: r.studentId } } });
        cleared++;
      } else {
        ops.push({
          updateOne: {
            filter: { exam: examId, student: r.studentId },
            update: { $set: { remark: text, class: classId, updatedBy: req.user._id } },
            upsert: true,
          },
        });
        saved++;
      }
    }
    if (ops.length) await ReportRemark.bulkWrite(ops);

    await logAction({
      actor: req.user,
      action: "REPORT_REMARKS_SAVED",
      targetType: "Exam",
      targetId: exam._id,
      details: { classId, saved, cleared, skipped },
      req,
    });
    res.json({ message: "Remarks saved", saved, cleared, skipped });
  } catch (err) {
    res.status(500).json({ message: "Failed to save remarks", error: err.message });
  }
};

// GET /api/exams/:examId/student/:studentId/remark
// Staff can always read it; a student/parent only for their own record and once the exam is approved.
export const getStudentRemark = async (req, res) => {
  try {
    const { examId, studentId } = req.params;
    if (!validId(examId) || !validId(studentId)) return bad(res, "Invalid exam or student");

    const [exam, student] = await Promise.all([
      Exam.findById(examId).select("status"),
      Student.findById(studentId).select("user guardians.user").lean(),
    ]);
    if (!exam) return bad(res, "Exam not found", 404);
    if (!student) return bad(res, "Student not found", 404);

    const isStaff = ["admin", "teacher", "moderator"].includes(req.user.role);
    if (!isStaff) {
      const me = String(req.user._id);
      const owns = String(student.user) === me || (student.guardians || []).some((g) => String(g.user) === me);
      if (!owns) return bad(res, "Not authorized to view this student", 403);
      if (exam.status !== "approved") return bad(res, "Results are not yet published", 403);
    }

    const doc = await ReportRemark.findOne({ exam: examId, student: studentId }).select("remark").lean();
    res.json({ remark: doc?.remark || "" });
  } catch (err) {
    res.status(500).json({ message: "Failed to load remark", error: err.message });
  }
};
