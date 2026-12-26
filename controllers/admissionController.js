// controllers/admissionController.js
import Student from "../models/Student.js";
import Class from "../models/Class.js";
import School from "../models/School.js";
import Dorm from "../models/Dorm.js";
import { generateAdmissionNumber } from "../utils/admissionNumber.js";
import { tidyName } from "../utils/studentImportRules.js";
import { cleanGuardians, linkParentAccounts } from "../utils/guardians.js";
import { schoolModeOf, occupancy, pickDorm, assertDormPlace } from "../utils/dormAllocation.js";
import { logAction } from "../models/AuditLog.js";
import { billNewStudents } from "./feeStructureController.js";

const text = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const bad = (message) => ({ status: 400, message });
const streamNames = (c) => (c.streams || []).map((s) => (typeof s === "string" ? s : s.name));
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const words = (s) => text(s).toLowerCase().split(" ").filter(Boolean);

function splitName(fullName) {
  const [firstName, ...rest] = tidyName(fullName).split(" ");
  if (!firstName || !rest.length) throw bad("Enter the learner's full name (at least two names)");
  return { firstName, lastName: rest.join(" ") };
}

function parseDay(value, label) {
  const day = String(value || "").slice(0, 10);
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw bad(`${label} is not a valid date`);
  }
  // 14 hours of slack so "today" is accepted in every time zone
  if (date.getTime() > Date.now() + 14 * 36e5) throw bad(`${label} cannot be in the future`);
  return date;
}

const yearForDate = (school, date) => {
  const y = String(date.getUTCFullYear());
  const years = school.academicYears.map((a) => a.year);
  return years.find((a) => a === y) || years.find((a) => a.startsWith(y)) || null;
};

function checkYear(school, academicYear, date) {
  if (!school.academicYears.some((y) => y.year === academicYear)) {
    throw bad("Academic year is not configured for this school");
  }
  const derived = yearForDate(school, date);
  return Boolean(derived && derived !== academicYear);
}

// Possible matches only. A person always makes the final decision.
async function findDuplicates(fullName, dateOfBirth) {
  const tokens = words(fullName);
  if (tokens.length < 2) return [];

  const sameName = {
    $and: tokens.map((t) => {
      const rx = new RegExp(`(^|\\s)${escapeRegex(t)}($|\\s)`, "i");
      return { $or: [{ firstName: rx }, { lastName: rx }] };
    }),
  };
  const found = await Student.find({ $or: [sameName, ...(dateOfBirth ? [{ dateOfBirth }] : [])] })
    .select("admissionNumber firstName lastName dateOfBirth class status")
    .populate("class", "name")
    .lean();

  return found
    .filter((s) => {
      const theirs = words(`${s.firstName} ${s.lastName}`);
      const shared = tokens.filter((t) => theirs.includes(t)).length;
      const sameDob = dateOfBirth && s.dateOfBirth?.getTime() === dateOfBirth.getTime();
      return shared === tokens.length || (sameDob && shared >= 2);
    })
    .slice(0, 5)
    .map((s) => ({
      id: s._id,
      admissionNumber: s.admissionNumber,
      name: `${s.firstName} ${s.lastName}`,
      dateOfBirth: s.dateOfBirth?.toISOString().slice(0, 10) || null,
      className: s.class?.name || "",
      status: s.status,
    }));
}

function resolveGender(settings, body) {
  if (settings.genderMode === "allMale") return "male";
  if (settings.genderMode === "allFemale") return "female";
  if (!["male", "female"].includes(body.gender)) throw bad("Select the learner's sex");
  return body.gender;
}

async function resolveBoarding(settings, body, learner) {
  const mode = schoolModeOf(settings);
  let boardingStatus = mode === "boarding" ? "boarder" : "day";
  if (mode === "both") {
    boardingStatus = body.boardingStatus || (body.dormId ? "boarder" : "day");
    if (!["day", "boarder"].includes(boardingStatus)) throw bad("Choose Day or Boarding");
  }
  if (boardingStatus === "day") return { boardingStatus, dorm: null };

  if (settings.dormAssignment === "auto" || settings.dormMode === "single") {
    const dorms = await Dorm.find({ isActive: true });
    const picked = pickDorm(dorms, await occupancy(), learner);
    if (!picked) throw bad("No free bed for this learner — add beds or another dorm");
    return { boardingStatus, dorm: picked._id };
  }
  if (!body.dormId) throw bad("Choose a dorm");
  const chosen = await assertDormPlace(body.dormId, learner);
  return { boardingStatus, dorm: chosen._id };
}

const fail = (res, err, fallback) => {
  if (err.code === 11000) return res.status(409).json({ message: "Admission number already in use" });
  res.status(err.status || 500).json({ message: err.status ? err.message : fallback });
};

// POST /api/students
export const admitStudent = async (req, res) => {
  try {
    const { classId, stream, academicYear, confirmDuplicate } = req.body;
    if (!classId || !academicYear) throw bad("Class and academic year are required");

    const { firstName, lastName } = splitName(req.body.fullName);
    const dateOfBirth = parseDay(req.body.dateOfBirth, "Date of birth");
    const admissionDate = req.body.admissionDate
      ? parseDay(req.body.admissionDate, "Admission date")
      : new Date();
    if (dateOfBirth >= admissionDate) throw bad("Date of birth must be before the admission date");

    const guardians = cleanGuardians(req.body.guardians);
    if (!guardians.some((g) => g.phone)) throw bad("A guardian phone number is required");

    const classDoc = await Class.findById(classId);
    if (!classDoc) throw bad("Invalid class");
    if (classDoc.streams.length > 0 && !stream) throw bad(`${classDoc.name} has streams — select one`);
    if (stream && !streamNames(classDoc).includes(stream)) {
      throw bad(`Stream "${stream}" does not exist on ${classDoc.name}`);
    }

    const school = await School.getConfig();
    const admissionYearOverridden = checkYear(school, academicYear, admissionDate);
    const settings = school.admissionSettings || {};
    const gender = resolveGender(settings, req.body);
    const { boardingStatus, dorm } = await resolveBoarding(settings, req.body, { gender, class: classId });

    const duplicates = await findDuplicates(`${firstName} ${lastName}`, dateOfBirth);
    if (duplicates.length && !confirmDuplicate) {
      return res.status(409).json({ message: "This learner may already be registered", duplicates });
    }

    let admissionNumber = text(req.body.admissionNumber);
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
      stream: stream || undefined,
      boardingStatus,
      dorm,
      displayRole: text(req.body.displayRole),
      guardians: guardians.map(({ createLogin, ...g }) => g),
      admissionDate,
      enrolledAcademicYear: academicYear,
      admissionYearOverridden,
      classHistory: [
        { class: classId, stream: stream || undefined, academicYear, action: "enrolled", date: admissionDate },
      ],
    });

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
      details: {
        admissionNumber,
        class: classDoc.name,
        warnings,
        duplicatesOverridden: duplicates.map((d) => d.admissionNumber),
      },
      req,
    });

    const billing = await billNewStudents([student._id], req);
    res.status(201).json({ student, billing, warnings });
  } catch (err) {
    fail(res, err, "Admission failed");
  }
};

// PATCH /api/students/:id/admission  { admissionDate, academicYear }
export const updateAdmission = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) return res.status(404).json({ message: "Student not found" });

    const admissionDate = parseDay(req.body.admissionDate, "Admission date");
    const { academicYear } = req.body;
    const school = await School.getConfig();

    const before = {
      admissionDate: student.admissionDate,
      academicYear: student.enrolledAcademicYear,
    };
    student.admissionYearOverridden = checkYear(school, academicYear, admissionDate);
    student.admissionDate = admissionDate;
    student.enrolledAcademicYear = academicYear;

    const first = student.classHistory.find((h) => h.action === "enrolled");
    if (first) {
      first.date = admissionDate;
      first.academicYear = academicYear;
    }
    await student.save();

    await logAction({
      actor: req.user,
      action: "STUDENT_ADMISSION_CHANGED",
      targetType: "Student",
      targetId: student._id,
      details: { before, after: { admissionDate, academicYear } },
      req,
    });

    res.json({ student });
  } catch (err) {
    fail(res, err, "Failed to update admission details");
  }
};
