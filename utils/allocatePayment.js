// utils/allocatePayment.js
import FeeInvoice from "../models/FeeInvoice.js";

const RANK = { arrears: 0, fee: 1, extra: 2 };

// Oldest term first; inside a term: arrears, school fee, then extras added to fees.
//   no feeId  → school fee money: never touches separate extra charges
//   feeId     → pays only that separate extra charge
// Money left over comes back as `remaining` and is kept as credit.
// Must run inside a transaction.
export async function allocateToOpenInvoices({ studentId, amount, feeId, session }) {
  let remaining = amount;
  const allocations = [];

  const wanted = (li) =>
    feeId ? !!li.separate && String(li.feeTypeId) === String(feeId) : !li.separate;

  const invoices = await FeeInvoice.find({ student: studentId, status: "open" }).session(session);
  invoices.sort((a, b) =>
    `${a.academicYear}|${a.term}`.localeCompare(`${b.academicYear}|${b.term}`, undefined, { numeric: true })
  );

  for (const invoice of invoices) {
    if (remaining <= 0) break;
    const lines = invoice.lineItems
      .filter(wanted)
      .sort((a, b) => (RANK[a.kind] ?? 1) - (RANK[b.kind] ?? 1));
    let changed = false;
    for (const li of lines) {
      if (remaining <= 0) break;
      const owed = li.amountExpected - li.amountPaid;
      if (owed <= 0) continue;
      const applied = Math.min(owed, remaining);
      li.amountPaid += applied;
      remaining -= applied;
      changed = true;
      allocations.push({
        invoice: invoice._id, lineItemId: li._id, amount: applied,
        academicYear: invoice.academicYear, term: invoice.term, item: li.name,
      });
    }
    if (!changed) continue;
    invoice.recalculate();
    await invoice.save({ session });
  }

  return { allocations, remaining };
}
