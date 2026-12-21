// utils/feePlanner.js — term/period maths and fee-amount resolution (pure functions, no DB)

export const cmpYear = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });

// Every term of every academic year in calendar order. `ordinal` is its position in that list.
export function listPeriods(school) {
  const years = [...(school.academicYears || [])].sort((a, b) => cmpYear(a.year, b.year));
  const out = [];
  for (const y of years) {
    for (const t of y.terms || []) {
      out.push({
        year: y.year,
        term: t.name,
        key: `${y.year}|${t.name}`,
        startDate: t.startDate || null,
        endDate: t.endDate || null,
        isCurrent: !!(y.isCurrent && t.isCurrent),
        yearIsCurrent: !!y.isCurrent,
        ordinal: out.length,
      });
    }
  }
  return out;
}

export const currentPeriod = (periods) =>
  periods.find((p) => p.isCurrent) || periods.find((p) => p.yearIsCurrent) || null;

export const nextPeriod = (periods, cur) => (cur ? periods[cur.ordinal + 1] || null : null);

// months a term covers (from its dates; 3 when dates are missing) — used for monthly fees
export function monthsIn(p) {
  if (p.startDate && p.endDate) {
    const days = (new Date(p.endDate) - new Date(p.startDate)) / 864e5;
    if (days > 0) return Math.max(1, Math.round(days / 30.4375));
  }
  return 3;
}

// What this fee charges in this period (0 = nothing)
export function amountForPeriod(fee, p, periods) {
  if (!fee.isDefault && fee.academicYear !== p.year) return 0;
  if (fee.frequency === "term") return fee.termAmounts?.find((t) => t.termName === p.term)?.amount || 0;
  if (fee.frequency === "month") return (fee.amount || 0) * monthsIn(p);
  const billTerm = fee.billTerm || periods.find((x) => x.year === p.year)?.term;
  return billTerm === p.term ? fee.amount || 0 : 0;
}

export const yearTotal = (fee, periods, year) =>
  periods.filter((p) => p.year === year).reduce((s, p) => s + amountForPeriod(fee, p, periods), 0);

// The figure a breakdown must add up to
export const feeBasis = (f) =>
  f.frequency === "term" ? (f.termAmounts || []).reduce((s, t) => s + t.amount, 0) : f.amount || 0;

// Splits one period's charge across the breakdown, proportionally; the last row absorbs rounding.
export function splitComponents(fee, total) {
  const parts = fee.components || [];
  if (!parts.length || !total) return [];
  const weight = parts.reduce((s, c) => s + c.amount, 0);
  if (!weight) return [];
  let left = total;
  return parts.map((c, i) => {
    const amount = i === parts.length - 1 ? left : Math.round((total * c.amount) / weight);
    left -= amount;
    return { name: c.name, amount };
  });
}

// Has billing for this fee started by period p?
export function reached(startsAt, p, periods) {
  if (!startsAt?.academicYear) return true;
  const s = periods.find((x) => x.year === startsAt.academicYear && x.term === startsAt.term);
  return !s || p.ordinal >= s.ordinal;
}
