// controllers/guardianImportController.js
import ExcelJS from "exceljs";
import { Readable } from "stream";
import Student from "../models/Student.js";
import { logAction } from "../models/AuditLog.js";
import { normalizePhone, phoneVariants } from "../utils/phone.js";
import { linkParentAccounts } from "../utils/guardians.js";

const text = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const relation = (v) => {
  const r = text(v).toLowerCase();
  if (["mother", "mum", "mom"].includes(r)) return "Mother";
  if (["father", "dad"].includes(r)) return "Father";
  return text(v) || "Guardian";
};

async function readRows(file) {
  const wb = new ExcelJS.Workbook();
  if (/\.csv$/i.test(file.originalname)) await wb.csv.read(Readable.from(file.buffer), { map: (v) => v });
  else await wb.xlsx.load(file.buffer);
  const ws = wb.worksheets[0];
  const col = {};
  ws.getRow(1).eachCell((c, i) => (col[text(c.text).toLowerCase().replace(/[^a-z]/g, "")] = i));
  if (!col.admno || !col.name || !col.phone) throw { status: 400, message: "The file needs Adm No, Name and Phone columns" };

  const rows = [];
  ws.eachRow((r, n) => {
    if (n === 1) return;
    const get = (k) => (col[k] ? text(r.getCell(col[k]).text) : "");
    const row = { row: n, adm: get("admno"), name: get("name"), phone: get("phone"), email: get("email").toLowerCase(), relationship: relation(get("relationship")) };
    if (row.name || row.phone) rows.push(row); // skips exported "NO GUARDIAN" rows
  });
  return rows;
}

// POST /api/students/guardians/import  (file, commit=true|false, createLogins=true|false)
export const importGuardians = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "Choose an .xlsx or .csv file" });
    const rows = await readRows(req.file);
    const commit = req.body.commit === "true";
    const createLogin = req.body.createLogins === "true";
    const students = await Student.find({ admissionNumber: { $in: rows.map((r) => r.adm) } });
    const byAdm = new Map(students.map((s) => [s.admissionNumber, s]));

    const results = [];
    const changed = new Set();
    for (const r of rows) {
      const student = byAdm.get(r.adm);
      const phone = normalizePhone(r.phone);
      const error = !student ? "Admission number not found"
        : !r.name ? "Name is missing"
        : !r.phone || !phone.ok ? "Phone number is missing or invalid"
        : r.email && !/^\S+@\S+\.\S+$/.test(r.email) ? "Email is invalid" : null;
      if (error) {
        results.push({ row: r.row, admissionNumber: r.adm, name: r.name, action: "error", message: error });
        continue;
      }

      const variants = phoneVariants(phone.value);
      let g = student.guardians.find((x) => variants.includes(x.phone));
      if (!g && ["Mother", "Father"].includes(r.relationship)) {
        g = student.guardians.find((x) => relation(x.relationship) === r.relationship);
        if (g) g.user = undefined; // a new number must not keep the old login
      }
      const action = g ? "update" : "add";
      const data = { name: r.name, relationship: r.relationship, phone: phone.value, ...(r.email && { email: r.email }) };
      if (g) Object.assign(g, data);
      else student.guardians.push({ ...data, isPrimaryContact: !student.guardians.length });
      changed.add(student);
      results.push({ row: r.row, admissionNumber: r.adm, name: r.name, relationship: r.relationship, action });
    }

    const warnings = [];
    if (commit) {
      for (const student of changed) {
        const linked = await linkParentAccounts(
          student.guardians.map((g) => ({ ...g.toObject(), createLogin }))
        );
        student.guardians = linked.docs;
        warnings.push(...linked.warnings);
        try {
          await student.save();
        } catch {
          warnings.push(`${student.admissionNumber} could not be saved`);
        }
      }
      await logAction({
        actor: req.user, action: "GUARDIANS_IMPORTED", targetType: "Student",
        details: { students: changed.size, rows: results.length }, req,
      });
    }
    res.json({ committed: commit, rows: results, warnings });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.status ? err.message : "Guardian import failed" });
  }
};

const groupOf = (guardians = []) => {
  const real = guardians.filter((g) => g.name || g.phone);
  if (!real.length) return "none";
  const rel = real.map((g) => relation(g.relationship));
  const mother = rel.includes("Mother");
  const father = rel.includes("Father");
  return mother && father ? "both" : mother ? "motherOnly" : father ? "fatherOnly" : "other";
};

// GET /api/students/guardians/summary?group=none|both|motherOnly|fatherOnly|other
export const guardianSummary = async (req, res) => {
  try {
    const students = await Student.find({ status: { $in: ["active", "suspended"] } })
      .select("admissionNumber firstName lastName gender boardingStatus dorm class stream guardians")
      .lean();
    const counts = { total: students.length, boys: 0, girls: 0, boarders: 0, day: 0, both: 0, motherOnly: 0, fatherOnly: 0, other: 0, none: 0 };
    const ids = [];
    for (const s of students) {
      const group = groupOf(s.guardians);
      counts[group]++;
      if (s.gender === "male") counts.boys++;
      if (s.gender === "female") counts.girls++;
      const boarder = s.boardingStatus ? s.boardingStatus === "boarder" : !!s.dorm;
      counts[boarder ? "boarders" : "day"]++;
      if (group === req.query.group) ids.push(s._id);
    }
    res.json({ counts, ids });
  } catch {
    res.status(500).json({ message: "Failed to load guardian summary" });
  }
};
