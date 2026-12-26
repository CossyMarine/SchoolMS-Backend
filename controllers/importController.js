// controllers/importController.js
// Student import is a two-step flow so nothing is saved until the admin has reviewed it:
//   POST /api/students/import/validate  (file upload OR { rows } JSON)  -> per-row preview, nothing saved
//   POST /api/students/import/commit    { rows, skipInvalid }           -> re-validates, saves in ONE transaction
//   GET  /api/students/import/template                                  -> styled .xlsx with this school's classes
// Teacher import (bottom of file) is unchanged.
import ExcelJS from "exceljs";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { Readable } from "stream";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import User from "../models/User.js";
import Class from "../models/Class.js";
import Dorm from "../models/Dorm.js";
import School from "../models/School.js";
import Counter from "../models/Counter.js";
import { formatAdmission } from "../utils/admissionNumber.js";
import { logAction } from "../models/AuditLog.js";
import { billNewStudents } from "./feeStructureController.js";
import { FIELDS, FIELD_KEYS, clean, norm, fieldForHeader, dobFromCell, validateStudentRows } from "../utils/studentImportRules.js";
import { prepareImportBeds } from "../utils/dormAllocation.js";

const MAX_ROWS = 2000;
const NON_DATA_SHEETS = ["instructions", "lists", "example", "examples"];
const fail = (status, message) => Object.assign(new Error(message), { status });
const streamNames = (c) => (c.streams || []).map((s) => (typeof s === "string" ? s : s.name));

/* ===================================================================
   Reading the file
=================================================================== */

// ExcelJS returns objects (not strings) for hyperlinks, rich text and formulas.
const cellText = (c) => {
  const v = c?.value;
  if (v == null) return "";
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    if (v.richText) return v.richText.map((r) => r.text).join("").trim();
    return String(v.text ?? v.result ?? "").trim();
  }
  return String(v).trim();
};

async function loadSheet(file) {
  const name = (file.originalname || "").toLowerCase();
  const wb = new ExcelJS.Workbook();
  if (name.endsWith(".csv")) await wb.csv.read(Readable.from(file.buffer));
  else if (name.endsWith(".xlsx")) await wb.xlsx.load(file.buffer);
  else throw fail(400, "Please upload an .xlsx or .csv file (save older .xls files as .xlsx first)");

  const sheet =
    wb.worksheets.find((s) => s.name.toLowerCase() === "students") ||
    wb.worksheets.find((s) => !NON_DATA_SHEETS.includes(s.name.toLowerCase()) && s.rowCount > 0);
  if (!sheet) throw fail(400, "The file has no data sheet");
  return sheet;
}

// The header row isn't always row 1 (people add titles), so look through the first 10 rows
// for the first one that has at least two recognisable column names.
function findHeader(sheet) {
  for (let r = 1; r <= Math.min(10, sheet.rowCount); r++) {
    const map = {};
    const ignored = [];
    sheet.getRow(r).eachCell((cell, col) => {
      const text = cellText(cell);
      if (!text) return;
      const field = fieldForHeader(text);
      if (field && !map[field]) map[field] = { col, header: text };
      else ignored.push(text);
    });
    if (Object.keys(map).length >= 2) return { rowNumber: r, map, ignored };
  }
  throw fail(400, "Couldn't find a header row. Use the template, or make sure the first row has names like First Name, Last Name and Class.");
}

function readRows(sheet, header) {
  const rows = [];
  for (let r = header.rowNumber + 1; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    const obj = { row: r };
    let any = false;
    FIELD_KEYS.forEach((k) => {
      const h = header.map[k];
      if (!h) return (obj[k] = "");
      const cell = row.getCell(h.col);
      const v = k === "dateOfBirth" ? dobFromCell(cell.value instanceof Date || typeof cell.value === "number" ? cell.value : cellText(cell)) : cellText(cell);
      obj[k] = v;
      if (clean(v)) any = true;
    });
    if (!any) continue; // blank row
    rows.push(obj);
    if (rows.length > MAX_ROWS) throw fail(400, `Import at most ${MAX_ROWS.toLocaleString()} students at a time — split the file`);
  }
  return rows;
}

/* ===================================================================
   Validation context — everything the pure rules need, loaded once
=================================================================== */

async function loadContext() {
  const [school, classes, dorms, existing, counts] = await Promise.all([
    School.getConfig(),
    Class.find().lean(),
    Dorm.find({ isActive: true }).sort({ createdAt: 1 }).lean(),
    Student.find().select("admissionNumber firstName lastName dateOfBirth class").lean(),
    Student.aggregate([{ $match: { status: "active" } }, { $group: { _id: { c: "$class", s: { $ifNull: ["$stream", ""] } }, n: { $sum: 1 } } }]),
  ]);

  const admissions = new Map();
  const people = new Map();
  existing.forEach((s) => {
    admissions.set(s.admissionNumber.toLowerCase(), `${s.firstName} ${s.lastName}`);
    const base = `${s.firstName}|${s.lastName}`.toLowerCase();
    const key = s.dateOfBirth ? `${base}|${s.dateOfBirth.toISOString().slice(0, 10)}` : `${base}||${s.class}`;
    people.set(key, s.admissionNumber);
  });

  return {
    school,
    classes,
    dorms,
    admissions,
    people,
    counts: new Map(counts.map((c) => [`${c._id.c}|${c._id.s}`, c.n])),
    settings: school.admissionSettings || {},
    year: school.academicYears.find((y) => y.isCurrent)?.year || null,
  };
}

const pickFields = (r) => Object.fromEntries([["row", r.row], ...FIELD_KEYS.map((k) => [k, r[k] ?? ""])]);
const rowsFromBody = (req) => {
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || !rows.length) throw fail(400, "No rows to check");
  if (rows.length > MAX_ROWS) throw fail(400, `Import at most ${MAX_ROWS.toLocaleString()} students at a time`);
  return rows.map(pickFields);
};

const sendError = (res, err) =>
  res.status(err.status || 500).json({ message: err.status ? err.message : "Import failed", error: err.status ? undefined : err.message });

/* ===================================================================
   POST /api/students/import/validate
   Upload a file (multipart, field "file") or re-check edited rows ({ rows }).
=================================================================== */
export const validateStudentImport = async (req, res) => {
  try {
    const ctx = await loadContext();
    let input;
    let headers = null;
    let fileName = null;

    if (req.file) {
      const sheet = await loadSheet(req.file);
      const header = findHeader(sheet);
      const mapped = Object.keys(header.map);
      const missing = [];
      if (!header.map.className) missing.push("Class");
      if (!(header.map.firstName && header.map.lastName) && !header.map.fullName) missing.push("First Name and Last Name (or Full Name)");
      if (missing.length) throw fail(400, `Required column${missing.length > 1 ? "s" : ""} not found: ${missing.join(", ")}`);

      input = readRows(sheet, header);
      if (!input.length) throw fail(400, "The sheet has a header but no student rows");
      fileName = req.file.originalname;
      headers = {
        sheet: sheet.name,
        headerRow: header.rowNumber,
        recognised: mapped.map((k) => ({ field: k, label: FIELDS[k].label, header: header.map[k].header })),
        ignored: header.ignored,
      };
    } else {
      input = rowsFromBody(req);
    }

    const { rows, summary } = validateStudentRows(input, ctx);

    let nextAdmissionNumber = null;
    if (ctx.year) {
      const seq = await Counter.peekNextSequence(`admission-${ctx.year}`);
      nextAdmissionNumber = formatAdmission(ctx.school.admissionNumberFormat, ctx.year, seq);
    }

    res.json({
      fileName,
      headers,
      rows,
      summary: { ...summary, nextAdmissionNumber },
      settings: { genderMode: ctx.settings.genderMode || "askEachTime", dormMode: ctx.settings.dormMode || "none", academicYear: ctx.year },
    });
  } catch (err) {
    sendError(res, err);
  }
};

/* ===================================================================
   POST /api/students/import/commit   { rows, skipInvalid = true, fileName }
   Re-validates server-side (never trusts the preview), reserves admission numbers,
   then inserts every accepted student in ONE transaction: all saved, or none.
=================================================================== */
export const commitStudentImport = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const input = rowsFromBody(req);
    const skipInvalid = req.body.skipInvalid !== false;

    const ctx = await loadContext();
    const { rows } = validateStudentRows(input, ctx);
    const bad = rows.filter((r) => r.status === "error");
    const good = rows.filter((r) => r.status !== "error");

    if (bad.length && !skipInvalid) throw fail(400, `${bad.length} row${bad.length === 1 ? " has" : "s have"} errors. Fix them or choose to skip them.`);
    if (!good.length) throw fail(400, "There are no valid rows to import");

    // admission numbers: keep the ones supplied, generate the rest (skipping any already taken)
    const taken = new Set(ctx.admissions.keys());
    good.forEach((r) => r.admissionNumber && taken.add(r.admissionNumber.toLowerCase()));
    for (const r of good) {
      if (r.admissionNumber) continue;
      let adm;
      do {
        const seq = await Counter.nextSequence(`admission-${ctx.year}`);
        adm = formatAdmission(ctx.school.admissionNumberFormat, ctx.year, seq);
      } while (taken.has(adm.toLowerCase()));
      taken.add(adm.toLowerCase());
      r.admissionNumber = adm;
    }

    const docs = good.map((r) => {
      const guardians = [];
      if (r.guardianName || r.guardianPhone || r.guardianEmail) {
        guardians.push({
          name: r.guardianName || "Guardian",
          relationship: r.guardianRelationship || "Guardian",
          phone: r.guardianPhone || undefined,
          email: r.guardianEmail ? r.guardianEmail.toLowerCase() : undefined,
          isPrimaryContact: true,
        });
      }
      if (r.guardian2Name || r.guardian2Phone) {
        guardians.push({
          name: r.guardian2Name || "Guardian",
          relationship: r.guardian2Relationship || "Guardian",
          phone: r.guardian2Phone || undefined,
          isPrimaryContact: false,
        });
      }
      return {
        admissionNumber: r.admissionNumber,
        firstName: r.firstName,
        lastName: r.lastName,
        dateOfBirth: r.dateOfBirth ? new Date(`${r.dateOfBirth}T00:00:00.000Z`) : undefined,
        gender: r.gender || undefined,
        class: r.resolved.classId,
        stream: r.resolved.stream || undefined,
        dorm: r.resolved.dormId || null,
        guardians,
        status: "active",
        enrolledAcademicYear: ctx.year || undefined,
        classHistory: [{ class: r.resolved.classId, stream: r.resolved.stream || undefined, academicYear: ctx.year || undefined, action: "enrolled" }],
      };
    });

     await prepareImportBeds(docs);
    await session.withTransaction(async () => {
      await Student.insertMany(docs, { session });
    });

    await logAction({
      actor: req.user,
      action: "STUDENTS_IMPORTED",
      targetType: "Student",
      details: {
        fileName: req.body.fileName || null,
        imported: docs.length,
        skipped: bad.length,
        firstAdmission: docs[0].admissionNumber,
        lastAdmission: docs[docs.length - 1].admissionNumber,
      },
      req,
    });

    const newIds = await Student.find({ admissionNumber: { $in: docs.map((d) => d.admissionNumber) } }).distinct("_id");
    const billing = await billNewStudents(newIds, req);

    res.status(201).json({
      billing,
      message: `Imported ${docs.length} student${docs.length === 1 ? "" : "s"}`,
      imported: docs.length,
      skipped: bad.length,
      created: good.map((r) => ({
        row: r.row,
        admissionNumber: r.admissionNumber,
        name: `${r.firstName} ${r.lastName}`,
        className: `${r.className}${r.stream ? ` ${r.stream}` : ""}`,
      })),
      skippedRows: bad.map((r) => ({
        row: r.row,
        name: `${r.firstName} ${r.lastName}`.trim(),
        issues: r.issues.filter((i) => i.level === "error").map((i) => i.message),
      })),
    });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({ message: "An admission number was taken while you were importing. Nothing was saved — please re-check and try again." });
    }
    sendError(res, err);
  } finally {
    session.endSession();
  }
};

/* ===================================================================
   GET /api/students/import/template
   Live lists (classes, streams, dorms) so the dropdowns match this school.
=================================================================== */
export const downloadStudentTemplate = async (req, res) => {
  try {
    const [school, classes, dorms] = await Promise.all([
      School.getConfig(),
      Class.find().sort({ level: 1, order: 1, name: 1 }).lean(),
      Dorm.find({ isActive: true }).sort({ name: 1 }).lean(),
    ]);
    const { genderMode = "askEachTime", dormMode = "none" } = school.admissionSettings || {};

    const wb = new ExcelJS.Workbook();
    wb.creator = school.name;
    const ORANGE = "FFF97316";
    const head = (ws, required) => {
      const row = ws.getRow(1);
      row.height = 24;
      row.eachCell((c, i) => {
        c.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: required.includes(i) ? ORANGE : "FF64748B" } };
        c.alignment = { vertical: "middle", horizontal: "left" };
      });
      ws.views = [{ state: "frozen", ySplit: 1 }];
    };

    const columns = [
      { header: "Admission No", key: "adm", width: 18 },
      { header: "First Name", key: "first", width: 18 },
      { header: "Last Name", key: "last", width: 18 },
      { header: "Gender", key: "gender", width: 10 },
      { header: "Date of Birth", key: "dob", width: 16 },
      { header: "Class", key: "class", width: 16 },
      { header: "Stream", key: "stream", width: 12 },
      ...(dormMode === "multiple" ? [{ header: "Dorm", key: "dorm", width: 18 }] : []),
      { header: "Guardian Name", key: "gname", width: 22 },
      { header: "Guardian Relationship", key: "grel", width: 20 },
      { header: "Guardian Phone", key: "gphone", width: 18 },
      { header: "Guardian Email", key: "gemail", width: 24 },
      { header: "Guardian 2 Name", key: "g2name", width: 22 },
      { header: "Guardian 2 Phone", key: "g2phone", width: 18 },
    ];
    const col = (key) => columns.findIndex((c) => c.key === key) + 1;

    // sheets are created in tab order: Students, Instructions, Example, Lists
    const ws = wb.addWorksheet("Students");
    const ins = wb.addWorksheet("Instructions");
    const ex = wb.addWorksheet("Example");
    const lists = wb.addWorksheet("Lists");

    /* --- Students (the sheet people fill in) --- */
    ws.columns = columns;
    head(ws, [col("first"), col("last"), col("class"), ...(genderMode === "askEachTime" ? [col("gender")] : [])]);
    ws.getColumn(col("adm")).numFmt = "@";
    ws.getColumn(col("dob")).numFmt = "dd/mm/yyyy";
    ws.getColumn(col("gphone")).numFmt = "@";
    ws.getColumn(col("g2phone")).numFmt = "@";

    /* --- Lists --- */
    lists.columns = [
      { header: "Class", key: "c", width: 22 },
      { header: "Streams on that class", key: "s", width: 36 },
      { header: "Dorms", key: "d", width: 24 },
    ];
    head(lists, []);
    const n = Math.max(classes.length, dorms.length, 1);
    for (let i = 0; i < n; i++) {
      lists.addRow({
        c: classes[i]?.name || "",
        s: classes[i] ? streamNames(classes[i]).join(", ") || "(no streams)" : "",
        d: dorms[i]?.name || "",
      });
    }

    const lastClassRow = Math.max(2, classes.length + 1);
    const lastDormRow = Math.max(2, dorms.length + 1);
    for (let r = 2; r <= 501; r++) {
      ws.getCell(r, col("gender")).dataValidation = { type: "list", allowBlank: true, formulae: ['"Male,Female"'] };
      ws.getCell(r, col("class")).dataValidation = { type: "list", allowBlank: true, formulae: [`Lists!$A$2:$A$${lastClassRow}`] };
      if (dormMode === "multiple") {
        ws.getCell(r, col("dorm")).dataValidation = { type: "list", allowBlank: true, formulae: [`Lists!$C$2:$C$${lastDormRow}`] };
      }
    }

    /* --- Example (kept off the Students sheet so it can never be imported by accident) --- */
    ex.columns = columns;
    head(ex, []);
    const c0 = classes[0];
    const s0 = c0 ? streamNames(c0)[0] || "" : "";
    ex.addRow({ adm: "", first: "Amina", last: "Otieno", gender: "Female", dob: "05/03/2013", class: c0?.name || "Grade 7", stream: s0, dorm: dorms[0]?.name || "", gname: "Jane Otieno", grel: "Mother", gphone: "0712345678", gemail: "jane@example.com", g2name: "", g2phone: "" });
    ex.addRow({ adm: "ADM-2026-0450", first: "Brian", last: "Wanjiru", gender: "Male", dob: "11/09/2012", class: c0?.name || "Grade 7", stream: s0, dorm: "", gname: "Peter Wanjiru", grel: "Father", gphone: "+254 722 000 111", gemail: "", g2name: "Mary Wanjiru", g2phone: "0733000222" });

    /* --- Instructions --- */
    ins.getColumn(1).width = 110;
    const lines = [
      ["How to import students", true],
      ["1. Fill in the Students sheet — one student per row. Orange headings are required; grey ones are optional.", false],
      ["2. Leave Admission No blank to have the system number students automatically; type your own numbers if you already have them.", false],
      ["3. Class and Stream must match the Lists sheet (the Class column has a dropdown). Classes with streams need a stream.", false],
      ["4. Dates can be typed as 05/03/2013 (day first). Phones can be 0712345678 or +254712345678.", false],
      [genderMode === "askEachTime" ? "5. Gender is required (Male / Female)." : `5. This school admits ${genderMode === "allMale" ? "boys" : "girls"} only — Gender is filled in automatically.`, false],
      [dormMode === "multiple" ? "6. Dorm is optional — leave blank for day scholars." : dormMode === "single" ? "6. Everyone is placed in the school's dorm automatically." : "6. This school has no boarding, so there is no Dorm column.", false],
      ["7. Upload the file on the Students page. You'll see a full preview and can fix problems before anything is saved.", false],
      ["The Example sheet is only a guide — it is never imported.", false],
    ];
    lines.forEach(([t, bold], i) => {
      const c = ins.getCell(i + 1, 1);
      c.value = t;
      c.font = { bold, size: bold ? 14 : 11 };
      c.alignment = { wrapText: true, vertical: "top" };
    });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="student-import-template.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
  }
};

/* ===================================================================
   Teachers — same dry-run/validate/insert pattern (unchanged)
   Columns (matched by header name, in any order): staffId | fullName | email | phone
=================================================================== */
export const importTeachers = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(req.file.buffer);
    const sheet = workbook.worksheets[0];

    const col = {};
    sheet.getRow(1).eachCell((cell, i) => {
      col[norm(cellText(cell))] = i;
    });
    const text = (row, fallback, ...names) => {
      const key = names.map(norm).find((n) => col[n]);
      return cellText(row.getCell(key ? col[key] : fallback));
    };

    const existingStaffIds = new Set((await Teacher.find({}, "staffId")).map((t) => t.staffId));
    const existingEmails = new Set((await User.find({}, "email")).map((u) => u.email));

    const errors = [];
    const validRows = [];
    const seenStaffIds = new Set();

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;

      const staffId = text(row, 1, "staffId", "staffNo", "staffNumber");
      const fullName = text(row, 2, "fullName", "name");
      const email = text(row, 3, "email").toLowerCase();
      const phone = text(row, 4, "phone", "phoneNumber");

      if (!staffId && !fullName && !email && !phone) return;

      const rowErrors = [];
      if (!staffId) rowErrors.push("Missing staff ID");
      if (!fullName) rowErrors.push("Missing full name");
      if (staffId && (existingStaffIds.has(staffId) || seenStaffIds.has(staffId))) rowErrors.push(`Duplicate staff ID: ${staffId}`);
      if (email && existingEmails.has(email)) rowErrors.push(`Email already registered: ${email}`);
      if (staffId) seenStaffIds.add(staffId);

      if (rowErrors.length) errors.push({ row: rowNumber, staffId, errors: rowErrors });
      else validRows.push({ staffId, fullName, email, phone });
    });

    if (req.query.dryRun === "true") {
      return res.json({ totalRows: validRows.length + errors.length, validCount: validRows.length, errorCount: errors.length, errors });
    }

    const createdTeachers = [];
    for (const row of validRows) {
      const tempPassword = Math.random().toString(36).slice(-8);
      const user = await User.create({
        fullName: row.fullName,
        email: row.email || undefined,
        phone: row.phone || undefined,
        password: await bcrypt.hash(tempPassword, 10),
        role: "teacher",
      });
      const teacher = await Teacher.create({ user: user._id, staffId: row.staffId, assignments: [] });
      createdTeachers.push(teacher);
      // TODO: send tempPassword via messaging module once built
    }

    res.json({ message: `Imported ${createdTeachers.length} teachers`, importedCount: createdTeachers.length, errorCount: errors.length, errors });
  } catch (err) {
    res.status(500).json({ message: "Import failed", error: err.message });
  }
};
