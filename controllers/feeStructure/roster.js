import FeeInvoice from "../../models/FeeInvoice.js";
import { buildRoster } from "../feeAdminController.js";
import { cmpYear } from "../../utils/feePlanner.js";
import { send, loadPlan } from "./shared.js";

// GET /api/fees/roster — school fees only, plus carried-forward arrears.
//   yearBilled   = billed this year            arrearsBF  = unpaid fees from earlier years
//   arrearsTerms = unpaid fees, earlier terms  restOfYear = fees for terms not started
//   balance      = all school fees still owed  dueNow     = what is due today
//   extrasDue    = separate extra charges (never counted as fee arrears)
export const getRoster = async (req, res) => {
  try {
    const base = await buildRoster({ academicYear: req.query.academicYear, classId: req.query.classId, feesOnly: true });
    const { periods, cur } = await loadPlan();
    const year = base.academicYear;
    const ord = new Map(periods.map((p) => [p.key, p.ordinal]));
    const invoices = await FeeInvoice.find({ student: { $in: base.students.map((s) => s.id) }, balance: { $gt: 0 } })
      .select("student academicYear term lineItems").lean();

    const acc = new Map();
    for (const i of invoices) {
      const a = acc.get(String(i.student)) || { terms: 0, extra: 0 };
      const o = ord.get(`${i.academicYear}|${i.term}`);
      const earlierTerm = !!cur && !!year && cmpYear(i.academicYear, year) === 0 && o !== undefined && o < cur.ordinal;
      for (const li of i.lineItems) {
        const owed = Math.max(0, li.amountExpected - li.amountPaid);
        if (li.separate) a.extra += owed;
        else if (earlierTerm) a.terms += owed;
      }
      acc.set(String(i.student), a);
    }

    res.json({
      ...base,
      students: base.students.map((r) => {
        const a = acc.get(r.id) || { terms: 0, extra: 0 };
        return {
          ...r,
          yearBilled: r.billed,
          billed: r.billed + r.arrearsBF,
          arrearsTerms: a.terms,
          arrears: r.arrearsBF + a.terms,
          balance: r.balance + r.arrearsBF,
          extrasDue: a.extra,
          parentDue: r.parentDueNow,
        };
      }),
    });
  } catch (err) {
    send(res, err, "Failed to load fee roster");
  }
};
