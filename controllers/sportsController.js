import mongoose from "mongoose";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import User from "../models/User.js";
import Event from "../models/Event.js";
import AuditLog, { logAction } from "../models/AuditLog.js";
import { StudentMedical } from "../models/LearnerExtras.js";
import {
  SportItem, SportMove, SportIssue, SportCharge, SportFixture, SportAward,
} from "../models/SportsRecords.js";

/* ---------- ACCESS ---------- */
const STAFF = ["teacher", "moderator", "librarian"];
export const isSportsStaff = (u) =>
  u.role === "admin" || (STAFF.includes(u.role) && u.extraRoles?.includes("sports"));
export const isFinance = (u) =>
  u.role === "admin" || (u.role === "moderator" && u.permissions?.fees);

/* ---------- HELPERS ---------- */
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "Already recorded. Refresh and check" });
    const bad = ["ValidationError", "CastError"].includes(err.name);
    const status = err.status || (bad ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: err.status ? err.message : bad ? "Check the details" : "Sports request failed" });
  }
};
const tx = async (fn) => {
  let out;
  await mongoose.connection.transaction(async (s) => { out = await fn(s); });
  return out;
};
const log = (req, action, targetType, targetId, details) =>
  logAction({ actor: req.user, req, action: `SPORTS_${action}`, targetType, targetId, details });

const checkId = (id) => mongoose.isValidObjectId(id) || fail("Invalid id");
const whole = (v, min = 0) => {
  const n = Number(v ?? 0);
  return Number.isInteger(n) && n >= min ? n : fail("Quantities must be whole numbers");
};
const money = (v) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : fail("Invalid amount");
};
const need = (v, message) => String(v ?? "").trim() || fail(message);
const escape = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function person(type, id) {
  checkId(id);
  if (type === "student") {
    const s = await Student.findById(id).select("firstName lastName admissionNumber").lean();
    return s ? `${s.firstName} ${s.lastName} (${s.admissionNumber})` : fail("Learner not found", 404);
  }
  if (type !== "teacher") fail("Invalid borrower type");
  const t = await Teacher.findById(id).populate("user", "fullName").lean();
  return t ? `${t.user?.fullName} (${t.staffId})` : fail("Teacher not found", 404);
}

async function stock(s, id, inc, guard = {}, message = "Not enough stock") {
  const item = await SportItem.findOneAndUpdate({ _id: id, ...guard }, { $inc: inc }, { new: true, session: s });
  return item || fail(message, 409);
}

const move = (req, s, item, type, qty, extra = {}) =>
  SportMove.create([{
    item: item._id, itemName: item.name, type, qty,
    balance: { inStore: item.inStore, issuedOut: item.issuedOut, damaged: item.damaged },
    by: req.user._id, byName: req.user.fullName, ...extra,
  }], { session: s });

const left = (i) => i.qty - i.returned - i.damaged - i.lost - i.transferred;

/* ---------- STORE ---------- */
export const listItems = handle(async (req, res) =>
  res.json({ items: await SportItem.find().sort({ category: 1, name: 1, size: 1 }).lean() }));

export const addStock = handle(async (req, res) => {
  const name = need(req.body.name, "Item name is required");
  const size = String(req.body.size || "").trim();
  const qty = whole(req.body.qty, 1);
  const item = await tx(async (s) => {
    let found = await SportItem.findOne({ nameKey: name.toLowerCase(), size }).session(s);
    if (!found) {
      [found] = await SportItem.create([{
        name, nameKey: name.toLowerCase(), size,
        category: req.body.category || undefined, unit: req.body.unit || undefined,
        fineAmount: money(req.body.fineAmount), replacementQty: whole(req.body.replacementQty),
      }], { session: s });
    }
    const updated = await stock(s, found._id, { inStore: qty });
    await move(req, s, updated, "received", qty, { note: req.body.note });
    return updated;
  });
  await log(req, "STOCK_RECEIVED", "SportItem", item._id, { name, size, qty });
  res.status(201).json({ item });
});

export const updateItem = handle(async (req, res) => {
  checkId(req.params.id);
  const item = await SportItem.findById(req.params.id);
  if (!item) fail("Item not found", 404);
  const before = { fineAmount: item.fineAmount, replacementQty: item.replacementQty, category: item.category };
  if (req.body.fineAmount !== undefined) item.fineAmount = money(req.body.fineAmount);
  if (req.body.replacementQty !== undefined) item.replacementQty = whole(req.body.replacementQty);
  if (req.body.category) item.category = req.body.category;
  await item.save();
  await log(req, "ITEM_UPDATED", "SportItem", item._id, { before, changes: req.body });
  res.json({ item });
});

export const adjustItem = handle(async (req, res) => {
  checkId(req.params.id);
  const qty = whole(req.body.qty, 1);
  const note = need(req.body.reason, "Give a reason");
  const { action, from = "inStore" } = req.body;
  if (!["repaired", "written_off"].includes(action)) fail("Invalid action");
  if (!["inStore", "damaged"].includes(from)) fail("Invalid source");
  const source = action === "repaired" ? "damaged" : from;
  const inc = action === "repaired" ? { damaged: -qty, inStore: qty } : { [source]: -qty };
  const item = await tx(async (s) => {
    const updated = await stock(s, req.params.id, inc, { [source]: { $gte: qty } });
    await move(req, s, updated, action, qty, { note });
    return updated;
  });
  await log(req, action.toUpperCase(), "SportItem", item._id, { qty, note });
  res.json({ item });
});

export const listMoves = handle(async (req, res) => {
  const filter = {};
  for (const key of ["item", "issue"]) {
    if (!req.query[key]) continue;
    checkId(req.query[key]);
    filter[key] = req.query[key];
  }
  res.json({ moves: await SportMove.find(filter).sort({ createdAt: -1 }).limit(500).lean() });
});

/* ---------- ISSUE AND RETURN ---------- */
export const listBorrowers = handle(async (req, res) => {
  const q = new RegExp(escape(req.query.q || ""), "i");
  if (req.query.type === "teacher") {
    const users = await User.find({ fullName: q }).select("_id").lean();
    const list = await Teacher.find({ $or: [{ staffId: q }, { user: { $in: users.map((u) => u._id) } }] })
      .populate("user", "fullName").limit(20).lean();
    return res.json({ borrowers: list.map((t) => ({ _id: t._id, name: t.user?.fullName, ref: t.staffId })) });
  }
  const list = await Student.find({ status: "active", $or: [{ firstName: q }, { lastName: q }, { admissionNumber: q }] })
    .select("firstName lastName admissionNumber").limit(20).lean();
  res.json({ borrowers: list.map((s) => ({ _id: s._id, name: `${s.firstName} ${s.lastName}`, ref: s.admissionNumber })) });
});

export const listIssues = handle(async (req, res) => {
  const filter = ["open", "closed"].includes(req.query.status) ? { status: req.query.status } : {};
  const issues = await SportIssue.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  res.json({ issues: issues.map((i) => ({ ...i, outstanding: left(i), isOverdue: left(i) > 0 && i.dueDate < new Date() })) });
});

export const issueItem = handle(async (req, res) => {
  const { itemId, borrowerType, borrowerId, note } = req.body;
  checkId(itemId);
  const qty = whole(req.body.qty, 1);
  const dueDate = new Date(`${req.body.dueDate}T23:59:59+03:00`);
  if (Number.isNaN(dueDate.getTime())) fail("Give a return date");
  const borrowerName = await person(borrowerType, borrowerId);
  const issue = await tx(async (s) => {
    const item = await stock(s, itemId, { inStore: -qty, issuedOut: qty }, { inStore: { $gte: qty } });
    const [created] = await SportIssue.create([{
      borrowerType, borrower: borrowerId, borrowerName, item: item._id, itemName: item.name, qty,
      fineAmount: item.fineAmount, replacementQty: item.replacementQty,
      dueDate, note, issuedBy: req.user._id,
    }], { session: s });
    await move(req, s, item, "issued", qty, { issue: created._id, person: borrowerName });
    return created;
  });
  await log(req, "ISSUED", "SportIssue", issue._id, { item: issue.itemName, qty, to: borrowerName });
  res.status(201).json({ issue });
});

export const returnItems = handle(async (req, res) => {
  checkId(req.params.id);
  const good = whole(req.body.good), damaged = whole(req.body.damaged), lost = whole(req.body.lost);
  const total = good + damaged + lost;
  if (!total) fail("Enter what came back or was lost");
  const issue = await tx(async (s) => {
    const i = await SportIssue.findById(req.params.id).session(s);
    if (!i || i.status !== "open") fail("Issue not found or closed", 404);
    if (total > left(i)) fail(`Only ${left(i)} still outstanding`);
    i.returned += good; i.damaged += damaged; i.lost += lost;
    if (!left(i)) i.status = "closed";
    await i.save({ session: s });

    const item = await stock(s, i.item, { issuedOut: -total, inStore: good, damaged });
    const extra = { issue: i._id, person: i.borrowerName, note: req.body.note };
    if (good) await move(req, s, item, "returned", good, extra);

    for (const [reason, units] of [["damaged", damaged], ["lost", lost]]) {
      if (!units) continue;
      const amount = units * i.fineAmount;
      let charge;
      if (amount) {
        [charge] = await SportCharge.create([{
          borrowerType: i.borrowerType, borrower: i.borrower, borrowerName: i.borrowerName,
          issue: i._id, item: i.item, itemName: i.itemName, reason, units, amount,
          balance: amount, replaceQty: units * i.replacementQty, createdBy: req.user._id,
        }], { session: s });
      }
      await move(req, s, item, reason, units, { ...extra, charge: charge?._id });
    }
    return i;
  });
  await log(req, "RETURN_RECORDED", "SportIssue", issue._id, { good, damaged, lost, from: issue.borrowerName });
  res.json({ issue });
});

// admin only: undo a wrong return, damaged or lost entry
export const reverseReturn = handle(async (req, res) => {
  checkId(req.params.id);
  const reason = need(req.body.reason, "Give a reason for the reversal");
  const original = await tx(async (s) => {
    const m = await SportMove.findById(req.params.id).session(s);
    if (!m?.issue || !["returned", "damaged", "lost"].includes(m.type)) fail("This entry can't be reversed");
    if (await SportMove.exists({ reverses: m._id }).session(s)) fail("Already reversed", 409);

    const issue = await SportIssue.findById(m.issue).session(s);
    if (!issue || issue[m.type] < m.qty) fail("The issue record no longer matches", 409);

    if (m.charge) {
      const c = await SportCharge.findById(m.charge).session(s);
      if (c.entries.some((e) => !e.reversedAt && e.kind !== "waiver"))
        fail("Reverse the payments or replacements on this fine first", 409);
      c.status = "void";
      c.balance = 0;
      await c.save({ session: s });
    }

    issue[m.type] -= m.qty;
    issue.status = "open";
    await issue.save({ session: s });

    const source = { returned: "inStore", damaged: "damaged" }[m.type]; // lost items are in neither
    const item = await stock(s, m.item,
      { issuedOut: m.qty, ...(source && { [source]: -m.qty }) },
      source ? { [source]: { $gte: m.qty } } : {},
      "Those items have since been issued, repaired or written off");
    await move(req, s, item, "reversal", m.qty, {
      issue: m.issue, charge: m.charge, reverses: m._id, person: m.person, note: reason,
    });
    return m;
  });
  await log(req, "RETURN_REVERSED", "SportIssue", original.issue,
    { item: original.itemName, type: original.type, qty: original.qty, reason });
  res.json({ ok: true });
});

// coach hands items to a named learner, who then becomes responsible
export const transferIssue = handle(async (req, res) => {
  checkId(req.params.id);
  const qty = whole(req.body.qty, 1);
  const borrowerName = await person("student", req.body.studentId);
  const issue = await tx(async (s) => {
    const i = await SportIssue.findById(req.params.id).session(s);
    if (!i || i.status !== "open" || i.borrowerType !== "teacher") fail("Only open staff issues can be passed on");
    if (qty > left(i)) fail(`Only ${left(i)} still outstanding`);
    i.transferred += qty;
    if (!left(i)) i.status = "closed";
    await i.save({ session: s });
    const [child] = await SportIssue.create([{
      borrowerType: "student", borrower: req.body.studentId, borrowerName,
      item: i.item, itemName: i.itemName, qty, fineAmount: i.fineAmount,
      replacementQty: i.replacementQty, dueDate: i.dueDate, parent: i._id, issuedBy: req.user._id,
    }], { session: s });
    const item = await SportItem.findById(i.item).session(s);
    await move(req, s, item, "transferred", qty, { issue: child._id, person: borrowerName, note: `From ${i.borrowerName}` });
    return child;
  });
  await log(req, "TRANSFERRED", "SportIssue", issue._id, { qty, to: borrowerName });
  res.status(201).json({ issue });
});

/* ---------- FINES ---------- */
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

/* ---------- FIXTURES, EVENTS, BUDGETS ---------- */
async function publish(f, s) {
  if (!f.postToEvents || f.event || f.status === "cancelled") return;
  const [event] = await Event.create([{
    title: `${f.sport}: ${f.opponent}`.slice(0, 120), date: f.date,
    details: f.venue ? `Venue: ${f.venue}`.slice(0, 500) : undefined,
  }], { session: s });
  f.event = event._id;
}

async function withFixture(id, change) {
  checkId(id);
  return tx(async (s) => {
    const f = await SportFixture.findById(id).session(s);
    if (!f) fail("Fixture not found", 404);
    await change(f, s);
    await f.save({ session: s });
    return f;
  });
}

export const listFixtures = handle(async (req, res) =>
  res.json({ fixtures: await SportFixture.find().sort({ date: -1 }).limit(300).lean() }));

export const addFixture = handle(async (req, res) => {
  const { sport, opponent, date, venue, requestBudget, note } = req.body;
  const fixture = await tx(async (s) => {
    const f = new SportFixture({
      sport, opponent, date, venue, postToEvents: req.body.postToEvents === true, createdBy: req.user._id,
    });
    if (requestBudget === true) {
      f.budget = { status: "pending", estimate: money(req.body.estimate), note, requestedBy: req.user._id };
    } else {
      await publish(f, s);
    }
    await f.save({ session: s });
    return f;
  });
  await log(req, "FIXTURE_ADDED", "SportFixture", fixture._id, { sport, opponent, budget: fixture.budget.status });
  res.status(201).json({ fixture });
});

export const updateFixture = handle(async (req, res) => {
  const { outcome, status } = req.body;
  let before;
  const fixture = await withFixture(req.params.id, async (f, s) => {
    before = { outcome: f.outcome, status: f.status };
    if (outcome !== undefined) f.outcome = String(outcome).trim();
    if (status === "cancelled") {
      f.status = status;
      if (f.event) await Event.deleteOne({ _id: f.event }, { session: s });
      f.event = undefined;
    }
  });
  await log(req, "FIXTURE_UPDATED", "SportFixture", fixture._id, { before, outcome, status });
  res.json({ fixture });
});

// sports staff send (or re-send) a request, or withdraw it
export const requestBudget = handle(async (req, res) => {
  const fixture = await withFixture(req.params.id, async (f, s) => {
    if (f.status === "cancelled") fail("Fixture is cancelled");
    if (f.budget.status === "approved") fail("Already approved. Ask admin to revise it");
    if (req.body.withdraw === true) {
      f.budget.status = "none";
      await publish(f, s);
    } else {
      Object.assign(f.budget, { status: "pending", estimate: money(req.body.estimate),
        note: req.body.note, reason: undefined, requestedBy: req.user._id });
    }
  });
  await log(req, "BUDGET_REQUEST", "SportFixture", fixture._id,
    { status: fixture.budget.status, estimate: fixture.budget.estimate });
  res.json({ fixture });
});

// admin sets, approves, revises or rejects
export const decideBudget = handle(async (req, res) => {
  const { decision, reason } = req.body;
  if (!["approve", "reject"].includes(decision)) fail("Invalid decision");
  let previous;
  const fixture = await withFixture(req.params.id, async (f, s) => {
    if (f.status === "cancelled") fail("Fixture is cancelled");
    previous = f.budget.approved;
    if (decision === "approve") {
      const amount = money(req.body.amount);
      if (!amount) fail("Set the approved amount");
      Object.assign(f.budget, { status: "approved", approved: amount, reason });
      await publish(f, s);
    } else {
      if (f.budget.status !== "pending") fail("Only pending requests can be rejected");
      Object.assign(f.budget, { status: "rejected", reason: need(reason, "Give a reason") });
    }
    f.budget.decidedBy = req.user._id;
    f.budget.decidedAt = new Date();
  });
  await log(req, `BUDGET_${fixture.budget.status.toUpperCase()}`, "SportFixture", fixture._id,
    { previous, approved: fixture.budget.approved, reason });
  res.json({ fixture });
});

export const addSpend = handle(async (req, res) => {
  const amount = money(req.body.amount);
  if (!amount) fail("Enter the amount spent");
  const description = need(req.body.description, "Describe the spend");
  const fixture = await withFixture(req.params.id, (f) => {
    if (f.budget.status !== "approved") fail("Budget is not approved");
    f.budget.spent.push({ amount, description, reference: req.body.reference, by: req.user._id, at: new Date() });
  });
  await log(req, "SPEND_ADDED", "SportFixture", fixture._id, { amount, description });
  res.status(201).json({ fixture });
});

/* ---------- AWARDS AND ACTIVITY FLAGS ---------- */
export const listAwards = handle(async (req, res) =>
  res.json({ awards: await SportAward.find().sort({ createdAt: -1 }).limit(300).lean() }));

export const addAward = handle(async (req, res) => {
  const { studentId, discipline, award } = req.body;
  const studentName = await person("student", studentId);
  const created = await SportAward.create({ student: studentId, studentName, discipline,
    award: award || undefined, createdBy: req.user._id });
  await log(req, "AWARD_ADDED", "SportAward", created._id, { studentName, discipline });
  res.status(201).json({ award: created });
});

// read-only: restrictions and emergency steps, never conditions or medication
export const activityFlags = handle(async (req, res) => {
  const present = { $exists: true, $nin: ["", null] };
  const records = await StudentMedical.find({ $or: [{ restrictions: present }, { emergencyInstructions: present }] })
    .select("student restrictions emergencyInstructions")
    .populate("student", "firstName lastName admissionNumber status").lean();
  await log(req, "FLAGS_VIEWED", "StudentMedical", undefined, { count: records.length });
  res.json({ flags: records.filter((r) => r.student?.status === "active") });
});

/* ---------- ACCESS, SWITCH, AUDIT ---------- */
export const listStaff = handle(async (req, res) =>
  res.json({ staff: await User.find({ role: { $in: STAFF }, isActive: true })
    .select("fullName role moderatorTitle extraRoles").sort({ fullName: 1 }).lean() }));

export const setSportsAccess = handle(async (req, res) => {
  checkId(req.params.userId);
  const on = req.body.sports === true;
  const user = await User.findOneAndUpdate({ _id: req.params.userId, role: { $in: STAFF } },
    on ? { $addToSet: { extraRoles: "sports" } } : { $pull: { extraRoles: "sports" } }, { new: true });
  if (!user) fail("Staff member not found", 404);
  await log(req, on ? "ACCESS_GRANTED" : "ACCESS_REMOVED", "User", user._id, { name: user.fullName });
  res.json({ user });
});

export const logSwitch = handle(async (req, res) => {
  await log(req, "DASHBOARD_SWITCH", "User", req.user._id, { to: String(req.body.to || "sports") });
  res.json({ ok: true });
});

export const listActivity = handle(async (req, res) =>
  res.json({ logs: await AuditLog.find({ action: /^SPORTS_/ }).sort({ createdAt: -1 }).limit(500).lean() }));
