import FeeInvoice from "../../models/FeeInvoice.js";
import StudentFeeOverride from "../../models/StudentFeeOverride.js";
import { appendBlock } from "../../models/LedgerBlock.js";
import { fail, yearFrom } from "./shared.js";
import { billTerms } from "./billingEngine.js";

// mode: "exclude" (normal fees) · "include" (optional fees) · "clear" (back to the fee's default behaviour)
export async function applyOverride({ fee, student, mode, reason, req, periods, cur, session }) {
  if (fee.classes.length && !fee.classes.some((c) => String(c) === String(student.class))) throw fail("This fee doesn't apply to that student's class");
  if (fee.optional && mode === "exclude") throw fail("Optional fees use opt-in — use include/clear instead");
  if (!fee.optional && mode === "include") throw fail("This fee is charged to everyone in scope — use exclude instead");

  if (mode === "clear") await StudentFeeOverride.deleteOne({ student: student._id, fee: fee._id }, { session });
  else {
    if (mode === "exclude" && reason.length < 4) throw fail("Give a short reason for the exclusion");
    await StudentFeeOverride.findOneAndUpdate(
      { student: student._id, fee: fee._id },
      { mode, reason: reason || undefined, setBy: req.user._id },
      { upsert: true, session }
    );
  }

  const charged = fee.optional ? mode === "include" : mode !== "exclude";
  const out = { removed: 0, keptPaid: 0, billed: 0 };

  if (!charged) {
    // drop UNPAID lines for the current and future terms; past terms and paid lines are never touched silently
    const invs = await FeeInvoice.find({ student: student._id, "lineItems.feeTypeId": fee._id }).session(session);
    for (const inv of invs) {
      const p = periods.find((x) => x.year === inv.academicYear && x.term === inv.term);
      if (cur && p && p.ordinal < cur.ordinal) continue;
      const li = inv.lineItems.find((l) => String(l.feeTypeId) === String(fee._id));
      if (!li) continue;
      if (li.amountPaid > 0) { out.keptPaid++; continue; }
      inv.lineItems.pull(li._id);
      inv.recalculate();
      await inv.save({ session });
      out.removed++;
    }
  } else if (cur && fee.status === "active") {
    const r = await billTerms({ terms: yearFrom(periods, cur), periods, fees: [fee], studentIds: [student._id], actor: req.user, session });
    out.billed = r.amount;
  }

  await appendBlock({
    action: "FEE_OVERRIDE",
    payload: { feeId: String(fee._id), fee: fee.name, student: student.admissionNumber, mode, ...out },
    actorName: req.user.fullName,
    session,
  });
  return out;
}
