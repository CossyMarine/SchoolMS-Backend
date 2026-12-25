// Adds picked extra details to learners from a spreadsheet. Blank cells change nothing.
import ExcelJS from "exceljs";
import { Readable } from "stream";
import Student from "../models/Student.js";
import School from "../models/School.js";
import { StudentForeign, StudentMedical } from "../models/LearnerExtras.js";
import { cleanRecords } from "../utils/learnerRecords.js";
import { normalizePhone } from "../utils/phone.js";
import { norm, fieldForHeader, dobFromCell } from "../utils/studentImportRules.js";
import { allowedFields, pickExtras } from "../utils/studentExtras.js";
import { logAction } from "../models/AuditLog.js";

const DATES = ["student.admissionDate", "prev.transferDate", "foreign.permitExpiry"];
const DOC_TYPES = { passport: "passport", alienid: "alienId", other: "other" };
const SKIP_SHEETS = ["instructions", "lists", "example", "examples"];

const cellText = (v) => {
  if (v == null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") return String(v.richText?.map((r) => r.text).join("") ?? v.text ?? v.result ?? "").trim();
  return String(v).trim();
};

const toDay = (value, label) => {
  const day = dobFromCell(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`${label}: date not understood`);
  return day;
};

export const listExtraFields = (req, res) =>
  res.json({ fields: allowedFields(req.user).map(({ id, label, title }) => ({ id, label, title })) });

// a blank CSV with the normal columns plus the picked ones
export const detailsTemplate = (req, res) => {
  const headers = [
    "Admission No", "First Name", "Last Name", "Gender", "Date of Birth", "Class", "Stream",
    "Guardian Name", "Guardian Phone", ...pickExtras(req.query.fields, req.user).map((f) => f.label),
  ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="students-with-details.csv"');
  res.send(`\uFEFF${headers.join(",")}\r\n`);
};

async function readSheet(file, picked) {
  const wb = new ExcelJS.Workbook();
  if (/\.csv$/i.test(file.originalname)) await wb.csv.read(Readable.from(file.buffer), { map: (v) => v });
  else await wb.xlsx.load(file.buffer);
  const sheet =
    wb.worksheets.find((s) => s.name.toLowerCase() === "students") ||
    wb.worksheets.find((s) => !SKIP_SHEETS.includes(s.name.toLowerCase()) && s.rowCount > 0);
  if (!sheet) return null;

  for (let r = 1; r <= Math.min(10, sheet.rowCount); r++) {
    const columns = {};
    let known = 0;
    sheet.getRow(r).eachCell((cell, col) => {
      const header = norm(cellText(cell.value));
      const extra = picked.find((f) => norm(f.label) === header);
      if (extra) columns[extra.id] = col;
      if (fieldForHeader(header) === "admissionNumber") columns.adm = col;
      if (extra || fieldForHeader(header)) known++;
    });
    if (known >= 2) return { sheet, headerRow: r, columns };
  }
  return null;
}

async function applyRow(student, v, user, school) {
  const values = (name) =>
    Object.fromEntries(Object.entries(v).filter(([id]) => id.startsWith(`${name}.`)).map(([id, x]) => [id.split(".")[1], x]));
  const ids = values("ids");
  const prev = values("prev");
  const foreign = values("foreign");
  const medical = values("medical");
  const saves = [];

  if (Object.keys(ids).length || Object.keys(prev).length) {
    const oldIds = student.officialIdentifiers?.toObject() || {};
    const oldPrev = student.previousSchool?.toObject() || {};
    if (ids.registrationStatus) ids.registrationStatus = ids.registrationStatus.toLowerCase();
    if (ids.verificationStatus) ids.verificationStatus = ids.verificationStatus.toLowerCase().replace("not verified", "unverified");
    if (prev.transferDate) prev.transferDate = toDay(prev.transferDate, "Transfer date");

    const next = await cleanRecords(
      {
        officialIdentifiers: { ...oldIds, ...ids },
        previousSchool: {
          ...oldPrev,
          transferDate: oldPrev.transferDate?.toISOString(),
          ...prev,
          category: prev.name ? "transfer" : oldPrev.category,
        },
      },
      student._id
    );
    student.officialIdentifiers = { ...oldIds, ...next.officialIdentifiers };
    if (next.officialIdentifiers.verificationStatus === "verified" && oldIds.verificationStatus !== "verified") {
      student.officialIdentifiers.verifiedAt = new Date();
      student.officialIdentifiers.verifiedBy = user._id;
    }
    student.previousSchool = next.previousSchool;
  }

  if (v["student.admissionDate"]) {
    const date = new Date(`${toDay(v["student.admissionDate"], "Admission date")}T00:00:00.000Z`);
    if (date > new Date()) throw new Error("Admission date cannot be in the future");
    student.admissionDate = date;
    const first = student.classHistory.find((h) => h.action === "enrolled");
    if (first) first.date = date;
    const year = school.academicYears.find((y) => y.year.startsWith(String(date.getUTCFullYear())))?.year;
    if (year && !student.admissionYearOverridden) {
      student.enrolledAcademicYear = year;
      if (first) first.academicYear = year;
    }
  }

  if (Object.keys(foreign).length) {
    const record =
      (await StudentForeign.findOne({ student: student._id })) || new StudentForeign({ student: student._id });
    const { history, ...previous } = record.toObject();
    if (foreign.documentType) {
      foreign.documentType = DOC_TYPES[norm(foreign.documentType)];
      if (!foreign.documentType) throw new Error("ID document type must be Passport, Alien ID or Other");
    }
    if (foreign.documentNumber) foreign.documentNumber = foreign.documentNumber.replace(/\s+/g, "").toUpperCase();
    if (foreign.permitExpiry) foreign.permitExpiry = toDay(foreign.permitExpiry, "Permit expiry");
    record.set({ ...foreign, isForeign: true });

    if (!record.countryOfOrigin || !record.nationality || !record.documentType || !record.documentNumber) {
      throw new Error("Foreign student needs country, nationality, document type and number");
    }
    if (/^kenyan?$/i.test(record.nationality)) throw new Error("A Kenyan citizen should not be marked as foreign");
    const taken = await StudentForeign.exists({
      student: { $ne: student._id },
      countryOfOrigin: record.countryOfOrigin,
      documentType: record.documentType,
      documentNumber: record.documentNumber,
    });
    if (taken) throw new Error("That document number belongs to another learner");
    if (!record.isNew && record.isModified()) {
      record.history.push({ changedAt: new Date(), changedBy: user._id, previous });
    }
    saves.push(record);
  }

  if (Object.keys(medical).length) {
    if (medical.emergencyContactPhone) {
      const phone = normalizePhone(medical.emergencyContactPhone);
      if (!phone.ok) throw new Error("Emergency contact phone is not valid");
      medical.emergencyContactPhone = phone.value;
    }
    const record =
      (await StudentMedical.findOne({ student: student._id })) || new StudentMedical({ student: student._id });
    record.set(medical);
    saves.push(record);
  }

  await student.save();
  for (const doc of saves) await doc.save();
}

// POST /api/students/import/details  (file, fields, map?)
export const importDetails = async (req, res) => {
  try {
    const picked = pickExtras(req.body.fields, req.user);
    if (!req.file || !picked.length) return res.status(400).json({ message: "Choose a file and at least one detail" });
    // map = { sheetRow: admissionNumber } for learners that were just imported
    const map = req.body.map ? JSON.parse(req.body.map) : null;

    const found = await readSheet(req.file, picked);
    if (!found) return res.status(400).json({ message: "Couldn't find the header row" });
    const { sheet, headerRow, columns } = found;
    if (!map && !columns.adm) return res.status(400).json({ message: "The file needs an Admission No column" });
    if (!picked.some((f) => columns[f.id])) {
      return res.status(400).json({ message: "None of the chosen columns are in the file" });
    }
    if (sheet.rowCount - headerRow > 2000) return res.status(400).json({ message: "Use at most 2,000 rows" });

    const school = await School.getConfig();
    let updated = 0;
    const errors = [];

    for (let r = headerRow + 1; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      const adm = map ? map[r] : cellText(row.getCell(columns.adm).value);
      if (!adm) continue;

      const values = {};
      for (const f of picked) {
        if (!columns[f.id]) continue;
        const raw = row.getCell(columns[f.id]).value;
        const value = DATES.includes(f.id) && (raw instanceof Date || typeof raw === "number") ? raw : cellText(raw);
        if (value !== "") values[f.id] = value;
      }
      if (!Object.keys(values).length) continue;

      try {
        const student = await Student.findOne({ admissionNumber: adm })
          .collation({ locale: "en", strength: 2 })
          .select("+officialIdentifiers +previousSchool");
        if (!student) throw new Error("No learner has this admission number");
        await applyRow(student, values, req.user, school);
        updated++;
      } catch (err) {
        errors.push({ row: r, admissionNumber: adm, message: err.code === 11000 ? "Duplicate identifier" : err.message });
      }
    }

    await logAction({
      actor: req.user,
      action: "STUDENT_DETAILS_IMPORTED",
      targetType: "Student",
      details: { fileName: req.file.originalname, updated, failed: errors.length, fields: picked.map((f) => f.id) },
      req,
    });
    res.json({ updated, errors: errors.slice(0, 100) });
  } catch {
    res.status(500).json({ message: "Couldn't import the details" });
  }
};
