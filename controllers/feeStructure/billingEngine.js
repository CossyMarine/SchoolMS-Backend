import Student from "../../models/Student.js";
import FeeInvoice from "../../models/FeeInvoice.js";
import Sponsorship from "../../models/Sponsorship.js";
import StudentFeeOverride from "../../models/StudentFeeOverride.js";
import { saveBills } from "../../utils/feeCredit.js";
import { sponsorTypes } from "../../utils/sponsorCover.js";
import { inAudience } from "../../utils/audience.js";
import { amountForPeriod, splitComponents, reached } from "../../utils/feePlanner.js";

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
export async function billTerms({ terms, periods, fees, studentIds, backfillBefore, actor, session, save = true }) {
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

export const summarise = (r, period) => ({
  period: { year: period.year, term: period.term }, terms: r.terms,
  students: r.students, newInvoices: r.newInvoices, newLines: r.newLines, amount: r.amount,
  byFee: Object.values(r.byFee), noAmount: [...new Set(r.noAmount)],
});

// Removes UNPAID lines of a fee from terms that haven't started. Paid or part-paid lines stay.
export async function dropUpcoming({ fee, periods, cur, session }) {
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
