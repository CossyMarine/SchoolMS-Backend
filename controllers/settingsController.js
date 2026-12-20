// controllers/settingsController.js
// School-level admin settings: profile, grading + admission-number rules, academic
// calendar, fee types, activity log, and the signed-in admin's own password.
// (Replaces the old till/rewards controller — nothing in the school app used it.)
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import School from "../models/School.js";
import User from "../models/User.js";
import Student from "../models/Student.js";
import Exam from "../models/Exam.js";
import FeeInvoice from "../models/FeeInvoice.js";
import AuditLog, { logAction } from "../models/AuditLog.js";

const SCHOOL_TYPES = ["primary", "jss", "secondary", "academy"];
const GRADING = ["percentage", "cbc"];

const bad = (res, message, status = 400) => res.status(status).json({ message });
const fail = (res, message, err) => res.status(500).json({ message, error: err.message });
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/* ---------------- SCHOOL PROFILE ---------------- */

// PATCH /api/settings/profile
export const updateProfile = async (req, res) => {
  try {
    const school = await School.getConfig();
    const { name, schoolType, email } = req.body;

    if (name !== undefined) {
      if (!String(name).trim()) return bad(res, "School name can't be empty");
      school.name = String(name).trim();
    }
    if (schoolType !== undefined) {
      if (!Array.isArray(schoolType) || schoolType.some((t) => !SCHOOL_TYPES.includes(t))) {
        return bad(res, "Invalid school type");
      }
      school.schoolType = schoolType;
    }
    if (email && !/^\S+@\S+\.\S+$/.test(email)) return bad(res, "Enter a valid email address");

    for (const key of ["logoUrl", "motto", "vision", "mission", "address", "phone", "email"]) {
      if (req.body[key] !== undefined) school[key] = String(req.body[key]).trim();
    }

    await school.save();
    await logAction({ actor: req.user, action: "SCHOOL_PROFILE_UPDATED", targetType: "School", targetId: school._id, details: { name: school.name }, req });
    res.json({ school });
  } catch (err) {
    fail(res, "Failed to update school profile", err);
  }
};

/* ---------------- GRADING + ADMISSION NUMBER FORMAT ---------------- */

// PATCH /api/settings/system  { gradingSystem?, admissionNumberFormat? }
export const updateSystem = async (req, res) => {
  try {
    const { gradingSystem, admissionNumberFormat } = req.body;
    const school = await School.getConfig();

    if (gradingSystem !== undefined) {
      if (!GRADING.includes(gradingSystem)) return bad(res, "Choose either percentage or CBC grading");
      school.gradingSystem = gradingSystem;
    }

    if (admissionNumberFormat !== undefined) {
      const f = String(admissionNumberFormat).trim();
      if (f.length > 40) return bad(res, "Admission number format is too long");
      if (f) {
        if (!/^[A-Za-z0-9{}:/_\- ]+$/.test(f)) {
          return bad(res, "Use only letters, numbers, - / _ and the {YEAR} / {SEQ:3} tokens");
        }
        if (/[{}]/.test(f.replace(/\{YEAR\}|\{SEQ(?::\d+)?\}/g, ""))) {
          return bad(res, "Unknown token — only {YEAR}, {SEQ} and {SEQ:3} are supported");
        }
      }
      school.admissionNumberFormat = f || "ADM-{YEAR}-{SEQ}";
    }

    await school.save();
    await logAction({ actor: req.user, action: "SCHOOL_SYSTEM_UPDATED", targetType: "School", targetId: school._id, details: { gradingSystem, admissionNumberFormat }, req });
    res.json({ school });
  } catch (err) {
    fail(res, "Failed to update settings", err);
  }
};

/* ---------------- ACADEMIC CALENDAR ---------------- */

const yearInUse = async (year) =>
  !!(await FeeInvoice.exists({ academicYear: year })) ||
  !!(await Exam.exists({ academicYear: year })) ||
  !!(await Student.exists({ enrolledAcademicYear: year }));

const termInUse = async (year, term) =>
  !!(await FeeInvoice.exists({ academicYear: year, term })) ||
  !!(await Exam.exists({ academicYear: year, term }));

function parseTerms(terms) {
  if (!Array.isArray(terms)) return { error: "Terms must be a list" };
  const out = [];
  const seen = new Set();
  for (const t of terms) {
    const name = String(t?.name || "").trim();
    if (!name) return { error: "Every term needs a name" };
    if (seen.has(name.toLowerCase())) return { error: `Duplicate term name "${name}"` };
    seen.add(name.toLowerCase());

    const start = t.startDate ? new Date(t.startDate) : undefined;
    const end = t.endDate ? new Date(t.endDate) : undefined;
    if ((start && isNaN(start)) || (end && isNaN(end))) return { error: `Invalid date on ${name}` };
    if (start && end && end < start) return { error: `${name} ends before it starts` };

    out.push({
      ...(t._id && mongoose.isValidObjectId(t._id) ? { _id: t._id } : {}),
      name,
      startDate: start,
      endDate: end,
      isCurrent: !!t.isCurrent,
    });
  }
  if (out.filter((t) => t.isCurrent).length > 1) return { error: "Only one term can be current" };
  return { terms: out };
}

// POST /api/settings/years  { year, terms?: [{ name, startDate, endDate }] }
export const addYear = async (req, res) => {
  try {
    const year = String(req.body.year || "").trim();
    if (!year || year.length > 20) return bad(res, "Enter an academic year, e.g. 2026");

    const school = await School.getConfig();
    if (school.academicYears.some((y) => y.year.toLowerCase() === year.toLowerCase())) {
      return bad(res, "That academic year already exists", 409);
    }

    const parsed = parseTerms(
      req.body.terms?.length ? req.body.terms : [{ name: "Term 1" }, { name: "Term 2" }, { name: "Term 3" }]
    );
    if (parsed.error) return bad(res, parsed.error);

    // the very first year becomes current automatically
    school.academicYears.push({ year, terms: parsed.terms, isCurrent: school.academicYears.length === 0 });
    await school.save();

    await logAction({ actor: req.user, action: "ACADEMIC_YEAR_ADDED", targetType: "School", targetId: school._id, details: { year }, req });
    res.status(201).json({ academicYears: school.academicYears });
  } catch (err) {
    fail(res, "Failed to add academic year", err);
  }
};

// PATCH /api/settings/years/:yearId  { year?, terms? }
// Years and terms are stored as plain strings on invoices/exams/students, so a
// year or term that's already in use can't be renamed or removed.
export const updateYear = async (req, res) => {
  try {
    const school = await School.getConfig();
    const y = school.academicYears.id(req.params.yearId);
    if (!y) return bad(res, "Academic year not found", 404);

    if (req.body.year !== undefined) {
      const label = String(req.body.year).trim();
      if (!label || label.length > 20) return bad(res, "Enter an academic year, e.g. 2026");
      if (label !== y.year) {
        if (school.academicYears.some((o) => o.year.toLowerCase() === label.toLowerCase())) {
          return bad(res, "That academic year already exists", 409);
        }
        if (await yearInUse(y.year)) {
          return bad(res, `${y.year} is already used by students, invoices or exams, so it can't be renamed — add a new year instead`, 409);
        }
        y.year = label;
      }
    }

    if (req.body.terms !== undefined) {
      const parsed = parseTerms(req.body.terms);
      if (parsed.error) return bad(res, parsed.error);

      for (const old of y.terms) {
        const kept = parsed.terms.find((t) => t._id && String(t._id) === String(old._id));
        if ((!kept || kept.name !== old.name) && (await termInUse(y.year, old.name))) {
          return bad(res, `"${old.name}" is already used by invoices or exams and can't be renamed or removed`, 409);
        }
      }
      // only the current year can have a current term
      if (!y.isCurrent) parsed.terms.forEach((t) => (t.isCurrent = false));
      y.terms = parsed.terms;
    }

    await school.save();
    await logAction({ actor: req.user, action: "ACADEMIC_YEAR_UPDATED", targetType: "School", targetId: school._id, details: { year: y.year }, req });
    res.json({ academicYears: school.academicYears });
  } catch (err) {
    fail(res, "Failed to update academic year", err);
  }
};

// PATCH /api/settings/years/:yearId/current  { termId? }
export const setCurrentYear = async (req, res) => {
  try {
    const { yearId } = req.params;
    const { termId } = req.body;
    const school = await School.getConfig();

    const target = school.academicYears.id(yearId);
    if (!target) return bad(res, "Academic year not found", 404);
    if (termId && !target.terms.id(termId)) return bad(res, "That term doesn't belong to this year");

    school.academicYears.forEach((y) => {
      const isThis = String(y._id) === String(yearId);
      y.isCurrent = isThis;
      y.terms.forEach((t) => {
        if (!isThis) t.isCurrent = false;
        else if (termId !== undefined) t.isCurrent = String(t._id) === String(termId);
      });
    });

    await school.save();
    await logAction({ actor: req.user, action: "CURRENT_PERIOD_SET", targetType: "School", targetId: school._id, details: { year: target.year, termId }, req });
    res.json({ academicYears: school.academicYears });
  } catch (err) {
    fail(res, "Failed to set current period", err);
  }
};

// DELETE /api/settings/years/:yearId
export const deleteYear = async (req, res) => {
  try {
    const school = await School.getConfig();
    const y = school.academicYears.id(req.params.yearId);
    if (!y) return bad(res, "Academic year not found", 404);
    if (y.isCurrent) return bad(res, "Switch the current year first, then delete this one", 409);
    if (await yearInUse(y.year)) {
      return bad(res, `${y.year} is already used by students, invoices or exams and can't be deleted`, 409);
    }

    const label = y.year;
    school.academicYears.pull({ _id: y._id });
    await school.save();

    await logAction({ actor: req.user, action: "ACADEMIC_YEAR_DELETED", targetType: "School", targetId: school._id, details: { year: label }, req });
    res.json({ academicYears: school.academicYears });
  } catch (err) {
    fail(res, "Failed to delete academic year", err);
  }
};

/* ---------------- FEE TYPES ---------------- */

const cleanCode = (c) => String(c || "").trim().toUpperCase().slice(0, 8);

// POST /api/settings/fee-types  { name, code?, isRecurringPerTerm? }
export const addFeeType = async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    if (!name) return bad(res, "Fee type name is required");

    const school = await School.getConfig();
    if (school.feeTypes.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
      return bad(res, "A fee type with this name already exists", 409);
    }

    school.feeTypes.push({
      name,
      code: cleanCode(req.body.code) || undefined,
      isRecurringPerTerm: req.body.isRecurringPerTerm !== false,
    });
    await school.save();

    await logAction({ actor: req.user, action: "FEE_TYPE_ADDED", targetType: "School", targetId: school._id, details: { name }, req });
    res.status(201).json({ feeTypes: school.feeTypes });
  } catch (err) {
    fail(res, "Failed to add fee type", err);
  }
};

// PATCH /api/settings/fee-types/:id
export const updateFeeType = async (req, res) => {
  try {
    const school = await School.getConfig();
    const ft = school.feeTypes.id(req.params.id);
    if (!ft) return bad(res, "Fee type not found", 404);

    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return bad(res, "Fee type name is required");
      if (school.feeTypes.some((f) => String(f._id) !== String(ft._id) && f.name.toLowerCase() === name.toLowerCase())) {
        return bad(res, "A fee type with this name already exists", 409);
      }
      ft.name = name; // existing invoices keep the name they were created with
    }
    if (req.body.code !== undefined) ft.code = cleanCode(req.body.code) || undefined;
    if (req.body.isRecurringPerTerm !== undefined) ft.isRecurringPerTerm = !!req.body.isRecurringPerTerm;

    await school.save();
    await logAction({ actor: req.user, action: "FEE_TYPE_UPDATED", targetType: "School", targetId: school._id, details: { name: ft.name }, req });
    res.json({ feeTypes: school.feeTypes });
  } catch (err) {
    fail(res, "Failed to update fee type", err);
  }
};

// DELETE /api/settings/fee-types/:id — blocked once it appears on an invoice
export const deleteFeeType = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return bad(res, "Invalid fee type");
    const school = await School.getConfig();
    const ft = school.feeTypes.id(req.params.id);
    if (!ft) return bad(res, "Fee type not found", 404);

    if (await FeeInvoice.exists({ "lineItems.feeTypeId": ft._id })) {
      return bad(res, `"${ft.name}" is already on student invoices and can't be deleted`, 409);
    }

    const name = ft.name;
    school.feeTypes.pull({ _id: ft._id });
    await school.save();

    await logAction({ actor: req.user, action: "FEE_TYPE_DELETED", targetType: "School", targetId: school._id, details: { name }, req });
    res.json({ feeTypes: school.feeTypes });
  } catch (err) {
    fail(res, "Failed to delete fee type", err);
  }
};

/* ---------------- ACTIVITY LOG ---------------- */

// GET /api/settings/audit-logs?q=&hideLogins=1&page=&limit=
// "details" is deliberately not returned — it can hold phone numbers etc.
export const listAuditLogs = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));

    const filter = {};
    if (req.query.hideLogins === "1") filter.action = { $ne: "USER_LOGIN" };
    if (req.query.q?.trim()) {
      const rx = new RegExp(escapeRegex(req.query.q.trim()), "i");
      filter.$or = [{ actorName: rx }, { action: rx }, { targetType: rx }];
    }

    const [logs, total] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AuditLog.countDocuments(filter),
    ]);

    res.json({
      logs: logs.map((l) => ({
        id: l._id,
        action: l.action,
        actorName: l.actorName,
        targetType: l.targetType,
        ip: l.ipAddress,
        at: l.createdAt,
      })),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    fail(res, "Failed to load activity log", err);
  }
};

/* ---------------- OWN ACCOUNT ---------------- */

// PATCH /api/settings/account/password  { currentPassword, newPassword }
// A wrong current password returns 400 (not 401) so the frontend's global
// 401 handler doesn't log the admin out.
export const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return bad(res, "Enter your current and new password");
    if (newPassword.length < 8) return bad(res, "New password must be at least 8 characters");
    if (newPassword === currentPassword) return bad(res, "New password must be different from the current one");

    const user = await User.findById(req.user._id).select("+password");
    if (!user || !(await bcrypt.compare(currentPassword, user.password))) {
      return bad(res, "Current password is incorrect");
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    await logAction({ actor: req.user, action: "PASSWORD_CHANGED", targetType: "User", targetId: user._id, req });
    res.json({ message: "Password updated" });
  } catch (err) {
    fail(res, "Failed to change password", err);
  }
};
