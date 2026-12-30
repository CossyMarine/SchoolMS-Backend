// Fines and clearance
import { SportIssue, SportCharge } from "../../models/SportsRecords.js";
import { fail, handle, tx, log, checkId, whole, money, need, isFinance, isSportsStaff } from "./shared.js";
import { stock, move, left } from "./ledger.js";

function recalc(c) {
  const live = c.entries.filter((e) => !e.reversedAt);
  const rest = Math.round((c.amount - live.reduce((t, e) => t + e.value, 0)) * 100) / 100;
  c.balance = rest < 1 ? 0 : rest;
  c.status = c.balance ? (live.length ? "partial" : "open")
    : live.some((e) => e.kind === "waiver") ? "waived" : "settled";
}
const stamp = (req) => ({ by: req.user._id, byName: req.user.fullName, at: new Date() });

export const listCharges = handle(async (req, res) => {
  const filter = req.query.status ? { status: String(req.query.status) } : {};
  res.json({ charges: await SportCharge.find(filter).sort({ createdAt: -1 }).limit(500).lean() });
});

// cash: finance. replacement: sports staff. waiver: admin.
export const settleCharge = handle(async (req, res) => {
  checkId(req.params.id);
  const { kind, method, reference } = req.body;
  const allowed = { cash: isFinance, replacement: isSportsStaff, waiver: (u) => u.role === "admin" };
  if (!Object.hasOwn(allowed, kind)) fail("Invalid settlement type");
  if (!allowed[kind](req.user)) fail("You can't record this settlement", 403);

  const charge = await tx(async (s) => {
    const c = await SportCharge.findById(req.params.id).session(s);
    if (!c || !c.balance) fail("Fine is not open");
    const entry = { kind, ...stamp(req) };
    if (kind === "cash") {
      entry.value = money(req.body.amount);
      if (!entry.value || entry.value > c.balance) fail("Payment must be within the balance");
      entry.method = need(method, "Choose a payment method");
      entry.reference = reference;
    } else if (kind === "replacement") {
      if (!c.replaceQty) fail("This fine is cash only");
      entry.qty = whole(req.body.qty, 1);
      const each = c.amount / c.replaceQty;
      if (entry.qty > Math.ceil(c.balance / each - 0.01)) fail("More items than are owed");
      entry.value = Math.min(c.balance, Math.round(entry.qty * each * 100) / 100);
      const item = await stock(s, c.item, { inStore: entry.qty });
      await move(req, s, item, "replaced", entry.qty, { charge: c._id, person: c.borrowerName });
    } else {
      entry.reason = need(req.body.reason, "Give a reason for waiving");
      entry.value = c.balance;
    }
    c.entries.push(entry);
    recalc(c);
    await c.save({ session: s });
    return c;
  });
  await log(req, `FINE_${kind.toUpperCase()}`, "SportCharge", charge._id,
    { from: charge.borrowerName, balance: charge.balance });
  res.json({ charge });
});

export const reverseEntry = handle(async (req, res) => {
  checkId(req.params.id); checkId(req.params.entryId);
  const reason = need(req.body.reason, "Give a reason for the reversal");
  const charge = await tx(async (s) => {
    const c = await SportCharge.findById(req.params.id).session(s);
    if (c?.status === "void") fail("This fine was voided", 409);
    const e = c?.entries.id(req.params.entryId);
    if (!e || e.reversedAt) fail("Entry not found or already reversed", 404);
    Object.assign(e, { reversedAt: new Date(), reversedBy: req.user._id, reverseReason: reason });
    if (e.kind === "replacement") {
      const item = await stock(s, c.item, { inStore: -e.qty }, { inStore: { $gte: e.qty } },
        "Replacement items are no longer in the store");
      await move(req, s, item, "reversal", e.qty, { charge: c._id, note: reason });
    }
    recalc(c);
    await c.save({ session: s });
    return c;
  });
  await log(req, "FINE_REVERSED", "SportCharge", charge._id, { reason });
  res.json({ charge });
});

export const borrowerSummary = handle(async (req, res) => {
  const { borrowerType, borrowerId: borrower } = req.params;
  const [issues, charges] = await Promise.all([
    SportIssue.find({ borrowerType, borrower }).sort({ createdAt: -1 }).lean(),
    SportCharge.find({ borrowerType, borrower }).sort({ createdAt: -1 })
      .select("-createdBy -entries.by -entries.reversedBy").lean(),
  ]);
  const balance = charges.reduce((t, c) => t + c.balance, 0);
  const itemsOut = issues.reduce((t, i) => t + left(i), 0);
  res.json({ issues: issues.map((i) => ({ ...i, outstanding: left(i) })), charges, balance, itemsOut,
    cleared: !itemsOut && balance <= 0 });
});
