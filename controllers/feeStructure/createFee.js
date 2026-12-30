import FeeStructure from "../../models/FeeStructure.js";
import { appendBlock } from "../../models/LedgerBlock.js";
import { nextPeriod } from "../../utils/feePlanner.js";
import { fail, inTx } from "./shared.js";
import { cleanFeeInput, addHistory } from "./validation.js";
import { billTerms } from "./billingEngine.js";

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

export async function createFee(body, { req, periods, cur }) {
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
