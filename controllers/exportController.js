import ExcelJS from "exceljs";

export const exportXlsx = async (req, res) => {
  try {
    const { school = "", title = "", subtitle = "", columns, rows } = req.body;
    if (!Array.isArray(columns) || !columns.length || columns.length > 40 || !Array.isArray(rows) || rows.length > 3000) {
      return res.status(400).json({ message: "Nothing to export, or the file is too large" });
    }

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Report", {
      views: [{ state: "frozen", ySplit: 4 }],
      pageSetup: { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "4:4" },
    });
    // wide enough for the longest value, so names are never squeezed
    ws.columns = columns.map((h, i) => ({
      width: Math.min(40, Math.max(10, ...[h, ...rows.map((r) => r[i])].map((v) => String(v ?? "").length + 3))),
    }));

    [[school, 16, true], [title, 12, true], [subtitle, 10, false]].forEach(([text, size, bold], i) => {
      ws.mergeCells(i + 1, 1, i + 1, columns.length);
      Object.assign(ws.getCell(i + 1, 1), { value: String(text), font: { size, bold }, alignment: { horizontal: "center" } });
    });

    const line = { style: "thin", color: { argb: "FFE2E8F0" } };
    const style = (row, extra) => row.eachCell({ includeEmpty: true }, (cell) => {
      Object.assign(cell, { border: { top: line, bottom: line, left: line, right: line }, ...extra });
    });
    style(ws.addRow(columns), {
      font: { bold: true, color: { argb: "FFFFFFFF" } },
      fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF97316" } },
    });
    rows.forEach((r) => style(ws.addRow(columns.map((_, i) => r[i] ?? ""))));
    ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: ws.rowCount, column: columns.length } };

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="report.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch {
    if (!res.headersSent) res.status(500).json({ message: "Failed to build the file" });
  }
};
