// controllers/studentController.js
import Student from "../models/Student.js";
import Class from "../models/Class.js";
import School from "../models/School.js";
import Dorm from "../models/Dorm.js";
import Counter from "../models/Counter.js";
import FeeInvoice from "../models/FeeInvoice.js";
import { generateAdmissionNumber, formatAdmission } from "../utils/admissionNumber.js";
import { logAction } from "../models/AuditLog.js";
import { billNewStudents } from "./feeStructureController.js";
import { cleanGuardians, linkParentAccounts } from "../utils/guardians.js";
import { closeExited } from "../utils/closeExited.js";

const STATUSES = ["active", "transferred", "graduated", "suspended", "archived"];
const GENDERS = ["male", "female"];
const LIST_LIMIT = 1000;

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const text = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const bad = (message) => ({ status: 400, message });

// Streams may be stored as plain strings or as objects with a name field
const streamNames = (c) => (c.streams || []).map((s) => (typeof s === "string" ? s : s.name));

// "" / undefined -> undefined; otherwise a real date that isn't in the future
function parseDob(value) {
  if (!value) return undefined;
  const day = String(value).slice(0, 10);
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw bad("Date of birth is not a valid date");
  }
  if (date > new Date()) throw bad("Date of birth cannot be in the future");
  return date;
}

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
    if (!body.gender) throw bad("Gender is required for this school's admission settings");
    if (!GENDERS.includes(body.gender)) throw bad("Gender must be male or female");
    gender = body.gender;
  }

  // ---- Dorm ----
  let dorm = null;
  if (dormMode === "single") {
    const soleDorm = await Dorm.findOne({ isActive: true }).sort({ createdAt: 1 });
    if (!soleDorm) {
      throw bad("No dorm has been set up yet — add the school's dorm in Admissions Settings first");
    }
    dorm = soleDorm._id;
  } else if (dormMode === "multiple") {
    if (body.dormId) {
      const chosenDorm = await Dorm.findById(body.dormId);
      if (!chosenDorm || !chosenDorm.isActive) throw bad("Selected dorm is invalid or inactive");
      if (chosenDorm.genderRestriction !== "any" && chosenDorm.genderRestriction !== gender) {
        throw bad(`"${chosenDorm.name}" does not accept ${gender} students`);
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
    const { classId, stream, displayRole, academicYear } = req.body;
    const firstName = text(req.body.firstName);
    const lastName = text(req.body.lastName);

    if (!firstName || !lastName || !classId || !academicYear) {
      return res.status(400).json({ message: "Missing required admission fields" });
    }

    // validate everything before an admission number is used up
    const dateOfBirth = parseDob(req.body.dateOfBirth);
    const guardians = cleanGuardians(req.body.guardians);
    if (!guardians.some((g) => g.name && g.phone)) {
      throw bad("At least one guardian with a name and phone number is required");
    }

    const classDoc = await Class.findById(classId);
    if (!classDoc) throw bad("Invalid class");
    if (stream && !streamNames(classDoc).includes(stream)) {
      throw bad(`Stream "${stream}" does not exist on ${classDoc.name}`);
    }
    if (classDoc.streams.length > 0 && !stream) {
      throw bad(`${classDoc.name} has streams — a stream must be selected`);
    }

    const school = await School.getConfig();
    if (!school.academicYears.some((y) => y.year === academicYear)) {
      throw bad("Academic year is not configured for this school");
    }
    const { gender, dorm } = await resolveGenderAndDorm(school, req.body);

    let admissionNumber = text(req.body.admissionNumber); // optional — school's own numbering
    if (admissionNumber) {
      if (await Student.exists({ admissionNumber })) {
        return res.status(409).json({ message: "Admission number already in use" });
      }
    } else {
      admissionNumber = await generateAdmissionNumber(school, academicYear);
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
      displayRole: text(displayRole),
      guardians: guardians.map(({ createLogin, ...g }) => g),
      enrolledAcademicYear: academicYear,
      classHistory: [{ class: classId, stream, academicYear, action: "enrolled" }],
    });

    // logins come after the student exists, so a failure here loses nothing
    const { docs, warnings } = await linkParentAccounts(guardians);
    if (docs.some((g) => g.user)) {
      student.guardians = docs;
      await student.save();
    }

    await logAction({
      actor: req.user,
      action: "STUDENT_ADMITTED",
      targetType: "Student",
      targetId: student._id,
      details: { admissionNumber, class: classDoc.name, warnings },
      req,
    });

    const billing = await billNewStudents([student._id], req);

    res.status(201).json({ student, billing, warnings });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ message: "Admission number already in use" });
    }
    res.status(err.status || 500).json({ message: err.message || "Admission failed" });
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

// PATCH /api/students/:id — core fields, dorm re-assignment, display role
export const updateStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) return res.status(404).json({ message: "Student not found" });

    for (const field of ["firstName", "lastName"]) {
      if (req.body[field] === undefined) continue;
      const value = text(req.body[field]);
      if (!value) throw bad("First and last name cannot be blank");
      student[field] = value;
    }
    if (req.body.dateOfBirth !== undefined) {
      student.dateOfBirth = parseDob(req.body.dateOfBirth) ?? null;
    }
    if (req.body.gender) {
      if (!GENDERS.includes(req.body.gender)) throw bad("Gender must be male or female");
      student.gender = req.body.gender;
    }
    if (req.body.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) throw bad("Invalid status");
      student.status = req.body.status;
    }
    if (req.body.photoUrl !== undefined) student.photoUrl = req.body.photoUrl;
    if (req.body.displayRole !== undefined) student.displayRole = text(req.body.displayRole);

    if (req.body.dormId !== undefined) {
      const school = await School.getConfig();
      const dormMode = school.admissionSettings?.dormMode || "none";
      if (dormMode === "none" || !req.body.dormId) {
        student.dorm = null; // no boarding, or explicitly a day scholar
      } else {
        const chosenDorm = await Dorm.findById(req.body.dormId);
        if (!chosenDorm || !chosenDorm.isActive) throw bad("Selected dorm is invalid or inactive");
        if (chosenDorm.genderRestriction !== "any" && chosenDorm.genderRestriction !== student.gender) {
          throw bad(`"${chosenDorm.name}" does not accept ${student.gender} students`);
        }
        student.dorm = chosenDorm._id;
      }
    }

    const changed = student.modifiedPaths(); // names only, never the values
    await student.save();
    await closeExited(req.user);

    await logAction({
      actor: req.user,
      action: "STUDENT_UPDATED",
      targetType: "Student",
      targetId: student._id,
      details: { changed },
      req,
    });

    res.json({ student });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.status ? err.message : "Update failed" });
  }
};

// PATCH /api/students/:id/guardians  { guardians: [...] } — full replace
export const updateGuardians = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) return res.status(404).json({ message: "Student not found" });

    const guardians = cleanGuardians(req.body.guardians, student.guardians);
    const { docs, warnings } = await linkParentAccounts(guardians);

    student.guardians = docs;
    await student.save();

    await logAction({
      actor: req.user,
      action: "STUDENT_GUARDIANS_UPDATED",
      targetType: "Student",
      targetId: student._id,
      details: { count: docs.length, warnings },
      req,
    });

    res.json({ student, warnings });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.status ? err.message : "Failed to update guardians" });
  }
};

// POST /api/students/:id/class-change  { newClassId, newStream, academicYear, action }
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
    await closeExited(req.user);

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
