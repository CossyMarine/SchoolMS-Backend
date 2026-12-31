// utils/feeDue.js — one rule for "what is owed now"
import FeeInvoice from "../models/FeeInvoice.js";
import School from "../models/School.js";
import { listPeriods, currentPeriod } from "./feePlanner.js";

export async function feeContext() {
  const school = await School.getConfig();
  const periods = listPeriods(school);
  const now = currentPeriod(periods);
  const year = now?.year || school.academicYears.find((y) => y.isCurrent)?.year || null;
  const ord = new Map(periods.map((p) => [p.key, p.ordinal]));
  const isUpcoming = (i) => !!now && ord.get(`${i.academicYear}|${i.term}`) > now.ordinal;
  return { year, isUpcoming };
}

export function dueSummary(invoices, { year, isUpcoming }) {
  const s = {
    academicYear: year, billed: 0, paid: 0, balance: 0, arrears: 0,
    totalDue: 0, restOfYear: 0, extrasDue: 0, hasInvoice: false,
  };
  for (const i of invoices) {
    const cmp = year ? i.academicYear.localeCompare(year, undefined, { numeric: true }) : 0;
    const later = isUpcoming(i);
    for (const li of i.lineItems) {
      const owed = Math.max(0, li.amountExpected - li.amountPaid);
      if (li.separate) {
        s.extrasDue += owed;
        continue;
      }
      s.hasInvoice = true;
      if (cmp === 0) {
        s.billed += li.amountExpected;
        s.paid += li.amountPaid;
      }
      if (later) s.restOfYear += owed;
      else if (cmp < 0) s.arrears += owed; // earlier years
      else s.balance += owed; // this year, due now
    }
  }
  s.totalDue = s.balance + s.arrears;
  return s;
}

// Map of studentId -> summary
export async function dueByStudent(studentIds) {
  if (!studentIds.length) return new Map();
  const [ctx, invoices] = await Promise.all([
    feeContext(),
    FeeInvoice.find({ student: { $in: studentIds } })
      .select("student academicYear term lineItems.amountExpected lineItems.amountPaid lineItems.separate")
      .lean(),
  ]);
  const grouped = new Map();
  for (const i of invoices) {
    const key = String(i.student);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(i);
  }
  return new Map([...grouped].map(([id, list]) => [id, dueSummary(list, ctx)]));
}
