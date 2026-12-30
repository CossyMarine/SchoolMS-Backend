import FeeInvoice from "../../models/FeeInvoice.js";
import { buildRoster } from "../feeAdminController.js";
import { cmpYear } from "../../utils/feePlanner.js";
import { send, loadPlan } from "./shared.js";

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
