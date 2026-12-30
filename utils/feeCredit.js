// utils/feeCredit.js — money paid above what was billed
import mongoose from "mongoose";
import Payment from "../models/Payment.js";
import FeeInvoice from "../models/FeeInvoice.js";
import { appendBlock } from "../models/LedgerBlock.js";
import { allocateToOpenInvoices } from "./allocatePayment.js";

export const unused = (p) => p.amount - p.allocations.reduce((t, a) => t + a.amount, 0);

// [{ _id: studentId, credit }]
export function listCredit({ studentId, session } = {}) {
  const match = { status: "completed", method: { $ne: "sponsor" } };
  if (studentId) match.student = new mongoose.Types.ObjectId(String(studentId));
  return Payment.aggregate([
    { $match: match },
    { $addFields: { credit: { $subtract: ["$amount", { $sum: "$allocations.amount" }] } } },
    { $match: { credit: { $gt: 0 } } },
    { $group: { _id: "$student", credit: { $sum: "$credit" } } },
  ]).session(session || null);
}

export async function creditOf(studentId, session) {
  const [row] = await listCredit({ studentId, session });
  return row?.credit || 0;
}

// Uses old credit on open bills. Must run inside a transaction.
export async function applyCredit({ studentId, actor, session }) {
  const payments = await Payment.find({ student: studentId, status: "completed", method: { $ne: "sponsor" } })
    .sort({ paymentDate: 1, createdAt: 1 })
    .session(session);
  let total = 0;

  for (const p of payments) {
    const surplus = unused(p);
    if (surplus <= 0) continue;
    const { allocations } = await allocateToOpenInvoices({ studentId, amount: surplus, session });
    if (!allocations.length) break; // nothing left to pay

    const used = allocations.reduce((t, a) => t + a.amount, 0);
    p.allocations.push(...allocations);
    p.creditLog.push(...allocations.map((a) => ({ ...a, by: actor._id, byName: actor.fullName })));
    await p.save({ session });
    await appendBlock({
      action: "CREDIT_APPLIED",
      payload: { paymentId: String(p._id), receipt: p.receiptNumber, amount: used },
      actorName: actor.fullName,
      session,
    });
    total += used;
  }
  return total;
}

// Saves new bills, then uses any carried-forward money on them. Must run inside a transaction.
export async function saveBills(docs, { actor, session }) {
  if (!docs.length) return 0;
  await FeeInvoice.bulkSave(docs, { session });
  const hasCredit = new Set((await listCredit({ session })).map((r) => String(r._id)));
  let used = 0;
  for (const studentId of new Set(docs.map((d) => String(d.student)))) {
    if (hasCredit.has(studentId)) used += await applyCredit({ studentId, actor, session });
  }
  return used;
}
