import FeeStructure from "../../models/FeeStructure.js";
import { appendBlock } from "../../models/LedgerBlock.js";
import { logAction } from "../../models/AuditLog.js";
import { fail, send, inTx, loadPlan, yearFrom } from "./shared.js";
import { billTerms, summarise } from "./billingEngine.js";

function periodFrom(q, periods, cur) {
  const p = q.academicYear && q.term ? periods.find((x) => x.year === q.academicYear && x.term === q.term) : cur;
  if (!p) throw fail("Set the current academic year and term in Settings first");
  return p;
}

// GET /api/fees/billing/preview?academicYear=&term=  — that term to year end, writes nothing
export const previewBilling = async (req, res) => {
  try {
    const { periods, cur } = await loadPlan();
    const period = periodFrom(req.query, periods, cur);
    const fees = await FeeStructure.find({ status: "active" });
    const r = await billTerms({ terms: yearFrom(periods, period), periods, fees, save: false });
    res.json(summarise(r, period));
  } catch (err) {
    send(res, err, "Failed to preview billing");
  }
};

// POST /api/fees/billing/run  { academicYear, term } — that term to year end, in one transaction
export const runBillingNow = async (req, res) => {
  try {
    const { periods, cur } = await loadPlan();
    const period = periodFrom(req.body, periods, cur);
    const result = await inTx(async (session) => {
      const fees = await FeeStructure.find({ status: "active" }).session(session);
      const r = await billTerms({ terms: yearFrom(periods, period), periods, fees, actor: req.user, session });
      if (r.newLines) {
        await appendBlock({
          action: "FEES_BILLED",
          payload: { year: period.year, term: period.term, terms: r.terms, students: r.students, lines: r.newLines, amount: r.amount },
          actorName: req.user.fullName,
          session,
        });
      }
      return summarise(r, period);
    });
    await logAction({ actor: req.user, action: "FEES_BILLED", targetType: "School", details: { ...result.period, terms: result.terms, lines: result.newLines, amount: result.amount }, req });
    res.json(result);
  } catch (err) {
    send(res, err, "Billing failed — nothing was saved");
  }
};

// Bills just-admitted students from the current term to year end. Never throws: a billing problem
// must not undo an admission. Safe to repeat, because billPeriod skips lines that already exist.
export async function billNewStudents(studentIds, req) {
  try {
    const { periods, cur } = await loadPlan();
    if (!cur) return { billed: false, reason: "No current term is set, so no fees were billed" };
    const result = await inTx(async (session) => {
      const fees = await FeeStructure.find({ status: "active" }).session(session);
      const r = await billTerms({ terms: yearFrom(periods, cur), periods, fees, studentIds, actor: req.user, session });
      if (r.newLines) {
        await appendBlock({
          action: "FEES_BILLED",
          payload: { year: cur.year, term: cur.term, terms: r.terms, students: r.students, lines: r.newLines, amount: r.amount },
          actorName: req.user.fullName,
          session,
        });
      }
      return summarise(r, cur);
    });
    if (result.newLines) {
      await logAction({
        actor: req.user,
        action: "NEW_STUDENTS_BILLED",
        targetType: "Student",
        targetId: studentIds.length === 1 ? studentIds[0] : undefined,
        details: { ...result.period, students: result.students, lines: result.newLines, amount: result.amount },
        req,
      });
    }
    return { billed: result.newLines > 0, ...result };
  } catch (err) {
    console.error("Auto-billing failed:", err.message);
    return { billed: false, reason: "Auto-billing failed. Run billing from Fee setup." };
  }
}
