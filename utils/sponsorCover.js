const key = (p) => `${p.academicYear}|${p.term}`;
export const cmpPeriod = (a, b) => key(a).localeCompare(key(b), undefined, { numeric: true });
const has = (p) => !!p?.academicYear;

export const isVoid = (r) =>
  has(r.startsAt) &&
  ((has(r.stoppedAt) && cmpPeriod(r.stoppedAt, r.startsAt) <= 0) ||
    (has(r.endsAt) && cmpPeriod(r.endsAt, r.startsAt) < 0));

const inRange = (r, p) =>
  !isVoid(r) &&
  (!has(r.startsAt) || cmpPeriod(p, r.startsAt) >= 0) &&
  (!has(r.endsAt) || cmpPeriod(p, r.endsAt) <= 0) &&
  (!has(r.stoppedAt) || cmpPeriod(p, r.stoppedAt) < 0);

// records must be newest first
export const pickRecord = (records, p) =>
  records.find((r) => inRange(r, p)) ||
  records.find((r) => !isVoid(r) && r.includeArrears && has(r.startsAt) && cmpPeriod(p, r.startsAt) < 0) ||
  null;

export function sponsorTypes(records, p) {
  const out = new Map();
  const internal = new Map();
  for (const r of records) {
    const id = String(r.student);
    if (r.type === "internal") internal.set(id, [...(internal.get(id) || []), r]);
    else if (r.open) out.set(id, "external");
  }
  for (const [id, list] of internal) if (pickRecord(list, p)) out.set(id, "internal");
  return out;
}

export function applyCover(inv, sp, { capLeft = Infinity, carryIn = 0 } = {}) {
  const early = has(sp?.startsAt) && cmpPeriod(inv, sp.startsAt) < 0;
  const extras = new Set((sp?.includeExtras || []).map(String));
  let fixedLeft = sp?.cover === "fixed" ? sp.value + carryIn : 0;
  for (const li of inv.lineItems) {
    const gross = li.amountExpected + (li.sponsored || 0);
    const covered = sp && (early || li.kind === "arrears"
      ? sp.includeArrears
      : li.kind === "fee" || extras.has(String(li.feeTypeId)));
    let want = 0;
    if (covered) {
      if (sp.cover === "full") want = gross;
      else if (sp.cover === "percent") want = Math.round((gross * sp.value) / 100);
      else want = Math.min(gross, fixedLeft);
    }
    want = Math.max(0, Math.min(want, gross - li.amountPaid, capLeft));
    capLeft -= want;
    if (sp?.cover === "fixed") fixedLeft -= want;
    li.sponsored = want;
    li.sponsorshipId = want ? sp._id : undefined;
    li.amountExpected = gross - want;
  }
  inv.sponsorCarry = sp?.cover === "fixed" && !early
    ? { sponsorshipId: sp._id, amount: fixedLeft }
    : undefined;
}
