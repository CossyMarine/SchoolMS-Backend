import ExcelJS from "exceljs";
import School from "../models/School.js";
import Student from "../models/Student.js";
import FeeInvoice from "../models/FeeInvoice.js";
import { logAction } from "../models/AuditLog.js";

const sum = (list, key) => list.reduce((t, x) => t + (x[key] || 0), 0);
const COLUMNS = [
  ["Adm No", "admissionNumber", 14], ["Student Name", "name", 32], ["Class", "className", 18],
  ["Billed", "billed", 16], ["Paid", "paid", 16], ["Balance", "balance", 16],
  ["Arrears", "arrears", 16], ["Total Due", "totalDue", 18],
];
const today = () => new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Nairobi" });

// school fees only; separate extra charges are left out
const feesOnly = (invoice) => {
  const lines = invoice.lineItems.filter((li) => !li.separate);
  const totalExpected = sum(lines, "amountExpected");
  const totalPaid = sum(lines, "amountPaid");
  return { ...invoice, totalExpected, totalPaid, balance: totalExpected - totalPaid };
};

async function buildReport({ period = "term", classId, stream, owing, stamp = "date" }) {
  const school = await School.getConfig();
  const year = school.academicYears.find((y) => y.isCurrent);
  const terms = (year?.terms || []).map((t) => t.name);
  const term = year?.terms.find((t) => t.isCurrent)?.name;
  if (!year || (period === "term" && !term)) {
    throw Object.assign(new Error("Set the current year and term in the academic calendar"), { status: 400 });
  }

  const students = await Student.find({ status: "active", ...(classId && { class: classId }), ...(stream && { stream }) })
    .select("admissionNumber firstName lastName class stream").populate("class", "name").lean();
  const invoices = (await FeeInvoice.find({ student: { $in: students.map((s) => s._id) } })
    .select("student academicYear term lineItems.amountExpected lineItems.amountPaid lineItems.separate").lean())
    .map(feesOnly);
  const byStudent = new Map();
  for (const i of invoices) {
    const key = String(i.student);
    if (!byStudent.has(key)) byStudent.set(key, []);
    byStudent.get(key).push(i);
  }

  const rows = students.map((s) => {
    const mine = byStudent.get(String(s._id)) || [];
    const current = mine.filter((i) => i.academicYear === year.year && (period === "year" || i.term === term));
    // arrears never include anything already counted in the balance
    const earlier = mine.filter((i) =>
      i.academicYear.localeCompare(year.year, undefined, { numeric: true }) < 0 ||
      (period === "term" && i.academicYear === year.year && terms.indexOf(i.term) < terms.indexOf(term)));
    const balance = sum(current, "totalExpected") - sum(current, "totalPaid");
    const arrears = earlier.reduce((t, i) => t + Math.max(0, i.balance), 0);
    return {
      admissionNumber: s.admissionNumber,
      name: `${s.firstName} ${s.lastName}`,
      className: `${s.class?.name || ""} ${s.stream || ""}`.trim(),
      billed: sum(current, "totalExpected"),
      paid: sum(current, "totalPaid"),
      balance,
      arrears,
      totalDue: balance + arrears,
    };
  })
    .filter((r) => owing !== "true" || r.totalDue > 0)
    .sort((a, b) => a.className.localeCompare(b.className) || a.name.localeCompare(b.name));

  const totals = Object.fromEntries(["billed", "paid", "balance", "arrears", "totalDue"].map((k) => [k, sum(rows, k)]));
  const subtitle = [
    stamp !== "none" && `Academic year ${year.year}`,
    stamp === "date" && `Date: ${today()}`,
  ].filter(Boolean).join(" · ");

  return {
    school: { name: school.name, address: school.address, phone: school.phone },
    title: period === "year" ? "Fee balances, whole year" : `Fee balances, ${term}`,
    subtitle,
    rows,
    totals,
  };
}

async function workbook(report) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Fees", {
    views: [{ state: "frozen", ySplit: 4 }],
    pageSetup: { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "4:4" },
  });
  ws.columns = COLUMNS.map(([, , width]) => ({ width }));
  [
    [report.school.name, 16, true],
    [report.title, 12, true],
    [report.subtitle, 10, false],
  ].forEach(([text, size, bold], i) => {
    ws.mergeCells(i + 1, 1, i + 1, COLUMNS.length);
    Object.assign(ws.getCell(i + 1, 1), { value: text, font: { size, bold }, alignment: { horizontal: "center" } });
  });

  const money = '"KES" #,##0;-"KES" #,##0';
  const line = { style: "thin", color: { argb: "FFE2E8F0" } };
  const style = (row, extra) => row.eachCell({ includeEmpty: true }, (cell, col) => {
    cell.border = { bottom: line, top: line, left: line, right: line };
    if (col > 3) cell.numFmt = money;
    Object.assign(cell, extra);
  });

  const head = ws.addRow(COLUMNS.map(([label]) => label));
  head.height = 22;
  style(head, {
    font: { bold: true, color: { argb: "FFFFFFFF" } },
    fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF97316" } },
    alignment: { vertical: "middle" },
  });

  report.rows.forEach((r) => style(ws.addRow(COLUMNS.map(([, key]) => r[key]))));
  const last = ws.rowCount;
  const total = ws.addRow(["", "TOTAL", "", ...["D", "E", "F", "G", "H"].map((c, i) => {
    const result = report.totals[COLUMNS[i + 3][1]];
    return report.rows.length ? { formula: `SUM(${c}5:${c}${last})`, result } : 0;
  })]);
  style(total, { font: { bold: true } });
  ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: last, column: COLUMNS.length } };
  return wb;
}

export const getFeeReport = async (req, res) => {
  try {
    const report = await buildReport(req.query);
    if (req.query.format !== "xlsx") return res.json(report);
    await logAction({ actor: req.user, action: "FEE_REPORT_EXPORTED", targetType: "FeeInvoice", details: req.query, req });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="fee-balances.xlsx"');
    await (await workbook(report)).xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(err.status || 500).json({ message: err.status ? err.message : "Failed to build the report" });
  }
};
