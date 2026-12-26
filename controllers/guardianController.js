// controllers/guardianController.js
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import Student from "../models/Student.js";
import { logAction } from "../models/AuditLog.js";

const relation = (v) => {
  const r = String(v || "").trim().toLowerCase();
  if (["mother", "mum", "mom"].includes(r)) return "Mother";
  if (["father", "dad"].includes(r)) return "Father";
  return String(v || "").trim() || "Other";
};
const csvCell = (v) => {
  let s = String(v ?? "");
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-]?[\d\s().-]+$/.test(s))) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
const HEADERS = ["Adm No", "Student", "Class", "Stream", "Relationship", "Name", "Phone", "Email", "Primary", "Parent Login"];

// GET /api/students/guardians/export?status=active|all&classId=&format=xlsx|csv
export const exportGuardians = async (req, res) => {
  try {
    const { classId, status = "active", format = "xlsx" } = req.query;
    if (classId && !mongoose.isValidObjectId(classId)) return res.status(400).json({ message: "Invalid class" });
    const filter = { ...(classId && { class: classId }), ...(status !== "all" && { status: String(status) }) };

    const students = await Student.find(filter)
      .select("admissionNumber firstName lastName class stream guardians")
      .populate("class", "name")
      .sort({ lastName: 1, firstName: 1 })
      .lean();

    const rows = students.flatMap((s) => {
      const base = [s.admissionNumber, `${s.firstName} ${s.lastName}`, s.class?.name || "", s.stream || ""];
      if (!s.guardians?.length) return [[...base, "NO GUARDIAN", "", "", "", "", ""]];
      return s.guardians.map((g) => [
        ...base, relation(g.relationship), g.name || "", g.phone || "", g.email || "",
        g.isPrimaryContact ? "Yes" : "No", g.user ? "Yes" : "No",
      ]);
    });

    await logAction({
      actor: req.user, action: "GUARDIANS_EXPORTED", targetType: "Student",
      details: { count: rows.length, status, classId: classId || null, format }, req,
    });

    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="guardians.csv"');
      return res.send("\uFEFF" + [HEADERS, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n"));
    }

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Guardians", { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = HEADERS.map((header) => ({ header, width: header === "Student" || header === "Name" ? 26 : 16 }));
    ws.getRow(1).font = { bold: true };
    ws.addRows(rows);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="guardians.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ message: "Export failed" });
  }
};
