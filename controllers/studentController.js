// controllers/studentController.js
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import Student from "../models/Student.js";
import User from "../models/User.js";
import Class from "../models/Class.js";
import School from "../models/School.js";
import Dorm from "../models/Dorm.js";
import Counter from "../models/Counter.js";
import FeeInvoice from "../models/FeeInvoice.js";
import Attendance from "../models/Attendance.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import { generateAdmissionNumber, formatAdmission } from "../utils/admissionNumber.js";
import { computeGrade } from "../utils/grading.js";
import { logAction } from "../models/AuditLog.js";
import { billNewStudents } from "./feeStructureController.js";

const STATUSES = ["active", "transferred", "graduated", "suspended", "archived"];
const ATT_WINDOW_DAYS = 90;
const LIST_LIMIT = 1000;

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const r1 = (n) => Math.round(n * 10) / 10;

// Streams may be stored as plain strings or as objects with a name field
const streamNames = (c) => (c.streams || []).map((s) => (typeof s === "string" ? s : s.name));

const currentAcademicYear = async () => {
  const school = await School.getConfig();
  return school.academicYears.find((y) => y.isCurrent)?.year || null;
};

// billed / paid / balance per student for the given academic year
async function feeTotals(studentIds, year) {
  const map = new Map();
  if (!studentIds.length) return map;
  const match = { student: { $in: studentIds } };
  if (year) match.academicYear = year;
  const rows = await FeeInvoice.aggregate([
    { $match: match },
    { $group: { _id: "$student", billed: { $sum: "$totalExpected" }, paid: { $sum: "$totalPaid" } } },
  ]);
  rows.forEach((r) =>
    map.set(String(r._id), {
      billed: r.billed,
      paid: r.paid,
      balance: Math.max(0, r.billed - r.paid),
      hasInvoice: true,
    })
  );
  return map;
}

// Resolves gender + dorm for a new admission against the school's configured
// admissionSettings, so the same rules apply no matter which school this
// deployment serves (day school, all-boys, mixed boarding, etc).
async function resolveGenderAndDorm(school, body) {
  const { genderMode, dormMode } = school.admissionSettings || {};

  // ---- Gender ----
  let gender;
  if (genderMode === "allMale") gender = "male";
  else if (genderMode === "allFemale") gender = "female";
  else {
    if (!body.gender) throw { status: 400, message: "Gender is required for this school's admission settings" };
    gender = body.gender;
  }

  // ---- Dorm ----
  let dorm = null;
  if (dormMode === "single") {
    const soleDorm = await Dorm.findOne({ isActive: true }).sort({ createdAt: 1 });
    if (!soleDorm) {
      throw {
        status: 400,
        message: "No dorm has been set up yet — add the school's dorm in Admissions Settings first",
      };
    }
    dorm = soleDorm._id;
  } else if (dormMode === "multiple") {
    if (body.dormId) {
      const chosenDorm = await Dorm.findById(body.dormId);
      if (!chosenDorm || !chosenDorm.isActive) {
        throw { status: 400, message: "Selected dorm is invalid or inactive" };
      }
      if (chosenDorm.genderRestriction !== "any" && chosenDorm.genderRestriction !== gender) {
        throw { status: 400, message: `"${chosenDorm.name}" does not accept ${gender} students` };
      }
      dorm = chosenDorm._id;
    }
    // dormMode "multiple" with no dormId provided = day scholar, dorm stays null
  }
  // dormMode "none" -> dorm stays null regardless of anything sent

  return { gender, dorm };
}

// GET /api/students/next-admission-number?academicYear=2026
export const previewNextAdmissionNumber = async (req, res) => {
  try {
    const { academicYear } = req.query;
    if (!academicYear) return res.status(400).json({ message: "academicYear is required" });

    const school = await School.getConfig();
    const seq = await Counter.peekNextSequence(`admission-${academicYear}`);
    const admissionNumber = formatAdmission(school.admissionNumberFormat, academicYear, seq);

    res.json({ admissionNumber });
  } catch (err) {
    res.status(500).json({ message: "Failed to preview admission number", error: err.message });
  }
};

// POST /api/students — single admission
export const admitStudent = async (req, res) => {
  try {
    const {
      firstName,
      lastName,
      dateOfBirth,
      classId,
      stream,
      displayRole,
      admissionNumber: manualAdmissionNumber, // optional — school's own numbering
      academicYear,
      guardians, // [{ name, relationship, phone, email, isPrimaryContact, createLogin }]
    } = req.body;

    if (!firstName || !lastName || !classId || !academicYear) {
      return res.status(400).json({ message: "Missing required admission fields" });
    }

    const classDoc = await Class.findById(classId);
    if (!classDoc) return res.status(400).json({ message: "Invalid class" });
    if (stream && !streamNames(classDoc).includes(stream)) {
      return res.status(400).json({ message: `Stream "${stream}" does not exist on ${classDoc.name}` });
    }
    if (classDoc.streams.length > 0 && !stream) {
      return res.status(400).json({ message: `${classDoc.name} has streams — a stream must be selected` });
    }

    const school = await School.getConfig();
    const { gender, dorm } = await resolveGenderAndDorm(school, req.body);

    let admissionNumber = manualAdmissionNumber?.trim();
    if (admissionNumber) {
      const exists = await Student.findOne({ admissionNumber });
      if (exists) return res.status(409).json({ message: "Admission number already in use" });
    } else {
      admissionNumber = await generateAdmissionNumber(school, academicYear);
    }

    // Optionally create parent logins for guardians
    const guardianDocs = [];
    for (const g of guardians || []) {
      let parentUser = null;
      if (g.createLogin && (g.email || g.phone)) {
        const tempPassword = Math.random().toString(36).slice(-8);
        parentUser = await User.create({
          fullName: g.name,
          email: g.email?.toLowerCase(),
          phone: g.phone,
          password: await bcrypt.hash(tempPassword, 10),
          role: "parent",
        });
        // TODO: send tempPassword to guardian via SMS/email once messaging module exists
      }
      guardianDocs.push({
        user: parentUser?._id,
        name: g.name,
        relationship: g.relationship,
        phone: g.phone,
        email: g.email,
        isPrimaryContact: !!g.isPrimaryContact,
      });
    }

    const student = await Student.create({
      admissionNumber,
      firstName,
      lastName,
      dateOfBirth,
      gender,
      class: classId,
      stream,
      dorm,
      displayRole: displayRole?.trim() || "",
      guardians: guardianDocs,
      enrolledAcademicYear: academicYear,
      classHistory: [{ class: classId, stream, academicYear, action: "enrolled" }],
    });

    await logAction({
      actor: req.user,
      action: "STUDENT_ADMITTED",
      targetType: "Student",
      targetId: student._id,
      details: { admissionNumber, class: classDoc.name },
      req,
    });

    const billing = await billNewStudents([student._id], req);

    res.status(201).json({ student, billing });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ message: err.message || "Admission failed", error: err.error });
  }
};

// GET /api/students?classId=&stream=&status=&search=&gender=&dormId=
//   status: active (default) | suspended | transferred | graduated | archived | all
// Every student comes back with `fees: { billed, paid, balance, hasInvoice }`
// for the current academic year.
export const listStudents = async (req, res) => {
  try {
    const { classId, stream, status, search, gender, dormId } = req.query;
    const filter = {};
    if (classId) filter.class = classId;
    if (stream) filter.stream = stream;
    if (gender) filter.gender = gender;
    if (dormId) filter.dorm = dormId;
    if (status !== "all") filter.status = STATUSES.includes(status) ? status : "active";

    // each word must match the first name, last name, admission no. or a guardian
    const tokens = String(search || "").trim().split(/\s+/).filter(Boolean);
    if (tokens.length) {
      filter.$and = tokens.map((t) => {
        const rx = new RegExp(escapeRegex(t), "i");
        return {
          $or: [{ firstName: rx }, { lastName: rx }, { admissionNumber: rx }, { "guardians.name": rx }],
        };
      });
    }

    const [students, total, year] = await Promise.all([
      Student.find(filter)
        .populate("class", "name level")
        .populate("dorm", "name")
        .sort({ lastName: 1, firstName: 1 })
        .limit(LIST_LIMIT)
        .lean(),
      Student.countDocuments(filter),
      currentAcademicYear(),
    ]);

    const fees = await feeTotals(students.map((s) => s._id), year);
    const noFees = { billed: 0, paid: 0, balance: 0, hasInvoice: false };

    res.json({
      students: students.map((s) => ({ ...s, fees: fees.get(String(s._id)) || noFees })),
      total,
      academicYear: year,
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load students", error: err.message });
  }
};

// GET /api/students/stats — school-wide counts for the Students page KPIs
export const getStudentStats = async (req, res) => {
  try {
    const year = await currentAcademicYear();
    const [byStatus, active] = await Promise.all([
      Student.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
      Student.find({ status: "active" }).select("_id").lean(),
    ]);
    const counts = Object.fromEntries(byStatus.map((r) => [r._id, r.n]));
    const fees = await feeTotals(active.map((s) => s._id), year);

    let owing = 0, cleared = 0, noInvoice = 0, arrears = 0;
    for (const s of active) {
      const f = fees.get(String(s._id));
      if (!f) noInvoice++;
      else if (f.balance > 0) { owing++; arrears += f.balance; }
      else cleared++;
    }

    res.json({
      active: counts.active || 0,
      suspended: counts.suspended || 0,
      transferred: counts.transferred || 0,
      graduated: counts.graduated || 0,
      archived: counts.archived || 0,
      owing,
      cleared,
      noInvoice,
      arrears,
      academicYear: year,
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load student stats", error: err.message });
  }
};

// GET /api/students/:id
export const getStudent = async (req, res) => {
  const student = await Student.findById(req.params.id)
    .populate("class", "name level streams")
    .populate("dorm", "name genderRestriction");
  if (!student) return res.status(404).json({ message: "Student not found" });
  res.json({ student });
};

// GET /api/students/:id/profile — everything the admin "view student" modal shows
export const getStudentProfile = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid student" });

    const student = await Student.findById(id)
      .populate("class", "name level streams")
      .populate("dorm", "name genderRestriction")
      .populate("classHistory.class", "name")
      .lean();
    if (!student) return res.status(404).json({ message: "Student not found" });

    const school = await School.getConfig();
    const year = school.academicYears.find((y) => y.isCurrent)?.year || null;
    const since = new Date(Date.now() - ATT_WINDOW_DAYS * 864e5);

    const [invoices, attRows, approvedExams] = await Promise.all([
      FeeInvoice.find({ student: student._id })
        .sort({ academicYear: -1, term: 1 })
        .select("academicYear term totalExpected totalPaid balance status")
        .lean(),
      Attendance.aggregate([
        { $match: { "records.student": student._id, date: { $gte: since } } },
        { $unwind: "$records" },
        { $match: { "records.student": student._id } },
        {
          $group: {
            _id: null,
            days: { $sum: 1 },
            present: { $sum: { $cond: [{ $in: ["$records.status", ["present", "late"]] }, 1, 0] } },
          },
        },
      ]),
      Exam.find({ status: "approved" }).select("name term academicYear").sort({ createdAt: -1 }).lean(),
    ]);

    // fees — current year headline + full invoice list
    const yearInvoices = year ? invoices.filter((i) => i.academicYear === year) : invoices;
    const billed = yearInvoices.reduce((a, i) => a + (i.totalExpected || 0), 0);
    const paid = yearInvoices.reduce((a, i) => a + (i.totalPaid || 0), 0);

    // attendance
    const att = attRows[0];

    // academics — only approved exams count
    const examIds = approvedExams.map((e) => e._id);
    const perExam = examIds.length
      ? await Result.aggregate([
          { $match: { student: student._id, exam: { $in: examIds } } },
          { $group: { _id: "$exam", mean: { $avg: "$totalPercentage" }, subjects: { $sum: 1 } } },
        ])
      : [];
    const examBy = new Map(approvedExams.map((e) => [String(e._id), e]));
    const exams = perExam
      .map((r) => ({
        id: String(r._id),
        name: examBy.get(String(r._id))?.name,
        term: examBy.get(String(r._id))?.term,
        academicYear: examBy.get(String(r._id))?.academicYear,
        mean: r1(r.mean),
        grade: computeGrade(r.mean, school.gradingSystem),
        subjects: r.subjects,
      }))
      .sort((a, b) => approvedExams.findIndex((e) => String(e._id) === a.id) - approvedExams.findIndex((e) => String(e._id) === b.id));

    const resultCount = perExam.reduce((a, r) => a + r.subjects, 0);
    const overall = resultCount ? perExam.reduce((a, r) => a + r.mean * r.subjects, 0) / resultCount : null;

    res.json({
      student,
      fees: {
        academicYear: year,
        billed,
        paid,
        balance: Math.max(0, billed - paid),
        hasInvoice: yearInvoices.length > 0,
        invoices,
      },
      attendance: {
        windowDays: ATT_WINDOW_DAYS,
        days: att?.days || 0,
        present: att?.present || 0,
        pct: att?.days ? Math.round((att.present / att.days) * 100) : null,
      },
      academics: {
        mean: overall === null ? null : r1(overall),
        grade: overall === null ? null : computeGrade(overall, school.gradingSystem),
        exams,
      },
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load student profile", error: err.message });
  }
};

// PATCH /api/students/:id — core fields, dorm re-assignment, display role
export const updateStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) return res.status(404).json({ message: "Student not found" });

    const allowed = ["firstName", "lastName", "dateOfBirth", "gender", "photoUrl", "status", "displayRole"];
    for (const field of allowed) {
      if (req.body[field] !== undefined) student[field] = req.body[field];
    }

    if (req.body.dormId !== undefined) {
      const school = await School.getConfig();
      const dormMode = school.admissionSettings?.dormMode || "none";
      if (dormMode === "none") {
        student.dorm = null;
      } else if (!req.body.dormId) {
        student.dorm = null; // explicitly cleared — day scholar
      } else {
        const chosenDorm = await Dorm.findById(req.body.dormId);
        if (!chosenDorm || !chosenDorm.isActive) {
          return res.status(400).json({ message: "Selected dorm is invalid or inactive" });
        }
        if (chosenDorm.genderRestriction !== "any" && chosenDorm.genderRestriction !== student.gender) {
          return res.status(400).json({ message: `"${chosenDorm.name}" does not accept ${student.gender} students` });
        }
        student.dorm = chosenDorm._id;
      }
    }

    await student.save();

    await logAction({
      actor: req.user,
      action: "STUDENT_UPDATED",
      targetType: "Student",
      targetId: student._id,
      details: req.body,
      req,
    });

    res.json({ student });
  } catch (err) {
    res.status(500).json({ message: "Update failed", error: err.message });
  }
};

// PATCH /api/students/:id/guardians  { guardians: [...] } — full replace
export const updateGuardians = async (req, res) => {
  try {
    const { guardians } = req.body;
    const student = await Student.findById(req.params.id);
    if (!student) return res.status(404).json({ message: "Student not found" });

    const guardianDocs = [];
    for (const g of guardians || []) {
      let userId = g.user || null;
      if (!userId && g.createLogin && (g.email || g.phone)) {
        const tempPassword = Math.random().toString(36).slice(-8);
        const parentUser = await User.create({
          fullName: g.name,
          email: g.email?.toLowerCase(),
          phone: g.phone,
          password: await bcrypt.hash(tempPassword, 10),
          role: "parent",
        });
        userId = parentUser._id;
      }
      guardianDocs.push({
        user: userId,
        name: g.name,
        relationship: g.relationship,
        phone: g.phone,
        email: g.email,
        isPrimaryContact: !!g.isPrimaryContact,
      });
    }

    student.guardians = guardianDocs;
    await student.save();

    await logAction({
      actor: req.user,
      action: "STUDENT_GUARDIANS_UPDATED",
      targetType: "Student",
      targetId: student._id,
      details: { count: guardianDocs.length },
      req,
    });

    res.json({ student });
  } catch (err) {
    res.status(500).json({ message: "Failed to update guardians", error: err.message });
  }
};

// POST /api/students/:id/promote  { newClassId, newStream, academicYear, action }
// action: "promoted" | "repeated" | "transferred"
export const changeStudentClass = async (req, res) => {
  const { newClassId, newStream, academicYear, action } = req.body;
  const student = await Student.findById(req.params.id);
  if (!student) return res.status(404).json({ message: "Student not found" });

  const newClass = await Class.findById(newClassId);
  if (!newClass) return res.status(400).json({ message: "Invalid class" });
  if (newClass.streams.length > 0 && !newStream) {
    return res.status(400).json({ message: `${newClass.name} has streams — a stream must be selected` });
  }
  if (newStream && !streamNames(newClass).includes(newStream)) {
    return res.status(400).json({ message: `Stream "${newStream}" does not exist on ${newClass.name}` });
  }

  student.class = newClassId;
  student.stream = newStream;
  student.classHistory.push({
    class: newClassId,
    stream: newStream,
    academicYear,
    action: action || "promoted",
  });
  await student.save();

  await logAction({
    actor: req.user,
    action: `STUDENT_${(action || "promoted").toUpperCase()}`,
    targetType: "Student",
    targetId: student._id,
    details: { newClass: newClass.name, newStream },
    req,
  });

  res.json({ student });
};

// PATCH /api/students/:id/archive  { status: "active"|"transferred"|"graduated"|"suspended"|"archived" }
export const archiveStudent = async (req, res) => {
  try {
    const { status } = req.body;
    if (!STATUSES.includes(status)) return res.status(400).json({ message: "Invalid status" });

    const student = await Student.findByIdAndUpdate(req.params.id, { status }, { new: true });
    if (!student) return res.status(404).json({ message: "Student not found" });

    await logAction({
      actor: req.user,
      action: "STUDENT_ARCHIVED",
      targetType: "Student",
      targetId: student._id,
      details: { status },
      req,
    });

    res.json({ student });
  } catch (err) {
    res.status(500).json({ message: "Failed to update status", error: err.message });
  }
};

// GET /api/students/me — student sees own record, parent sees linked children
export const getMyStudentRecords = async (req, res) => {
  if (req.user.role === "student") {
    const student = await Student.findOne({ user: req.user._id }).populate("class", "name streams level");
    if (!student) return res.status(404).json({ message: "No student record linked to this account" });
    return res.json({ students: [student] });
  }

  if (req.user.role === "parent") {
    const students = await Student.find({ "guardians.user": req.user._id }).populate("class", "name streams level");
    return res.json({ students });
  }

  return res.status(403).json({ message: "Not applicable for this role" });
};
