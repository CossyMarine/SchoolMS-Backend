// Excel imports
// The browser parses the spreadsheet and sends rows. Each row is validated and saved on its own
// transaction, so one bad row never blocks the rest. Responses are { imported, total, errors }.
import mongoose from "mongoose";
import Class from "../../models/Class.js";
import Student from "../../models/Student.js";
import FeeInvoice from "../../models/FeeInvoice.js";
import FeeStructure from "../../models/FeeStructure.js";
import { appendBlock } from "../../models/LedgerBlock.js";
import { logAction } from "../../models/AuditLog.js";
import { saveBills } from "../../utils/feeCredit.js";
import { MAX, fail, send, inTx, yes, loadPlan } from "./shared.js";
import { createFee } from "./createFee.js";
import { applyOverride } from "./applyOverride.js";

const MAX_ROWS = 500; // express.json() defaults to a 100 kb body — keep imports small
const given = (v) => v !== undefined && v !== null && String(v).trim() !== "";
const money = (v) => Number(String(v).replace(/,/g, "").trim());

const rowsOf = (req) => {
  const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
  if (!rows.length) throw fail("The file has no rows");
  if (rows.length > MAX_ROWS) throw fail(`Import at most ${MAX_ROWS} rows at a time`);
  return rows;
};

// POST /api/fees/structures/import
export const importFees = async (req, res) => {
  try {
    const rows = rowsOf(req);
    const { periods, cur } = await loadPlan();
    const classes = await Class.find().select("name").lean();
    const byName = new Map(classes.map((c) => [c.name.toLowerCase(), String(c._id)]));
    let imported = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      try {
        const r = rows[i];
        const classIds = (Array.isArray(r.classes) ? r.classes : []).map((n) => {
          const id = byName.get(String(n).trim().toLowerCase());
          if (!id) throw fail(`Unknown class "${n}"`);
          return id;
        });
        await createFee({ ...r, classIds, optional: yes(r.optional), isDefault: !!r.isDefault }, { req, periods, cur });
        imported++;
      } catch (e) {
        errors.push(`Row ${i + 2}: ${e.code === 11000 ? "a fee with this name already exists" : e.message}`);
      }
    }
    await logAction({ actor: req.user, action: "FEES_IMPORTED", targetType: "FeeStructure", details: { imported, skipped: errors.length }, req });
    res.json({ imported, total: 0, errors });
  } catch (err) {
    send(res, err, "Import failed");
  }
};

// POST /api/fees/overrides/import  rows: [{ admissionNumber, fee, action: exclude|include|clear, reason }]
export const importOverrides = async (req, res) => {
  try {
    const rows = rowsOf(req);
    const { periods, cur } = await loadPlan();
    const [fees, students] = await Promise.all([FeeStructure.find({ status: { $ne: "deleted" } }), Student.find({ status: "active" }).select("class admissionNumber")]);
    const feeBy = new Map(fees.map((f) => [f.name.toLowerCase(), f]));
    const stuBy = new Map(students.map((s) => [s.admissionNumber.toLowerCase(), s]));
    let imported = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      try {
        const fee = feeBy.get(String(r.fee || "").trim().toLowerCase());
        const student = stuBy.get(String(r.admissionNumber || "").trim().toLowerCase());
        if (!fee) throw fail("Unknown fee");
        if (!student) throw fail("Unknown admission number");
        const a = String(r.action || "").trim().toLowerCase();
        const mode = /^exclu/.test(a) ? "exclude" : /^(incl|opt ?in|join)/.test(a) ? "include" : /^(clear|opt ?out|reset)/.test(a) ? "clear" : null;
        if (!mode) throw fail("Action must be exclude, include or clear");
        await inTx((session) => applyOverride({ fee, student, mode, reason: String(r.reason || "").trim(), req, periods, cur, session }));
        imported++;
      } catch (e) {
        errors.push(`Row ${i + 2}: ${e.message}`);
      }
    }
    await logAction({ actor: req.user, action: "FEE_OVERRIDES_IMPORTED", targetType: "FeeStructure", details: { imported, skipped: errors.length }, req });
    res.json({ imported, total: 0, errors });
  } catch (err) {
    send(res, err, "Import failed");
  }
};

// POST /api/fees/opening-balances/import
// rows: [{ admissionNumber, billed?, paid?, balance (or amount), academicYear?, term?, note? }]
// The record from before the system. Only the balance is owed; earlier payments are kept as
// history and never counted as new collections. One per student per term.
export const importOpeningBalances = async (req, res) => {
  try {
    const rows = rowsOf(req);
    const { periods, cur } = await loadPlan();
    if (!cur) throw fail("Set the current academic year and term in Settings first");
    const fallback = periods[cur.ordinal - 1] || cur;
    const students = await Student.find().select("admissionNumber").lean();
    const stuBy = new Map(students.map((s) => [s.admissionNumber.toLowerCase(), s]));
    let imported = 0;
    let total = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      try {
        const student = stuBy.get(String(r.admissionNumber || "").trim().toLowerCase());
        if (!student) throw fail("Unknown admission number");

        if (given(r.billed) !== given(r.paid)) throw fail("Give both billed and paid, or neither");
        const hasHistory = given(r.billed);
        const billed = hasHistory ? money(r.billed) : undefined;
        const paid = hasHistory ? money(r.paid) : undefined;
        const raw = given(r.balance) ? r.balance : r.amount;
        const balance = given(raw) ? money(raw) : hasHistory ? billed - paid : NaN;

        const valid = (n) => Number.isInteger(n) && n >= 0 && n <= MAX;
        if (hasHistory) {
          if (!valid(billed) || !valid(paid) || billed === 0) throw fail("Invalid billed or paid amount");
          if (paid > billed) throw fail("Paid is more than billed — record the extra as a payment");
          if (balance !== billed - paid) throw fail("Balance must equal billed minus paid");
        } else if (!valid(balance) || balance === 0) throw fail("Invalid amount");

        const p = r.academicYear && r.term ? periods.find((x) => x.year === String(r.academicYear).trim() && x.term === String(r.term).trim()) : fallback;
        if (!p) throw fail("That academic year / term doesn't exist");

        await inTx(async (session) => {
          const inv =
            (await FeeInvoice.findOne({ student: student._id, academicYear: p.year, term: p.term }).session(session)) ||
            new FeeInvoice({ student: student._id, academicYear: p.year, term: p.term, lineItems: [] });
          if (inv.lineItems.some((l) => l.kind === "arrears")) throw fail(`Opening balance already recorded for ${p.term} ${p.year}`);
          inv.lineItems.push({
            feeTypeId: new mongoose.Types.ObjectId(),
            name: String(r.note || "").trim().slice(0, 80) || "Balance brought forward",
            kind: "arrears",
            amountExpected: balance,
            opening: { billed, paid, balance, at: new Date(), by: req.user._id, byName: req.user.fullName },
          });
          inv.recalculate();
          await saveBills([inv], { actor: req.user, session });
          await appendBlock({
            action: "OPENING_BALANCE",
            payload: { student: student.admissionNumber, year: p.year, term: p.term, billed, paid, balance },
            actorName: req.user.fullName,
            session,
          });
        });
        imported++;
        total += balance;
      } catch (e) {
        errors.push(`Row ${i + 2}: ${e.message}`);
      }
    }
    await logAction({ actor: req.user, action: "OPENING_BALANCES_IMPORTED", targetType: "Student", details: { imported, skipped: errors.length, total }, req });
    res.json({ imported, total, errors });
  } catch (err) {
    send(res, err, "Import failed");
  }
};
