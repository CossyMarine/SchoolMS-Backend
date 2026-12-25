// controllers/studentExportController.js
// GET /api/students/export?search=&classId=&stream=&status=active|all|...&fee=owing|cleared&groups=admission,guardians,fees&format=xlsx|csv
// Server-side so it is never cut off at the list limit. Column headers match the import template,
// so an exported file can be re-imported (extra columns such as Age/Status are simply ignored).
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import Student from "../models/Student.js";
import School from "../models/School.js";
import FeeInvoice from "../models/FeeInvoice.js";
import { logAction } from "../models/AuditLog.js";

const STATUSES = ["active", "transferred", "graduated", "suspended", "archived"];
const MAX_EXPORT = 20000;
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const ageOf = (d) => (d ? Math.floor((Date.now() - new Date(d)) / (365.25 * 864e5)) : "");

// stop spreadsheet formula injection in CSV, but leave real phone numbers (+254…) alone
const csvCell = (v) => {
  let s = String(v ?? "");
  const looksNumeric = /^[+-]?[\d\s().-]+$/.test(s);
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !looksNumeric)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

export const exportStudents = async (req, res) => {
  try {
    const { search, classId, stream, status = "active", fee, format = "xlsx" } = req.query;
    const groups = new Set(String(req.query.groups || "").split(",").map((g) => g.trim()).filter(Boolean));
    if (classId && !mongoose.isValidObjectId(classId)) return res.status(400).json({ message: "Invalid class" });

    const filter = {};
    if (classId) filter.class = classId;
    if (stream) filter.stream = stream;
    if (status !== "all") filter.status = STATUSES.includes(status) ? status : "active";

    const tokens = String(search || "").trim().split(/\s+/).filter(Boolean);
    if (tokens.length) {
      filter.$and = tokens.map((t) => {
        const rx = new RegExp(escapeRegex(t), "i");
        return { $or: [{ firstName: rx }, { lastName: rx }, { admissionNumber: rx }, { "guardians.name": rx }] };
      });
    }

    const school = await School.getConfig();
    const year = school.academicYears.find((y) => y.isCurrent)?.year || null;

    const query = Student.find(filter)
      .populate("class", "name level")
      .populate("dorm", "name")
      .sort({ lastName: 1, firstName: 1 })
      .limit(MAX_EXPORT);
    if (groups.has("admission")) query.select("+officialIdentifiers +previousSchool");
    let students = await query.lean();

    const needFees = groups.has("fees") || fee === "owing" || fee === "cleared";
    const fees = new Map();
    if (needFees && students.length) {
      const match = { student: { $in: students.map((s) => s._id) } };
      if (year) match.academicYear = year;
      const rows = await FeeInvoice.aggregate([
        { $match: match },
        { $group: { _id: "$student", billed: { $sum: "$totalExpected" }, paid: { $sum: "$totalPaid" } } },
      ]);
      rows.forEach((r) => fees.set(String(r._id), { billed: r.billed, paid: r.paid, balance: Math.max(0, r.billed - r.paid) }));
    }
    if (fee === "owing") students = students.filter((s) => (fees.get(String(s._id))?.balance || 0) > 0);
    if (fee === "cleared") students = students.filter((s) => fees.has(String(s._id)) && fees.get(String(s._id)).balance <= 0);

    const g1 = (s) => s.guardians?.find((g) => g.isPrimaryContact) || s.guardians?.[0];
    const g2 = (s) => s.guardians?.find((g) => g !== g1(s));
    const feeOf = (s) => fees.get(String(s._id));
    const id = (key) => (s) => s.officialIdentifiers?.[key] || "";
    const prev = (key) => (s) => s.previousSchool?.[key] || "";

    // [header, width, group, value(student, forCsv)]
    const cols = [
      ["Admission No", 16, "base", (s) => s.admissionNumber],
      ["First Name", 16, "base", (s) => s.firstName],
      ["Last Name", 16, "base", (s) => s.lastName],
      ["Gender", 9, "base", (s) => cap(s.gender)],
      ["Date of Birth", 14, "base", (s, csv) => (s.dateOfBirth ? (csv ? iso(s.dateOfBirth) : new Date(s.dateOfBirth)) : "")],
      ["Age", 6, "base", (s) => ageOf(s.dateOfBirth)],
      ["Class", 14, "base", (s) => s.class?.name || ""],
      ["Stream", 11, "base", (s) => s.stream || ""],
      ["Dorm", 16, "base", (s) => s.dorm?.name || ""],
      ["Status", 12, "base", (s) => cap(s.status)],
      ["Admission Date", 14, "admission", (s, csv) => (s.admissionDate ? (csv ? iso(s.admissionDate) : new Date(s.admissionDate)) : "")],
      ["Enrolled Year", 13, "admission", (s) => s.enrolledAcademicYear || ""],
      ["Role / Title", 18, "admission", (s) => s.displayRole || ""],
      ["UPI", 16, "admission", id("upi")],
      ["Legacy NEMIS No", 16, "admission", id("legacyNemisNo")],
      ["KEMIS Registration", 18, "admission", (s) => cap(s.officialIdentifiers?.registrationStatus || "pending")],
      ["KEMIS Verification", 18, "admission", (s) => cap(s.officialIdentifiers?.verificationStatus || "unverified")],
      ["Birth Cert Entry No", 20, "admission", id("birthCertEntryNo")],
      ["Birth Cert Serial No", 20, "admission", id("birthCertSerialNo")],
      ["Assessment No", 16, "admission", id("assessmentNo")],
      ["KPSEA No", 16, "admission", id("kpseaNo")],
      ["KJSEA No", 16, "admission", id("kjseaNo")],
      ["Previous School", 24, "admission", prev("name")],
      ["Previous School Code", 20, "admission", prev("code")],
      ["Previous Class", 16, "admission", prev("lastClass")],
      ["Transfer Date", 14, "admission", (s) => iso(s.previousSchool?.transferDate)],
      ["Guardian Name", 22, "guardians", (s) => g1(s)?.name || ""],
      ["Guardian Relationship", 20, "guardians", (s) => g1(s)?.relationship || ""],
      ["Guardian Phone", 17, "guardians", (s) => g1(s)?.phone || ""],
      ["Guardian Email", 24, "guardians", (s) => g1(s)?.email || ""],
      ["Guardian 2 Name", 22, "guardians", (s) => g2(s)?.name || ""],
      ["Guardian 2 Phone", 17, "guardians", (s) => g2(s)?.phone || ""],
      ["Fee Billed", 13, "fees", (s) => feeOf(s)?.billed ?? ""],
      ["Fee Paid", 13, "fees", (s) => feeOf(s)?.paid ?? ""],
      ["Fee Balance", 13, "fees", (s) => feeOf(s)?.balance ?? ""],
      ["Fee Status", 12, "fees", (s) => { const f = feeOf(s); return !f ? "No invoice" : f.balance > 0 ? "Owing" : "Cleared"; }],
    ].filter(([, , g]) => g === "base" || groups.has(g));

    const stamp = new Date().toISOString().slice(0, 10);
    await logAction({
      actor: req.user,
      action: "STUDENTS_EXPORTED",
      targetType: "Student",
      details: { count: students.length, format, status, classId: classId || null, fee: fee || null, groups: [...groups] },
      req,
    });

    /* ------------------------------- CSV ------------------------------- */
    if (format === "csv") {
      const lines = [cols.map(([h]) => csvCell(h)).join(",")];
      students.forEach((s) => lines.push(cols.map(([, , , v]) => csvCell(v(s, true))).join(",")));
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="students-${stamp}.csv"`);
      return res.send("\uFEFF" + lines.join("\r\n"));
    }

    /* ------------------------------ Excel ------------------------------ */
    const wb = new ExcelJS.Workbook();
    wb.creator = school.name;
    wb.created = new Date();

    const ws = wb.addWorksheet("Students");
    ws.columns = cols.map(([header, width]) => ({ header, width }));
    const hr = ws.getRow(1);
    hr.height = 24;
    hr.eachCell((c) => {
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF97316" } };
      c.alignment = { vertical: "middle" };
    });
    students.forEach((s) => ws.addRow(cols.map(([, , , v]) => v(s, false))));
    cols.forEach(([h], i) => {
      const c = ws.getColumn(i + 1);
      if (h === "Date of Birth" || h === "Admission Date") c.numFmt = "dd/mm/yyyy";
      if (h === "Guardian Phone" || h === "Guardian 2 Phone") c.numFmt = "@";
      if (h.startsWith("Fee ") && h !== "Fee Status") c.numFmt = "#,##0";
    });
    ws.views = [{ state: "frozen", ySplit: 1, xSplit: 3 }];
    if (cols.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };

    // Summary by class / stream
    const sum = wb.addWorksheet("Summary");
    const withFees = groups.has("fees");
    sum.columns = [
      { header: "Class", width: 18 },
      { header: "Stream", width: 12 },
      { header: "Students", width: 11 },
      { header: "Male", width: 8 },
      { header: "Female", width: 8 },
      ...(withFees ? [{ header: "Billed", width: 14 }, { header: "Paid", width: 14 }, { header: "Balance", width: 14 }] : []),
    ];
    sum.getRow(1).eachCell((c) => {
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF64748B" } };
    });
    const by = new Map();
    students.forEach((s) => {
      const k = `${s.class?.name || "—"}|${s.stream || ""}`;
      const a = by.get(k) || { n: 0, m: 0, f: 0, billed: 0, paid: 0, bal: 0 };
      a.n++;
      if (s.gender === "male") a.m++;
      if (s.gender === "female") a.f++;
      const f = feeOf(s);
      if (f) { a.billed += f.billed; a.paid += f.paid; a.bal += f.balance; }
      by.set(k, a);
    });
    [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).forEach(([k, a]) => {
      const [c, st] = k.split("|");
      sum.addRow([c, st, a.n, a.m, a.f, ...(withFees ? [a.billed, a.paid, a.bal] : [])]);
    });
    const tr = sum.addRow(["Total", "", students.length, ...(["male", "female"].map((g) => students.filter((s) => s.gender === g).length)), ...(withFees ? [...fees.values()].reduce((t, f) => [t[0] + f.billed, t[1] + f.paid, t[2] + f.balance], [0, 0, 0]) : [])]);
    tr.font = { bold: true };
    if (withFees) [6, 7, 8].forEach((i) => (sum.getColumn(i).numFmt = "#,##0"));

    // Export info (who / when / what) — also recorded in the audit log
    const info = wb.addWorksheet("Export info");
    info.getColumn(1).width = 20;
    info.getColumn(2).width = 50;
    [
      ["School", school.name],
      ["Exported by", req.user.fullName],
      ["Exported at", new Date().toLocaleString("en-GB", { timeZone: "Africa/Nairobi" })],
      ["Academic year", year || "—"],
      ["Students", students.length],
      ["Status filter", status],
      ["Fee filter", fee || "none"],
      ["Search", search || "none"],
    ].forEach(([k, v]) => {
      const r = info.addRow([k, v]);
      r.getCell(1).font = { bold: true };
    });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="students-${stamp}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ message: "Export failed", error: err.message });
  }
};
