// controllers/importController.js
import ExcelJS from "exceljs";
import bcrypt from "bcryptjs";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import User from "../models/User.js";
import Class from "../models/Class.js";

// Streams may be stored as plain strings or as objects with a name field
const streamNames = (c) => (c.streams || []).map((s) => (typeof s === "string" ? s : s.name));

// Reads a cell as plain text. ExcelJS returns objects (not strings) for
// hyperlinks, rich text, and formulas, so String(value) would give "[object Object]".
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

// Normalises header names so "Admission No.", "admission_no", "ADMISSION NO" all match
const norm = (s) => String(s).toLowerCase().replace(/[^a-z]/g, "");

// Builds a header-name -> column-index map from row 1 and returns a getter.
// getter(row, fallbackIndex, ...headerNames) finds the column by header name,
// and falls back to the original fixed column position if no header matches.
const buildReader = (sheet) => {
  const col = {};
  sheet.getRow(1).eachCell((cell, i) => {
    col[norm(cellText(cell))] = i;
  });

  const index = (fallback, names) => {
    const key = names.map(norm).find((n) => col[n]);
    return key ? col[key] : fallback;
  };

  const text = (row, fallback, ...names) => cellText(row.getCell(index(fallback, names)));
  const raw = (row, fallback, ...names) => row.getCell(index(fallback, names)).value;

  return { text, raw };
};

// Expected columns for student import sheet (matched by header name, in any order):
// admissionNumber | firstName | lastName | dateOfBirth | gender | className | stream | guardianName | guardianPhone

// POST /api/import/students  (multipart file upload, field name "file")
export const importStudents = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(req.file.buffer);
    const sheet = workbook.worksheets[0];
    const { text, raw } = buildReader(sheet);

    const classes = await Class.find();
    const classByName = new Map(classes.map((c) => [c.name.toLowerCase(), c]));
    const existingAdmissionNumbers = new Set(
      (await Student.find({}, "admissionNumber")).map((s) => s.admissionNumber)
    );

    const errors = [];
    const validRows = [];
    const seenInFile = new Set();

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // header row

      const admissionNumber = text(row, 1, "admissionNumber", "admissionNo", "adm");
      const firstName = text(row, 2, "firstName");
      const lastName = text(row, 3, "lastName");
      const dateOfBirthRaw = raw(row, 4, "dateOfBirth", "dob");
      const gender = text(row, 5, "gender").toLowerCase();
      const className = text(row, 6, "className", "class");
      const stream = text(row, 7, "stream");
      const guardianName = text(row, 8, "guardianName");
      const guardianPhone = text(row, 9, "guardianPhone");

      // Skip completely empty rows instead of reporting them as errors
      if (!admissionNumber && !firstName && !lastName && !className) return;

      // Safely parse the date of birth (Date object, string, or Excel serial text)
      let dateOfBirth;
      if (dateOfBirthRaw) {
        const parsed =
          dateOfBirthRaw instanceof Date
            ? dateOfBirthRaw
            : new Date(typeof dateOfBirthRaw === "object" ? cellText({ value: dateOfBirthRaw }) : dateOfBirthRaw);
        if (!isNaN(parsed.getTime())) dateOfBirth = parsed;
      }

      const rowErrors = [];
      if (!admissionNumber) rowErrors.push("Missing admission number");
      if (!firstName || !lastName) rowErrors.push("Missing first/last name");
      if (!className) rowErrors.push("Missing class");

      if (admissionNumber && existingAdmissionNumbers.has(admissionNumber)) {
        rowErrors.push(`Duplicate admission number in database: ${admissionNumber}`);
      }
      if (admissionNumber && seenInFile.has(admissionNumber)) {
        rowErrors.push(`Duplicate admission number within file: ${admissionNumber}`);
      }
      if (admissionNumber) seenInFile.add(admissionNumber);

      const classDoc = classByName.get(className.toLowerCase());
      if (className && !classDoc) {
        rowErrors.push(`Invalid class: "${className}" does not exist — create it first`);
      }
      if (classDoc && stream && !streamNames(classDoc).includes(stream)) {
        rowErrors.push(`Invalid stream "${stream}" for class "${className}"`);
      }

      if (rowErrors.length) {
        errors.push({ row: rowNumber, admissionNumber, errors: rowErrors });
      } else {
        validRows.push({
          admissionNumber,
          firstName,
          lastName,
          dateOfBirth,
          gender: ["male", "female"].includes(gender) ? gender : undefined,
          class: classDoc._id,
          stream,
          guardians: guardianName
            ? [{ name: guardianName, phone: guardianPhone, relationship: "Guardian", isPrimaryContact: true }]
            : [],
          status: "active",
          classHistory: [{ class: classDoc._id, stream, action: "enrolled" }],
        });
      }
    });

    // Dry-run mode: return validation results without saving, so the admin can review first
    if (req.query.dryRun === "true") {
      return res.json({
        totalRows: validRows.length + errors.length,
        validCount: validRows.length,
        errorCount: errors.length,
        errors,
      });
    }

    if (validRows.length === 0) {
      return res.status(400).json({ message: "No valid rows to import", errors });
    }

    const inserted = await Student.insertMany(validRows, { ordered: false });

    res.json({
      message: `Imported ${inserted.length} students`,
      importedCount: inserted.length,
      errorCount: errors.length,
      errors, // still return skipped rows so admin can fix and re-upload just those
    });
  } catch (err) {
    res.status(500).json({ message: "Import failed", error: err.message });
  }
};

// POST /api/import/teachers — same dry-run/validate/insert pattern
// Columns (matched by header name, in any order): staffId | fullName | email | phone
export const importTeachers = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(req.file.buffer);
    const sheet = workbook.worksheets[0];
    const { text } = buildReader(sheet);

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

      // Skip completely empty rows
      if (!staffId && !fullName && !email && !phone) return;

      const rowErrors = [];
      if (!staffId) rowErrors.push("Missing staff ID");
      if (!fullName) rowErrors.push("Missing full name");
      if (staffId && (existingStaffIds.has(staffId) || seenStaffIds.has(staffId))) {
        rowErrors.push(`Duplicate staff ID: ${staffId}`);
      }
      if (email && existingEmails.has(email)) {
        rowErrors.push(`Email already registered: ${email}`);
      }
      if (staffId) seenStaffIds.add(staffId);

      if (rowErrors.length) {
        errors.push({ row: rowNumber, staffId, errors: rowErrors });
      } else {
        validRows.push({ staffId, fullName, email, phone });
      }
    });

    if (req.query.dryRun === "true") {
      return res.json({
        totalRows: validRows.length + errors.length,
        validCount: validRows.length,
        errorCount: errors.length,
        errors,
      });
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

    res.json({
      message: `Imported ${createdTeachers.length} teachers`,
      importedCount: createdTeachers.length,
      errorCount: errors.length,
      errors,
    });
  } catch (err) {
    res.status(500).json({ message: "Import failed", error: err.message });
  }
};
