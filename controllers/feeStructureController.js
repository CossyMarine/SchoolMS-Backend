// controllers/feeStructureController.js
// Fee setup, billing runs, per-student exceptions, arrears-aware roster and Excel imports.
// Every money-affecting write runs in ONE transaction together with its ledger-chain block.
import mongoose from "mongoose";
import School from "../models/School.js";
import Class from "../models/Class.js";
import Student from "../models/Student.js";
import FeeInvoice from "../models/FeeInvoice.js";
import { saveBills } from "../utils/feeCredit.js";
import FeeStructure from "../models/FeeStructure.js";
import Sponsorship from "../models/Sponsorship.js";
import { sponsorTypes } from "../utils/sponsorCover.js";
import { cleanAudience, inAudience, describeAudience } from "../utils/audience.js";
import StudentFeeOverride from "../models/StudentFeeOverride.js";
import { appendBlock } from "../models/LedgerBlock.js";
import { logAction } from "../models/AuditLog.js";
import { buildRoster } from "./feeAdminController.js";
import {
  listPeriods, currentPeriod, nextPeriod, amountForPeriod, splitComponents,
  reached, feeBasis, yearTotal, cmpYear,
} from "../utils/feePlanner.js";

const MAX = 10_000_000;
const MAX_ROWS = 500; // express.json() defaults to a 100 kb body — keep imports small
const FREQ = ["term", "month", "year"];

/* ------------------------------- helpers ------------------------------- */

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const send = (res, err, fallback) => {
  if (err?.code === 11000) return res.status(409).json({ message: "That already exists (same fee name, or a record created a moment ago)" });
  const status = err?.status || 500;
  res.status(status).json(status === 500 ? { message: fallback, error: err.message } : { message: err.message });
};
async function inTx(work) {
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => {
      out = await work(session);
    });
    return out;
  } finally {
    session.endSession();
  }
}
const int = (v) => Math.round(Number(v));
const yes = (v) => v === true || /^(y|yes|true|1)$/i.test(String(v ?? "").trim());
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fmtN = (n) => Number(n || 0).toLocaleString("en-KE");
const given = (v) => v !== undefined && v !== null && String(v).trim() !== "";
const money = (v) => Number(String(v).replace(/,/g, "").trim());

async function loadPlan() {
  const school = await School.getConfig();
  const periods = listPeriods(school);
  return { school, periods, cur: currentPeriod(periods) };
}
const classNameMap = async () => new Map((await Class.find().select("name").lean()).map((c) => [String(c._id), c.name]));

// `from` and every later term of the same academic year
const yearFrom = (periods, from) => periods.filter((p) => p.year === from.year && p.ordinal >= from.ordinal);

/* ------------------------- validation + readable diffs ------------------------- */

async function cleanFeeInput(b, { periods, existing }) {
  const name = String(b.name ?? "").trim();
  if (name.length < 2 || name.length > 80) throw fail("Give the fee a name (2–80 characters)");

  const category = existing ? existing.category : b.category;
  if (!["core", "extra"].includes(category)) throw fail("Choose normal fee or extra charge");
  const isDefault = existing ? existing.isDefault : !!b.isDefault;
  let academicYear = existing ? existing.academicYear : String(b.academicYear || "").trim();
  if (!isDefault) {
    if (!academicYear || !periods.some((p) => p.year === academicYear)) throw fail("Pick the academic year this fee belongs to");
  } else academicYear = undefined;

  if (!FREQ.includes(b.frequency)) throw fail("Choose how the fee is charged");
  const terms = new Set(periods.filter((p) => isDefault || p.year === academicYear).map((p) => p.term));
  if (!terms.size) throw fail("Add an academic year with terms in Settings first");

  const out = {
    audience: cleanAudience(b.audience ?? existing?.audience),
    name,
    code: String(b.code || "").trim().toUpperCase().slice(0, 8) || undefined,
    frequency: b.frequency,
    optional: category === "extra" && !!b.optional,
    addToFees: category === "extra" && yes(b.addToFees ?? existing?.addToFees),
    termAmounts: [],
    amount: 0,
    billTerm: undefined,
  };

  if (b.frequency === "term") {
    const seen = new Set();
    for (const t of Array.isArray(b.termAmounts) ? b.termAmounts : []) {
      const termName = String(t.termName || "").trim();
      const amount = int(t.amount || 0);
      if (!terms.has(termName)) throw fail(`"${termName}" is not a term in the academic calendar`);
      if (seen.has(termName)) throw fail(`"${termName}" appears twice`);
      if (!Number.isInteger(amount) || amount < 0 || amount > MAX) throw fail(`Invalid amount for ${termName}`);
      seen.add(termName);
      if (amount > 0) out.termAmounts.push({ termName, amount });
    }
    if (!out.termAmounts.length) throw fail("Enter an amount for at least one term");
  } else {
    out.amount = int(b.amount);
    if (!(out.amount > 0) || out.amount > MAX) throw fail("Enter an amount greater than 0");
    if (b.frequency === "year") {
      const bt = String(b.billTerm || "").trim();
      if (bt && !terms.has(bt)) throw fail(`"${bt}" is not a term in the academic calendar`);
      out.billTerm = bt || undefined;
    }
  }

  const comps = Array.isArray(b.components) ? b.components : [];
  if (comps.length > 15) throw fail("A breakdown can have at most 15 lines");
  const names = new Set();
  out.components = comps.map((c) => {
    const cname = String(c.name || "").trim().slice(0, 40);
    const camount = int(c.amount);
    if (!cname) throw fail("Every breakdown line needs a name");
    if (names.has(cname.toLowerCase())) throw fail(`"${cname}" is in the breakdown twice`);
    if (!(camount > 0) || camount > MAX) throw fail(`Enter an amount for "${cname}"`);
    names.add(cname.toLowerCase());
    return { name: cname, amount: camount };
  });
  if (out.components.length) {
    const sum = out.components.reduce((s, c) => s + c.amount, 0);
    const basis = feeBasis(out);
    if (sum !== basis) throw fail(`The breakdown adds up to KES ${fmtN(sum)} but the fee is KES ${fmtN(basis)}`);
  }

  const ids = [...new Set((Array.isArray(b.classIds) ? b.classIds : []).map(String))];
  if (ids.some((i) => !mongoose.isValidObjectId(i))) throw fail("Invalid class selected");
  if (ids.length && (await Class.countDocuments({ _id: { $in: ids } })) !== ids.length) throw fail("A selected class no longer exists");
  out.classes = ids;
  return out;
}

function snapshot(f, classNames) {
  return {
    Name: f.name,
    Code: f.code || "—",
    Charged: { term: "Per term", month: "Monthly", year: "Once a year" }[f.frequency],
    "Term amounts": f.frequency === "term" ? (f.termAmounts || []).map((t) => `${t.termName} ${fmtN(t.amount)}`).join(", ") : "—",
    Amount: f.frequency === "term" ? "—" : fmtN(f.amount),
    "Bill term": f.billTerm || "—",
    Breakdown: (f.components || []).map((c) => `${c.name} ${fmtN(c.amount)}`).join(", ") || "—",
    Classes: (f.classes || []).length ? f.classes.map((id) => classNames.get(String(id)) || "?").join(", ") : "All classes",
    Optional: f.optional ? "Yes" : "No",
    "Added to fees": f.addToFees ? "Yes" : "No",
    "Who is billed": describeAudience(f.audience),
  };
}
const diff = (a, b) =>
  Object.keys(b).filter((k) => a[k] !== b[k]).map((k) => ({ field: k, from: String(a[k]).slice(0, 300), to: String(b[k]).slice(0, 300) }));

function addHistory(fee, req, action, note, changes = []) {
  fee.history.push({ by: req.user._id, byName: req.user.fullName, action, note: note ? String(note).slice(0, 300) : undefined, changes });
}

/* ------------------------------- billing engine ------------------------------- */

// Builds (does not save) the invoice lines every active fee wants in `period`. Idempotent:
// a student who already has a line for a fee is skipped. `onlyExisting` is used when backfilling
// a past term — it only touches students who were already invoiced for that term.
async function billPeriod({ period, periods, fees, studentIds, onlyExisting = false, session }) {
  const out = { period: { year: period.year, term: period.term }, newInvoices: 0, newLines: 0, amount: 0, byFee: {}, noAmount: [], docs: [], ids: new Set() };
  const applicable = [];
  for (const f of fees) {
    if (!reached(f.startsAt, period, periods)) continue;
    if (!f.isDefault && f.academicYear !== period.year) continue;
    const total = amountForPeriod(f, period, periods);
    if (total > 0) applicable.push({ f, total });
    else if (f.frequency === "term") out.noAmount.push(f.name);
  }
  if (!applicable.length) return out;

  const filter = { status: "active" };
  if (studentIds) filter._id = { $in: studentIds };
  const students = await Student.find(filter).select("class dorm boardingStatus").lean().session(session || null);
  if (!students.length) return out;

  const [overrides, invoices] = await Promise.all([
    StudentFeeOverride.find({ fee: { $in: applicable.map((x) => x.f._id) } }).select("student fee mode").lean().session(session || null),
    FeeInvoice.find({ academicYear: period.year, term: period.term, student: { $in: students.map((s) => s._id) } }).session(session || null),
  ]);
  const ov = new Map(overrides.map((o) => [`${o.student}|${o.fee}`, o.mode]));
  const sponsorships = await Sponsorship.find().sort({ createdAt: -1 }).lean().session(session || null);
  const sponsorType = sponsorTypes(sponsorships, { academicYear: period.year, term: period.term });
  const inv = new Map(invoices.map((i) => [String(i.student), i]));
  const touched = new Set();

  for (const { f, total } of applicable) {
    const scope = (f.classes || []).map(String);
    for (const s of students) {
      if (scope.length && !scope.includes(String(s.class))) continue;
      const mode = ov.get(`${s._id}|${f._id}`);
      if (f.optional ? mode !== "include" : mode === "exclude") continue;
      // fee-wide rule; an individual opt-in always wins
      if (mode !== "include" && !inAudience(f.audience, s, sponsorType.get(String(s._id)))) continue;

      const sid = String(s._id);
      let doc = inv.get(sid);
      if (doc?.lineItems.some((li) => String(li.feeTypeId) === String(f._id))) continue;
      if (!doc) {
        if (onlyExisting) continue;
        doc = new FeeInvoice({ student: s._id, academicYear: period.year, term: period.term, lineItems: [] });
        inv.set(sid, doc);
        out.newInvoices++;
      }
      doc.lineItems.push({
        feeTypeId: f._id,
        name: f.name,
        kind: f.category === "extra" ? "extra" : "fee",
        separate: f.category === "extra" && !f.addToFees, // own balance, never fee arrears
        amountExpected: total,
        components: splitComponents(f, total),
      });
      touched.add(doc);
      out.ids.add(sid);
      out.newLines++;
      out.amount += total;
      const row = (out.byFee[f._id] ||= { id: String(f._id), name: f.name, lines: 0, amount: 0 });
      row.lines++;
      row.amount += total;
    }
  }
  touched.forEach((d) => d.recalculate());
  out.docs = [...touched];
  return out;
}

// Bills several terms in order. With save=false it is a dry run.
// `backfillBefore`: terms earlier than this one only touch students already invoiced.
async function billTerms({ terms, periods, fees, studentIds, backfillBefore, actor, session, save = true }) {
  const out = { newInvoices: 0, newLines: 0, amount: 0, byFee: {}, noAmount: [], terms: [] };
  const people = new Set();
  for (const p of terms) {
    const onlyExisting = !!backfillBefore && p.ordinal < backfillBefore.ordinal;
    const r = await billPeriod({ period: p, periods, fees, studentIds, onlyExisting, session });
    if (save) await saveBills(r.docs, { actor, session });
    out.terms.push(p.term);
    out.newInvoices += r.newInvoices;
    out.newLines += r.newLines;
    out.amount += r.amount;
    out.noAmount.push(...r.noAmount);
    r.ids.forEach((id) => people.add(id));
    for (const [id, x] of Object.entries(r.byFee)) {
      const row = (out.byFee[id] ||= { id: x.id, name: x.name, lines: 0, amount: 0 });
      row.lines += x.lines;
      row.amount += x.amount;
    }
  }
  out.students = people.size;
  return out;
}

const summarise = (r, period) => ({
  period: { year: period.year, term: period.term }, terms: r.terms,
  students: r.students, newInvoices: r.newInvoices, newLines: r.newLines, amount: r.amount,
  byFee: Object.values(r.byFee), noAmount: [...new Set(r.noAmount)],
});

// Removes UNPAID lines of a fee from terms that haven't started. Paid or part-paid lines stay.
async function dropUpcoming({ fee, periods, cur, session }) {
  const out = { removed: 0, keptPaid: 0, students: new Set(), keys: new Set() };
  if (!cur) return out;
  const upcoming = new Set(periods.filter((p) => p.ordinal > cur.ordinal).map((p) => p.key));
  const invs = await FeeInvoice.find({ "lineItems.feeTypeId": fee._id }).session(session);
  for (const inv of invs) {
    const key = `${inv.academicYear}|${inv.term}`;
    if (!upcoming.has(key)) continue;
    const li = inv.lineItems.find((l) => String(l.feeTypeId) === String(fee._id));
    if (!li) continue;
    if (li.amountPaid > 0) { out.keptPaid++; continue; }
    inv.lineItems.pull(li._id);
    inv.recalculate();
    await inv.save({ session });
    out.removed++;
    out.students.add(String(inv.student));
    out.keys.add(key);
  }
  return out;
}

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

/* ------------------------------- fee CRUD ------------------------------- */

function resolveStart(start, { periods, cur, isDefault, academicYear }) {
  if (!periods.length) throw fail("Add an academic year with terms in Settings first");
  if (!cur) throw fail("Set the current academic year and term in Settings first");
  let p;
  if (!start || start === "next") p = nextPeriod(periods, cur) || cur;
  else if (start === "current") p = cur;
  else p = periods.find((x) => x.key === start);
  if (!p) throw fail("Pick a valid start term");
  if (!isDefault && p.year !== academicYear) {
    const inYear = periods.filter((x) => x.year === academicYear);
    if (p.ordinal < inYear[0].ordinal) p = inYear[0];
    else throw fail(`${academicYear} has already ended for "next term" — start it from the current term instead`);
  }
  return p;
}

async function createFee(body, { req, periods, cur }) {
  const category = body.category;
  const data = await cleanFeeInput(body, { periods });
  const isDefault = !!body.isDefault;
  const academicYear = isDefault ? undefined : String(body.academicYear || "").trim();
  const start = resolveStart(body.start, { periods, cur, isDefault, academicYear });

  return inTx(async (session) => {
    const fee = new FeeStructure({
      ...data, category, isDefault, academicYear,
      startsAt: { academicYear: start.year, term: start.term },
      createdBy: req.user._id,
    });
    addHistory(fee, req, "created", `Billing starts ${start.term} ${start.year}`);
    await fee.save({ session });

    // from the start term to the end of the current year
    const terms = periods.filter((p) => p.ordinal >= start.ordinal && (p.ordinal <= cur.ordinal || p.year === cur.year));
    const r = await billTerms({ terms, periods, fees: [fee], backfillBefore: cur, actor: req.user, session });
    const billed = { lines: r.newLines, amount: r.amount };

    await appendBlock({
      action: "FEE_CREATED",
      payload: { feeId: String(fee._id), name: fee.name, startsAt: start.key, ...billed },
      actorName: req.user.fullName,
      session,
    });
    return { fee, billed };
  });
}

// POST /api/fees/structures
export const createStructure = async (req, res) => {
  try {
    const { periods, cur } = await loadPlan();
    const { fee, billed } = await createFee(req.body, { req, periods, cur });
    await logAction({ actor: req.user, action: "FEE_CREATED", targetType: "FeeStructure", targetId: fee._id, details: { name: fee.name, ...billed }, req });
    res.status(201).json({ fee, billed });
  } catch (err) {
    send(res, err, "Failed to create fee");
  }
};

// PATCH /api/fees/structures/:id — terms already due keep their amounts; unpaid upcoming terms are re-billed
export const updateStructure = async (req, res) => {
  try {
    const { periods, cur } = await loadPlan();
    const names = await classNameMap();
    const { fee, changes, repriced, keptPaid } = await inTx(async (session) => {
      const doc = await FeeStructure.findOne({ _id: req.params.id, status: { $ne: "deleted" } }).session(session);
      if (!doc) throw fail("Fee not found", 404);
      const before = snapshot(doc, names);
      const who = JSON.stringify(cleanAudience(doc.audience));
      doc.set(await cleanFeeInput(req.body, { periods, existing: doc }));
      const changes = diff(before, snapshot(doc, names));
      if (who !== JSON.stringify(cleanAudience(doc.audience)) && !changes.some((c) => c.field === "Who is billed")) {
        changes.push({ field: "Who is billed", from: before["Who is billed"], to: `${describeAudience(doc.audience)} (list changed)` });
      }
      if (!changes.length) return { fee: doc, changes, repriced: 0, keptPaid: 0 };
      addHistory(doc, req, "edited", req.body.note, changes);
      await doc.save({ session });

      let dropped = { removed: 0, keptPaid: 0, students: new Set(), keys: new Set() };
      if (changes.some((c) => !["Name", "Code"].includes(c.field))) {
        dropped = await dropUpcoming({ fee: doc, periods, cur, session });
        if (dropped.removed && doc.status === "active") {
          const terms = periods.filter((p) => p.ordinal > cur.ordinal && (p.year === cur.year || dropped.keys.has(p.key)));
          await billTerms({ terms, periods, fees: [doc], studentIds: [...dropped.students], actor: req.user, session });
        }
      }

      await appendBlock({
        action: "FEE_EDITED",
        payload: { feeId: String(doc._id), name: doc.name, fields: changes.map((c) => c.field), repriced: dropped.removed, keptPaid: dropped.keptPaid },
        actorName: req.user.fullName,
        session,
      });
      return { fee: doc, changes, repriced: dropped.removed, keptPaid: dropped.keptPaid };
    });
    if (changes.length) {
      await logAction({ actor: req.user, action: "FEE_EDITED", targetType: "FeeStructure", targetId: fee._id, details: { fields: changes.map((c) => c.field), repriced, keptPaid }, req });
    }
    res.json({ fee, changed: changes.length, repriced, keptPaid });
  } catch (err) {
    send(res, err, "Failed to update fee");
  }
};

// PATCH /api/fees/structures/:id/status  { status: "active"|"disabled", reason }
// Disabling stops new billing and removes unpaid upcoming terms. Due and paid lines stay.
export const setStructureStatus = async (req, res) => {
  try {
    const status = req.body.status;
    if (!["active", "disabled"].includes(status)) return res.status(400).json({ message: "Invalid status" });
    const reason = String(req.body.reason || "").trim();
    if (status === "disabled" && reason.length < 4) return res.status(400).json({ message: "Give a short reason for disabling this fee" });
    const { periods, cur } = await loadPlan();

    const fee = await inTx(async (session) => {
      const doc = await FeeStructure.findOne({ _id: req.params.id, status: { $ne: "deleted" } }).session(session);
      if (!doc) throw fail("Fee not found", 404);
      if (doc.status === status) return doc;
      doc.status = status;
      doc.disabledReason = status === "disabled" ? reason : undefined;
      addHistory(doc, req, status === "disabled" ? "disabled" : "enabled", reason);
      await doc.save({ session });
      const dropped = status === "disabled" ? await dropUpcoming({ fee: doc, periods, cur, session }) : null;
      await appendBlock({
        action: status === "disabled" ? "FEE_DISABLED" : "FEE_ENABLED",
        payload: { feeId: String(doc._id), name: doc.name, ...(dropped && { removed: dropped.removed, keptPaid: dropped.keptPaid }) },
        actorName: req.user.fullName,
        session,
      });
      return doc;
    });
    await logAction({ actor: req.user, action: status === "disabled" ? "FEE_DISABLED" : "FEE_ENABLED", targetType: "FeeStructure", targetId: fee._id, details: { name: fee.name, reason }, req });
    res.json({ fee });
  } catch (err) {
    send(res, err, "Failed to change fee status");
  }
};

// DELETE /api/fees/structures/:id  { reason }
// Hides the fee and stops billing it. Payments and due balances are not touched.
export const deleteStructure = async (req, res) => {
  try {
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 4) return res.status(400).json({ message: "Give a short reason for deleting this fee" });
    const { periods, cur } = await loadPlan();

    const { fee, record } = await inTx(async (session) => {
      const doc = await FeeStructure.findOne({ _id: req.params.id, status: { $ne: "deleted" } }).session(session);
      if (!doc) throw fail("Fee not found", 404);
      const [sum] = await FeeInvoice.aggregate([
        { $unwind: "$lineItems" },
        { $match: { "lineItems.feeTypeId": doc._id } },
        { $group: { _id: null, billed: { $sum: "$lineItems.amountExpected" }, paid: { $sum: "$lineItems.amountPaid" }, invoices: { $sum: 1 } } },
      ]).session(session);
      const statusBefore = doc.status;
      doc.status = "deleted";
      addHistory(doc, req, "deleted", reason);
      await doc.save({ session });
      const dropped = await dropUpcoming({ fee: doc, periods, cur, session });
      const record = {
        name: doc.name,
        reason,
        statusBefore,
        billedSoFar: sum?.billed || 0,
        collectedSoFar: sum?.paid || 0,
        invoicesKept: (sum?.invoices || 0) - dropped.removed,
        upcomingRemoved: dropped.removed,
      };
      await appendBlock({ action: "FEE_DELETED", payload: { feeId: String(doc._id), ...record }, actorName: req.user.fullName, session });
      return { fee: doc, record };
    });

    await logAction({ actor: req.user, action: "FEE_DELETED", targetType: "FeeStructure", targetId: fee._id, details: record, req });
    res.json({ message: "Fee deleted" });
  } catch (err) {
    send(res, err, "Failed to delete fee");
  }
};

// GET /api/fees/structures
export const listStructures = async (req, res) => {
  try {
    const [{ periods, cur }, fees, names, stuAgg, ovAgg, billAgg] = await Promise.all([
      loadPlan(),
      FeeStructure.find({ status: { $ne: "deleted" } }).sort({ category: 1, status: 1, name: 1 }).select("-history").lean(),
      classNameMap(),
      Student.aggregate([{ $match: { status: "active" } }, { $group: { _id: "$class", n: { $sum: 1 } } }]),
      StudentFeeOverride.aggregate([{ $group: { _id: { fee: "$fee", mode: "$mode" }, n: { $sum: 1 } } }]),
      FeeInvoice.aggregate([
        { $unwind: "$lineItems" },
        { $group: { _id: "$lineItems.feeTypeId", billed: { $sum: "$lineItems.amountExpected" }, paid: { $sum: "$lineItems.amountPaid" }, lines: { $sum: 1 } } },
      ]),
    ]);
    const stuBy = new Map(stuAgg.map((r) => [String(r._id), r.n]));
    const everyone = [...stuBy.values()].reduce((a, b) => a + b, 0);
    const ovBy = new Map(ovAgg.map((r) => [`${r._id.fee}|${r._id.mode}`, r.n]));
    const billBy = new Map(billAgg.map((r) => [String(r._id), r]));

    res.json({
      current: cur,
      structures: fees.map((f) => {
        const b = billBy.get(String(f._id));
        return {
          id: String(f._id),
          name: f.name, code: f.code || "", category: f.category, frequency: f.frequency, audience: f.audience,
          termAmounts: f.termAmounts || [], amount: f.amount || 0, billTerm: f.billTerm || "",
          components: f.components || [],
          classIds: (f.classes || []).map(String),
          classNames: (f.classes || []).map((c) => names.get(String(c)) || "?"),
          optional: !!f.optional, addToFees: !!f.addToFees, isDefault: !!f.isDefault, academicYear: f.academicYear || "",
          startsAt: f.startsAt || null, status: f.status, disabledReason: f.disabledReason || "",
          yearTotal: yearTotal(f, periods, f.academicYear || cur?.year),
          inScope: f.classes?.length ? f.classes.reduce((a, c) => a + (stuBy.get(String(c)) || 0), 0) : everyone,
          excluded: ovBy.get(`${f._id}|exclude`) || 0,
          optedIn: ovBy.get(`${f._id}|include`) || 0,
          billed: b?.billed || 0, collected: b?.paid || 0, lines: b?.lines || 0,
        };
      }),
    });
  } catch (err) {
    send(res, err, "Failed to load fees");
  }
};

// GET /api/fees/structures/:id — with full change history
export const getStructure = async (req, res) => {
  try {
    const fee = await FeeStructure.findById(req.params.id).lean();
    if (!fee) return res.status(404).json({ message: "Fee not found" });
    fee.history = [...(fee.history || [])].reverse().slice(0, 100);
    res.json({ fee });
  } catch (err) {
    send(res, err, "Failed to load fee");
  }
};

/* ------------------------- per-student exclusions / opt-ins ------------------------- */

// mode: "exclude" (normal fees) · "include" (optional fees) · "clear" (back to the fee's default behaviour)
async function applyOverride({ fee, student, mode, reason, req, periods, cur, session }) {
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

// PUT /api/fees/structures/:id/students/:studentId  { mode, reason }
export const setStudentOverride = async (req, res) => {
  try {
    const mode = req.body.mode;
    if (!["exclude", "include", "clear"].includes(mode)) return res.status(400).json({ message: "Invalid action" });
    const { periods, cur } = await loadPlan();
    const out = await inTx(async (session) => {
      const [fee, student] = await Promise.all([
        FeeStructure.findOne({ _id: req.params.id, status: { $ne: "deleted" } }).session(session),
        Student.findOne({ _id: req.params.studentId, status: "active" }).select("class admissionNumber").session(session),
      ]);
      if (!fee) throw fail("Fee not found", 404);
      if (!student) throw fail("Student not found", 404);
      return applyOverride({ fee, student, mode, reason: String(req.body.reason || "").trim(), req, periods, cur, session });
    });
    await logAction({ actor: req.user, action: "FEE_OVERRIDE", targetType: "FeeStructure", targetId: req.params.id, details: { student: req.params.studentId, mode }, req });
    res.json(out);
  } catch (err) {
    send(res, err, "Failed to save");
  }
};

// GET /api/fees/structures/:id/students?q=  — students this fee could apply to, with their state
export const listFeeStudents = async (req, res) => {
  try {
    const fee = await FeeStructure.findById(req.params.id).lean();
    if (!fee) return res.status(404).json({ message: "Fee not found" });
    const filter = { status: "active" };
    if (fee.classes?.length) filter.class = { $in: fee.classes };
    const q = String(req.query.q || "").trim();
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      filter.$or = [{ firstName: rx }, { lastName: rx }, { admissionNumber: rx }];
    }
    const students = await Student.find(filter).select("admissionNumber firstName lastName class stream")
      .populate("class", "name").sort({ admissionNumber: 1 }).limit(300).lean();
    const ids = students.map((s) => s._id);
    const [ovs, billed] = await Promise.all([
      StudentFeeOverride.find({ fee: fee._id, student: { $in: ids } }).select("student mode reason").lean(),
      FeeInvoice.aggregate([
        { $match: { student: { $in: ids }, "lineItems.feeTypeId": fee._id } },
        { $group: { _id: "$student", n: { $sum: 1 } } },
      ]),
    ]);
    const ovBy = new Map(ovs.map((o) => [String(o.student), o]));
    const billedBy = new Map(billed.map((b) => [String(b._id), b.n]));
    res.json({
      optional: !!fee.optional,
      students: students.map((s) => ({
        id: String(s._id),
        admissionNumber: s.admissionNumber,
        name: `${s.firstName} ${s.lastName}`,
        className: `${s.class?.name || "—"}${s.stream ? ` ${s.stream}` : ""}`,
        mode: ovBy.get(String(s._id))?.mode || null,
        reason: ovBy.get(String(s._id))?.reason || "",
        billedTerms: billedBy.get(String(s._id)) || 0,
      })),
    });
  } catch (err) {
    send(res, err, "Failed to load students");
  }
};

/* ------------------------------- arrears-aware roster ------------------------------- */

// GET /api/fees/roster — buildRoster() plus carried-forward arrears.
//   yearBilled  = everything billed this year   arrearsBF    = unpaid fees from earlier years
//   arrearsTerms = unpaid fees, earlier terms   restOfYear   = fees for terms not started
//   balance     = all school fees still owed    dueNow       = balance - restOfYear
//   extrasDue   = separate extra charges (never counted as fee arrears)
export const getRoster = async (req, res) => {
  try {
    const base = await buildRoster({ academicYear: req.query.academicYear, classId: req.query.classId });
    const { periods, cur } = await loadPlan();
    const year = base.academicYear;
    const ord = new Map(periods.map((p) => [p.key, p.ordinal]));
    const invoices = await FeeInvoice.find({ student: { $in: base.students.map((s) => s.id) }, balance: { $gt: 0 } })
      .select("student academicYear term lineItems").lean();

    const acc = new Map();
    const blank = () => ({ bf: 0, terms: 0, upcoming: 0, extra: 0, extraYear: 0 });
    for (const i of invoices) {
      const a = acc.get(String(i.student)) || blank();
      let fees = 0;
      let extra = 0;
      for (const li of i.lineItems) {
        const owed = Math.max(0, li.amountExpected - li.amountPaid);
        if (li.separate) extra += owed;
        else fees += owed;
      }
      a.extra += extra;
      if (i.academicYear === year) a.extraYear += extra;
      if (year && cmpYear(i.academicYear, year) < 0) a.bf += fees;
      else if (cur && i.academicYear === year) {
        const o = ord.get(`${i.academicYear}|${i.term}`);
        if (o !== undefined && o < cur.ordinal) a.terms += fees;
        else if (o !== undefined && o > cur.ordinal) a.upcoming += fees;
      }
      acc.set(String(i.student), a);
    }

    res.json({
      ...base,
      students: base.students.map((r) => {
        const a = acc.get(r.id) || blank();
        const balance = Math.max(0, r.balance + a.bf - a.extraYear);
        return {
          ...r,
          yearBilled: r.billed,
          billed: r.billed + a.bf,
          arrearsBF: a.bf,
          arrearsTerms: a.terms,
          arrears: a.bf + a.terms,
          balance,
          dueNow: Math.max(0, balance - a.upcoming),
          restOfYear: a.upcoming,
          extrasDue: a.extra,
          parentDue: Math.max(0, r.parentDue + a.bf - a.extraYear - a.upcoming),
        };
      }),
    });
  } catch (err) {
    send(res, err, "Failed to load fee roster");
  }
};

/* ------------------------------- Excel imports ------------------------------- */
// The browser parses the spreadsheet and sends rows. Each row is validated and saved on its own
// transaction, so one bad row never blocks the rest. Responses are { imported, total, errors }.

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
