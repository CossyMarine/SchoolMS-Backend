import mongoose from "mongoose";
import School from "../models/School.js";
import Student from "../models/Student.js";
import Sponsor from "../models/Sponsor.js";
import Sponsorship from "../models/Sponsorship.js";
import FeeInvoice from "../models/FeeInvoice.js";
import { appendBlock } from "../models/LedgerBlock.js";
import { logAction } from "../models/AuditLog.js";
import { buildRoster } from "./feeAdminController.js";
import { listPeriods, currentPeriod } from "../utils/feePlanner.js";
import { cmpPeriod, isVoid } from "../utils/sponsorCover.js";

const fail = (message) => Object.assign(new Error(message), { status: 400 });
const asPeriod = (p) => ({ academicYear: p.year, term: p.term });
const has = (p) => !!p?.academicYear;

async function calendar() {
  const periods = listPeriods(await School.getConfig());
  const cur = currentPeriod(periods);
  if (!cur) throw fail("Set the current academic year and term first");
  return { periods, cur };
}

function findPeriod(periods, cur, wanted) {
  if (!wanted?.academicYear) return cur;
  const p = periods.find((x) => x.year === wanted.academicYear && x.term === wanted.term);
  if (!p) throw fail("That term does not exist");
  if (p.ordinal < cur.ordinal) throw fail("Past terms cannot be changed");
  return p;
}

function endOf(duration = {}, start, periods) {
  const { mode = "open", count, academicYear, term } = duration;
  if (mode === "open") return undefined;
  let last;
  if (mode === "term") last = start;
  else if (mode === "terms") {
    if (!(Number.isInteger(Number(count)) && count > 0)) throw fail("Enter the number of terms");
    last = periods[start.ordinal + Number(count) - 1];
  } else if (mode === "until") {
    last = periods.find((p) => p.year === academicYear && p.term === term);
  }
  if (!last || last.ordinal < start.ordinal) throw fail("Choose a valid end term (add the academic year first if it is missing)");
  return asPeriod(last);
}

class Preview extends Error {}

// Closes everything from `from`, adds `data` if given, and re-prices invoices
async function change(req, studentId, { from, kind, reason, data, preview }) {
  const session = await mongoose.startSession();
  let terms = [];
  try {
    await session.withTransaction(async () => {
      const records = await Sponsorship.find({ student: studentId }).session(session);
      let touched = 0;
      for (const r of records) {
        const later = !has(r.stoppedAt) || cmpPeriod(r.stoppedAt, from) > 0;
        const ended = has(r.endsAt) && cmpPeriod(r.endsAt, from) < 0;
        if (!r.open && (!later || ended)) continue; // leave finished history untouched
        if (later) r.stoppedAt = from;
        Object.assign(r, { open: false, closedAt: new Date(), closedBy: req.user._id, closeKind: kind, closeReason: reason });
        await r.save({ session });
        touched++;
      }
      if (!data && !touched) throw fail("There is no sponsorship to stop");
      if (data) await Sponsorship.create([{ ...data, student: studentId, setBy: req.user._id }], { session });

      const invoices = (await FeeInvoice.find({ student: studentId }).session(session)).sort(cmpPeriod);
      for (const invoice of invoices) await invoice.save({ session });
      terms = invoices.map((i) => ({
        academicYear: i.academicYear,
        term: i.term,
        covered: i.lineItems.reduce((t, li) => t + (li.sponsored || 0), 0),
        parentPays: i.balance,
      }));
      if (preview) throw new Preview(); // rolls everything back

      await appendBlock({
        action: data ? "SPONSORSHIP_SET" : "SPONSORSHIP_REMOVED",
        payload: { studentId, type: data?.type, cover: data?.cover, value: data?.value, from, kind },
        actorName: req.user.fullName,
        session,
      });
    });
  } catch (err) {
    if (!(err instanceof Preview)) throw err;
  } finally {
    session.endSession();
  }
  if (!preview) {
    await logAction({
      actor: req.user,
      action: data ? "SPONSORSHIP_SET" : "SPONSORSHIP_REMOVED",
      targetType: "Student",
      targetId: studentId,
      details: { from, kind, reason, after: data },
      req,
    });
  }
  return terms;
}

async function activeStudent(id) {
  if (!(await Student.exists({ _id: id, status: "active" }))) throw fail("Only active students can be sponsored");
}

const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message || "Sponsorship request failed" });
  }
};

// PUT /api/fees/sponsorship/:studentId
export const assignSponsorship = handle(async (req) => {
  const { studentId } = req.params;
  const b = req.body;
  await activeStudent(studentId);
  const { periods, cur } = await calendar();
  const { students } = await buildRoster();
  const row = students.find((r) => r.id === studentId);
  const reason = b.reason?.trim();
  let data;
  let start = cur;

  if (b.type === "internal") {
    if (!["full", "percent", "fixed"].includes(b.cover)) throw fail("Choose full, percentage or fixed amount");
    const value = b.cover === "full" ? undefined : Math.round(Number(b.value));
    if (b.cover !== "full" && !(value > 0)) throw fail("Enter a value greater than 0");
    if (b.cover === "percent" && value > 100) throw fail("Percentage cannot exceed 100");
    const totalCap = b.totalCap ? Math.round(Number(b.totalCap)) : undefined;
    if (totalCap !== undefined && !(totalCap > 0)) throw fail("The overall cap must be above 0");
    if (!reason) throw fail("Give a reason for the sponsorship");
    start = findPeriod(periods, cur, b.from);
    data = {
      type: "internal", cover: b.cover, value, totalCap, reason,
      includeExtras: Array.isArray(b.includeExtras) ? b.includeExtras : [],
      includeArrears: b.includeArrears === true,
      startsAt: asPeriod(start),
      endsAt: endOf(b.duration, start, periods),
    };
  } else {
    const sponsor = mongoose.isValidObjectId(b.sponsorId) && (await Sponsor.findById(b.sponsorId));
    if (!sponsor) throw fail("Choose a sponsor");
    if (!row || row.billed <= 0) throw fail("Generate invoices for this student first");
    const value = Math.round(Number(b.amount));
    if (!(value > 0)) throw fail("Enter a pledge amount");
    const pledgeAmount = Math.min(value, row.billed);
    const last = await Sponsorship.findOne({ student: studentId, type: "external" }).sort({ createdAt: -1 });
    if (row.sponsorPaid > 0 && String(last?.sponsor) !== String(sponsor._id)) {
      throw fail("Another sponsor has already paid. Reverse those receipts first");
    }
    if (pledgeAmount < row.sponsorPaid) throw fail("Pledge is below what the sponsor has already paid");
    data = { type: "external", sponsor: sponsor._id, pledgeAmount, reason, startsAt: asPeriod(cur) };
  }

  const terms = await change(req, studentId, {
    from: asPeriod(start), kind: "replaced", reason, data, preview: b.preview === true,
  });
  return { message: "Sponsorship saved", terms };
});

// DELETE /api/fees/sponsorship/:studentId  { kind: "paused"|"stopped", from, reason }
export const removeSponsorship = handle(async (req) => {
  const { kind = "stopped", reason } = req.body;
  if (!["paused", "stopped"].includes(kind)) throw fail("Choose pause or stop");
  if (!reason?.trim()) throw fail("Give a reason");
  const { periods, cur } = await calendar();
  const from = asPeriod(findPeriod(periods, cur, req.body.from));
  await change(req, req.params.studentId, { from, kind, reason: reason.trim() });
  return { message: kind === "paused" ? "Sponsorship paused" : "Sponsorship stopped" };
});

// POST /api/fees/sponsorship/:studentId/resume  { from, reason }
export const resumeSponsorship = handle(async (req) => {
  const { studentId } = req.params;
  await activeStudent(studentId);
  if (!req.body.reason?.trim()) throw fail("Give a reason");
  const { periods, cur } = await calendar();
  const old = await Sponsorship.findOne({ student: studentId }).sort({ createdAt: -1 }).lean();
  if (!old || old.closeKind !== "paused") throw fail("There is no paused sponsorship");
  const from = asPeriod(findPeriod(periods, cur, req.body.from));
  if (has(old.endsAt) && cmpPeriod(old.endsAt, from) < 0) throw fail("That sponsorship has expired. Create a new one");
  const { _id, createdAt, updatedAt, stoppedAt, closedAt, closedBy, closeKind, closeReason, open, ...copy } = old;
  await change(req, studentId, {
    from, kind: "replaced", reason: req.body.reason.trim(),
    data: { ...copy, startsAt: from, includeArrears: false, reason: req.body.reason.trim() },
  });
  return { message: "Sponsorship resumed" };
});

// GET /api/fees/sponsorship/:studentId
export const sponsorshipHistory = handle(async (req) => {
  const { studentId } = req.params;
  const { periods, cur } = await calendar();
  const now = asPeriod(cur);
  const [records, invoices] = await Promise.all([
    Sponsorship.find({ student: studentId }).sort({ createdAt: -1 })
      .populate("sponsor", "name").populate("setBy closedBy", "fullName").lean(),
    FeeInvoice.find({ student: studentId }).lean(),
  ]);
  invoices.sort(cmpPeriod);

  const statusOf = (r) => {
    if (isVoid(r)) return "cancelled";
    if (has(r.endsAt) && cmpPeriod(r.endsAt, now) < 0) return r.closeKind === "exit" ? "ended" : "expired";
    if (has(r.stoppedAt) && cmpPeriod(r.stoppedAt, now) <= 0) return r.closeKind;
    if (has(r.startsAt) && cmpPeriod(r.startsAt, now) > 0) return "scheduled";
    if (has(r.stoppedAt) || r.closeKind === "exit") return "ending";
    return "active";
  };

  return {
    current: now,
    periods: periods.filter((p) => p.ordinal >= cur.ordinal).map(asPeriod),
    records: records.map((r) => {
      const terms = invoices
        .map((i) => ({
          academicYear: i.academicYear,
          term: i.term,
          amount: i.lineItems.filter((li) => String(li.sponsorshipId) === String(r._id))
            .reduce((t, li) => t + li.sponsored, 0),
        }))
        .filter((t) => t.amount);
      return {
        id: r._id, type: r.type, status: statusOf(r), sponsor: r.sponsor?.name,
        cover: r.cover, value: r.value, totalCap: r.totalCap, pledgeAmount: r.pledgeAmount,
        startsAt: r.startsAt, endsAt: r.endsAt, stoppedAt: r.stoppedAt,
        reason: r.reason, setBy: r.setBy?.fullName, setAt: r.createdAt,
        closedBy: r.closedBy?.fullName, closeReason: r.closeReason, closeKind: r.closeKind,
        terms, covered: terms.reduce((t, x) => t + x.amount, 0),
      };
    }),
  };
});
