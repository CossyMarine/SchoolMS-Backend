// Validation + readable diffs
import mongoose from "mongoose";
import Class from "../../models/Class.js";
import { cleanAudience, describeAudience } from "../../utils/audience.js";
import { feeBasis } from "../../utils/feePlanner.js";
import { MAX, fail, yes, fmtN } from "./shared.js";

const FREQ = ["term", "month", "year"];
const int = (v) => Math.round(Number(v));

export async function cleanFeeInput(b, { periods, existing }) {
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

export function snapshot(f, classNames) {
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

export const diff = (a, b) =>
  Object.keys(b).filter((k) => a[k] !== b[k]).map((k) => ({ field: k, from: String(a[k]).slice(0, 300), to: String(b[k]).slice(0, 300) }));

export function addHistory(fee, req, action, note, changes = []) {
  fee.history.push({ by: req.user._id, byName: req.user.fullName, action, note: note ? String(note).slice(0, 300) : undefined, changes });
}
