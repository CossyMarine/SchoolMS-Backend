// controllers/teacherController.js
import mongoose from "mongoose";
import Teacher from "../models/Teacher.js";
import Class from "../models/Class.js";
import ClassSubject from "../models/ClassSubject.js";
import { logAction } from "../models/AuditLog.js";

const bad = (res, message, status = 400) => res.status(status).json({ message });
const fail = (res, message, err) => res.status(500).json({ message, error: err.message });

// Streams may be stored as plain strings or as { name, capacity }
const streamNames = (c) => (c.streams || []).map((s) => (typeof s === "string" ? s : s.name));

// GET /api/teachers — lightweight list for pickers (class-teacher assignment, etc.)
export const listTeachers = async (req, res) => {
  const teachers = await Teacher.find({ isActive: true })
    .populate("user", "fullName email")
    .select("staffId user classTeacherOf");
  res.json({ teachers });
};

async function loadAssignments(teacherId) {
  const teacher = await Teacher.findById(teacherId)
    .populate("assignments.class", "name streams")
    .populate("assignments.subject", "name")
    .populate("classTeacherOf.class", "name")
    .lean();
  if (!teacher) return null;
  return {
    // rows whose class/subject was deleted come back null — hide them
    assignments: (teacher.assignments || [])
      .filter((a) => a.class && a.subject)
      .map((a) => ({ _id: a._id, class: a.class, subject: a.subject, stream: a.stream || "" })),
    classTeacherOf: teacher.classTeacherOf?.class
      ? { class: teacher.classTeacherOf.class, stream: teacher.classTeacherOf.stream || "" }
      : null,
  };
}

// GET /api/teachers/:id/assignments
export const getTeacherAssignments = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return bad(res, "Invalid teacher");
    const data = await loadAssignments(req.params.id);
    if (!data) return bad(res, "Teacher not found", 404);
    res.json(data);
  } catch (err) {
    fail(res, "Failed to load teaching load", err);
  }
};

// PUT /api/teachers/:id/assignments  { assignments: [{ classId, subjectId, stream }] }  — full replace
export const setTeacherAssignments = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return bad(res, "Invalid teacher");
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) return bad(res, "Teacher not found", 404);

    if (!Array.isArray(req.body.assignments)) return bad(res, "assignments must be a list");

    // normalise + drop exact duplicates
    const seen = new Set();
    const clean = [];
    for (const a of req.body.assignments) {
      if (!mongoose.isValidObjectId(a?.classId) || !mongoose.isValidObjectId(a?.subjectId)) {
        return bad(res, "Choose a class and a subject for every row");
      }
      const stream = String(a.stream || "").trim();
      const key = `${a.classId}|${a.subjectId}|${stream}`;
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push({ classId: String(a.classId), subjectId: String(a.subjectId), stream });
    }

    const classIds = [...new Set(clean.map((a) => a.classId))];
    const [classes, curriculum] = await Promise.all([
      Class.find({ _id: { $in: classIds } }).lean(),
      ClassSubject.find({ class: { $in: classIds } }).lean(),
    ]);
    const classBy = new Map(classes.map((c) => [String(c._id), c]));

    for (const a of clean) {
      const c = classBy.get(a.classId);
      if (!c) return bad(res, "One of the selected classes no longer exists");
      if (a.stream && !streamNames(c).includes(a.stream)) {
        return bad(res, `Stream "${a.stream}" doesn't exist on ${c.name}`);
      }
      const onCurriculum = curriculum.some(
        (x) => String(x.class) === a.classId && String(x.subject) === a.subjectId
      );
      if (!onCurriculum) {
        return bad(res, `That subject isn't on ${c.name}'s subject list — add it under Subjects first`);
      }
    }

    // within this teacher: "all streams" already covers any single stream
    for (const a of clean) {
      const c = classBy.get(a.classId);
      const mixed = clean.some(
        (b) => b !== a && b.classId === a.classId && b.subjectId === a.subjectId && (!a.stream || !b.stream)
      );
      if (mixed) return bad(res, `${c.name}: a row covering all streams already includes the other stream rows for the same subject`);
    }

    // against other teachers: one teacher per class + subject + stream
    const others = await Teacher.find({
      _id: { $ne: teacher._id },
      isActive: true,
      "assignments.class": { $in: classIds },
    })
      .populate("user", "fullName")
      .lean();

    for (const a of clean) {
      for (const o of others) {
        for (const oa of o.assignments || []) {
          const sameSlot = String(oa.class) === a.classId && String(oa.subject) === a.subjectId;
          const overlap = !a.stream || !oa.stream || a.stream === oa.stream;
          if (sameSlot && overlap) {
            const c = classBy.get(a.classId);
            return bad(
              res,
              `${o.user?.fullName || "Another teacher"} already teaches that subject in ${c.name}${oa.stream ? ` ${oa.stream}` : ""} — remove it from them first`,
              409
            );
          }
        }
      }
    }

    teacher.assignments = clean.map((a) => ({
      class: a.classId,
      subject: a.subjectId,
      stream: a.stream || undefined,
    }));
    await teacher.save();

    await logAction({
      actor: req.user,
      action: "TEACHING_LOAD_UPDATED",
      targetType: "Teacher",
      targetId: teacher._id,
      details: { count: clean.length },
      req,
    });

    res.json(await loadAssignments(teacher._id));
  } catch (err) {
    fail(res, "Failed to save teaching load", err);
  }
};

// GET /api/teachers/coverage — every class subject and who teaches it (per stream)
export const getCoverage = async (req, res) => {
  try {
    const [classes, curriculum, teachers] = await Promise.all([
      Class.find().sort({ order: 1, name: 1 }).lean(),
      ClassSubject.find().populate("subject", "name").lean(),
      Teacher.find({ isActive: true }).populate("user", "fullName").lean(),
    ]);

    // "classId|subjectId" -> [{ name, stream }]
    const taught = new Map();
    for (const t of teachers) {
      for (const a of t.assignments || []) {
        const key = `${a.class}|${a.subject}`;
        if (!taught.has(key)) taught.set(key, []);
        taught.get(key).push({ name: t.user?.fullName || "Unknown", stream: a.stream || "" });
      }
    }

    let uncovered = 0;
    let totalSubjects = 0;

    const out = classes
      .map((c) => {
        const streams = streamNames(c);
        const slots = streams.length ? streams : [""]; // "" = the whole (unstreamed) class

        const subjects = curriculum
          .filter((x) => String(x.class) === String(c._id) && x.subject)
          .map((x) => {
            const rows = taught.get(`${c._id}|${x.subject._id}`) || [];
            const coversAll = rows.some((r) => !r.stream);
            const missing = coversAll ? [] : slots.filter((s) => !rows.some((r) => r.stream === s));
            totalSubjects++;
            if (missing.length) uncovered++;
            return {
              id: String(x.subject._id),
              name: x.subject.name,
              isCompulsory: x.isCompulsory,
              teachers: rows,
              missing, // stream names with no teacher ("" = whole class)
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));

        return { id: String(c._id), name: c.name, subjects };
      })
      .filter((c) => c.subjects.length);

    res.json({ classes: out, uncovered, totalSubjects });
  } catch (err) {
    fail(res, "Failed to load coverage", err);
  }
};
