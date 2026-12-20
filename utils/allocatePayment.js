// utils/allocatePayment.js
import FeeInvoice from "../models/FeeInvoice.js";

// Spreads `amount` across a student's open invoices, oldest first.
// Must run inside a transaction (pass the session).
export async function allocateToOpenInvoices({ studentId, amount, session }) {
  let remaining = amount;
  const allocations = [];

  const openInvoices = await FeeInvoice.find({ student: studentId, status: "open" })
    .sort({ academicYear: 1, term: 1 })
    .session(session);

  for (const invoice of openInvoices) {
    if (remaining <= 0) break;
    for (const li of invoice.lineItems) {
      if (remaining <= 0) break;
      const owed = li.amountExpected - li.amountPaid;
      if (owed <= 0) continue;

      const applied = Math.min(owed, remaining);
      li.amountPaid += applied;
      remaining -= applied;
      allocations.push({ invoice: invoice._id, lineItemId: li._id, amount: applied });
    }
    invoice.recalculate();
    await invoice.save({ session });
  }

  return { allocations, remaining };
}
