// controllers/feeAdminController.js — roster, ledger, sponsors, bulk import, reminders
import mongoose from "mongoose";
import Student from "../models/Student.js";
import FeeInvoice from "../models/FeeInvoice.js";
import Payment from "../models/Payment.js";
import School from "../models/School.js";
import Sponsor from "../models/Sponsor.js";
import Sponsorship from "../models/Sponsorship.js";
import { allocateToOpenInvoices } from "../utils/allocatePayment.js";
import { applyCredit } from "../utils/feeCredit.js";
import { listPeriods, currentPeriod } from "../utils/feePlanner.js";
import { generateReceiptNumber } from "../utils/receiptNumber.js";
import { sendSms } from "../utils/bulkSend.js";
import { logAction } from "../models/AuditLog.js";

const PARENT_METHODS = ["mpesa", "cash", "bank", "cheque", "other"];
const MAX = 10_000_000;
const sum = (a, f) => a.reduce((t, x) => t + f(x), 0);
const owedOn = (li) => Math.max(0, li.amountExpected - li.amountPaid);

/* =====================================================================
   ROSTER — one row per active student with everything the Fees page needs.
   Fees are scoped to the current academic year (or `academicYear` if given).
   feesOnly: leaves separate extra charges out and adds
     arrearsBF, restOfYear, dueNow, parentOwed (all), parentDueNow (due today)
   Sponsor maths:
     sponsorPaid        = sponsor payments allocated to this year's invoices
     pledge             = min(pledge, billed), never below sponsorPaid
     sponsorOutstanding = pledge - sponsorPaid
     parentDue          = billed - pledge - (paid - sponsorPaid)
===================================================================== */
export async function buildRoster({ academicYear, classId, feesOnly = false } = {}) {
  const school = await School.getConfig();
  const year = academicYear || school.academicYears.find((y) => y.isCurrent)?.year || null;
  const yearFilter = year ? { academicYear: year } : {};

  const studentFilter = { status: "active" };
  if (classId) studentFilter.class = classId;

  const [students, invoices, sponsorships, lastPays, sponsorPays, others] = await Promise.all([
    Student.find(studentFilter)
      .select("admissionNumber firstName lastName class stream")
      .populate("class", "name level")
      .sort({ admissionNumber: 1 })
      .lean(),
    FeeInvoice.find(yearFilter).select("student academicYear term lineItems").lean(),
    Sponsorship.find({ type: "external", open: true }).populate("sponsor", "name").lean(),
    Payment.aggregate([
      { $match: { status: "completed" } },
      { $group: { _id: "$student", last: { $max: { $ifNull: ["$paymentDate", "$createdAt"] } } } },
    ]),
    Payment.find({ status: "completed", method: "sponsor" }).select("student allocations").lean(),
    feesOnly && year
      ? FeeInvoice.find({ academicYear: { $ne: year }, balance: { $gt: 0 } }).select("student academicYear lineItems").lean()
      : [],
  ]);

  const periods = listPeriods(school);
  const now = currentPeriod(periods);
  const ord = new Map(periods.map((p) => [p.key, p.ordinal]));

  const invoiceIds = new Set(invoices.map((i) => String(i._id)));
  const invBy = new Map();
  invoices.forEach((i) => {
    const k = String(i.student);
    const acc = invBy.get(k) || { billed: 0, paid: 0, upcoming: 0 };
    const later = !!now && ord.get(`${i.academicYear}|${i.term}`) > now.ordinal;
    for (const li of i.lineItems) {
      if (feesOnly && li.separate) continue;
      acc.billed += li.amountExpected;
      acc.paid += li.amountPaid;
      if (later) acc.upcoming += owedOn(li);
    }
    invBy.set(k, acc);
  });

  const earlierBy = new Map();
  others
    .filter((i) => i.academicYear.localeCompare(year, undefined, { numeric: true }) < 0)
    .forEach((i) => {
      const k = String(i.student);
      const owed = sum(i.lineItems.filter((li) => !li.separate), owedOn);
      earlierBy.set(k, (earlierBy.get(k) || 0) + owed);
    });

  const spPaidBy = new Map();
  sponsorPays.forEach((p) => {
    const amt = sum(
      p.allocations.filter((a) => invoiceIds.has(String(a.invoice))),
      (a) => a.amount
    );
    if (amt) spPaidBy.set(String(p.student), (spPaidBy.get(String(p.student)) || 0) + amt);
  });

  const spBy = new Map(sponsorships.filter((s) => s.sponsor).map((s) => [String(s.student), s]));
  const lastBy = new Map(lastPays.map((l) => [String(l._id), l.last]));

  const rows = students.map((s) => {
    const id = String(s._id);
    const inv = invBy.get(id) || { billed: 0, paid: 0, upcoming: 0 };
    const sp = spBy.get(id);
    const sponsorPaid = Math.min(spPaidBy.get(id) || 0, inv.paid);
    const pledge = Math.max(sp ? Math.min(sp.pledgeAmount, inv.billed) : 0, sponsorPaid);
    const parentPaid = inv.paid - sponsorPaid;
    const balance = Math.max(0, inv.billed - inv.paid);
    const parentDue = Math.max(0, inv.billed - pledge - parentPaid);
    const arrearsBF = earlierBy.get(id) || 0;

    return {
      id,
      admissionNumber: s.admissionNumber,
      name: `${s.firstName} ${s.lastName}`,
      classId: s.class ? String(s.class._id) : null,
      className: s.class?.name || "—",
      level: s.class?.level || "",
      stream: s.stream || "",
      billed: inv.billed,
      paid: inv.paid,
      balance,
      lastPaidAt: lastBy.get(id) || null,
      sponsor: sp ? { id: String(sp.sponsor._id), name: sp.sponsor.name } : null,
      pledge,
      sponsorPaid,
      sponsorOutstanding: Math.max(0, pledge - sponsorPaid),
      parentDue,
      ...(feesOnly && {
        arrearsBF,
        restOfYear: inv.upcoming,
        dueNow: Math.max(0, balance + arrearsBF - inv.upcoming),
        parentOwed: parentDue + arrearsBF,
        parentDueNow: Math.max(0, parentDue + arrearsBF - inv.upcoming),
      }),
    };
  });

  return { academicYear: year, students: rows };
}

// GET /api/fees/roster?academicYear=&classId=
export const getRoster = async (req, res) => {
  try {
    res.json(await buildRoster({ academicYear: req.query.academicYear, classId: req.query.classId }));
  } catch (err) {
    res.status(500).json({ message: "Failed to load fee roster", error: err.message });
  }
};

/* =====================================================================
   LEDGER — every payment, newest first
   GET /api/fees/payments?from=&to=&method=&q=&studentId=&limit=&slim=1
   slim=1 skips populate and returns minimal rows (for bulk print / export).
===================================================================== */
export const listPayments = async (req, res) => {
  try {
    const { from, to, method, q, studentId, slim } = req.query;
    const limit = Math.min(Number(req.query.limit) || 1000, 10000);

    const match = {};
    if (method) match.method = method;
    if (studentId) {
      if (!mongoose.isValidObjectId(studentId)) return res.status(400).json({ message: "Invalid student" });
      match.student = new mongoose.Types.ObjectId(studentId);
    }
    if (from || to) {
      match.effDate = {};
      if (from) match.effDate.$gte = new Date(`${from}T00:00:00.000Z`);
      if (to) match.effDate.$lte = new Date(`${to}T23:59:59.999Z`);
    }

    const docs = await Payment.aggregate([
      { $addFields: { effDate: { $ifNull: ["$paymentDate", "$createdAt"] } } },
      { $match: match },
      { $sort: { effDate: -1, createdAt: -1 } },
      { $limit: limit },
    ]);

    if (slim) {
      return res.json({
        payments: docs.map((d) => ({
          id: d._id,
          receiptNumber: d.receiptNumber,
          date: d.effDate,
          method: d.method,
          reference: d.reference || "",
          amount: d.amount,
          status: d.status,
          student: String(d.student),
          sponsorId: d.sponsor ? String(d.sponsor) : null,
        })),
      });
    }

    await Payment.populate(docs, [
      { path: "student", select: "admissionNumber firstName lastName class stream", populate: { path: "class", select: "name" } },
      { path: "sponsor", select: "name" },
      { path: "recordedBy", select: "fullName" },
    ]);

    let list = docs.map((d) => ({
      id: d._id,
      receiptNumber: d.receiptNumber,
      date: d.effDate,
      method: d.method,
      reference: d.reference || "",
      amount: d.amount,
      status: d.status,
      reversalReason: d.reversal?.reason || "",
      sponsor: d.sponsor?.name || null,
      recordedBy: d.recordedBy?.fullName || "",
      student: {
        id: d.student?._id ? String(d.student._id) : "",
        admissionNumber: d.student?.admissionNumber || "—",
        name: d.student ? `${d.student.firstName} ${d.student.lastName}` : "Deleted student",
        className: d.student?.class ? `${d.student.class.name}${d.student.stream ? ` ${d.student.stream}` : ""}` : "",
      },
    }));

    if (q?.trim()) {
      const t = q.trim().toLowerCase();
      list = list.filter((p) =>
        [p.receiptNumber, p.reference, p.student.admissionNumber, p.student.name].some((x) => String(x || "").toLowerCase().includes(t))
      );
    }

    res.json({ payments: list });
  } catch (err) {
    res.status(500).json({ message: "Failed to load transactions", error: err.message });
  }
};

/* =====================================================================
   SPONSORS
===================================================================== */

// GET /api/fees/sponsors — each sponsor with their students and totals
export const listSponsors = async (req, res) => {
  try {
    const [sponsors, { students }] = await Promise.all([Sponsor.find().sort({ name: 1 }).lean(), buildRoster({ feesOnly: true })]);

    const out = sponsors.map((s) => {
      const mine = students
        .filter((r) => r.sponsor && r.sponsor.id === String(s._id))
        .map((r) => ({
          id: r.id,
          admissionNumber: r.admissionNumber,
          name: r.name,
          className: r.className,
          pledge: r.pledge,
          received: r.sponsorPaid,
          outstanding: r.sponsorOutstanding,
        }));
      return {
        id: String(s._id),
        name: s.name,
        contact: s.contact || "",
        phone: s.phone || "",
        email: s.email || "",
        students: mine,
        pledged: sum(mine, (x) => x.pledge),
        received: sum(mine, (x) => x.received),
        outstanding: sum(mine, (x) => x.outstanding),
      };
    });

    res.json({ sponsors: out });
  } catch (err) {
    res.status(500).json({ message: "Failed to load sponsors", error: err.message });
  }
};

// POST /api/fees/sponsors  { name, contact, phone, email }
export const createSponsor = async (req, res) => {
  try {
    const { name, contact, phone, email } = req.body;
    if (!name?.trim()) return res.status(400).json({ message: "Sponsor name is required" });
    const sponsor = await Sponsor.create({ name: name.trim(), contact, phone, email });
    await logAction({ actor: req.user, action: "SPONSOR_CREATED", targetType: "Sponsor", targetId: sponsor._id, details: { name: sponsor.name }, req });
    res.status(201).json({ sponsor });
  } catch (err) {
    res.status(500).json({ message: "Failed to add sponsor", error: err.message });
  }
};

// POST /api/fees/sponsors/:id/payments  { amount, reference?, paymentDate?, rows? }
// One receipt per student. Without rows, allocated in admission-number order.
export const recordSponsorPayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const sponsorId = req.params.id;
    const { amount, reference, paymentDate } = req.body;
    const total = Math.round(Number(amount));
    if (!(total > 0) || total > MAX) return res.status(400).json({ message: "Enter an amount" });
    const when = paymentDate ? new Date(paymentDate) : new Date();
    if (Number.isNaN(when.getTime())) return res.status(400).json({ message: "Invalid payment date" });

    const sponsor = await Sponsor.findById(sponsorId);
    if (!sponsor) return res.status(404).json({ message: "Sponsor not found" });

    const { students } = await buildRoster({ feesOnly: true });
    let list = students
      .filter((r) => r.sponsor?.id === sponsorId && r.sponsorOutstanding > 0)
      .sort((a, b) => a.admissionNumber.localeCompare(b.admissionNumber));
    const outstanding = sum(list, (r) => r.sponsorOutstanding);
    if (!outstanding) return res.status(400).json({ message: `${sponsor.name} has nothing outstanding` });
    if (total > outstanding) {
      return res.status(400).json({ message: `Amount exceeds outstanding KES ${outstanding.toLocaleString()}` });
    }

    // optional explicit split: [{ studentId, amount }]
    if (Array.isArray(req.body.rows)) {
      const wanted = new Map(req.body.rows.map((x) => [String(x.studentId), Math.round(Number(x.amount))]));
      list = list.filter((r) => wanted.has(r.id));
      const valid = list.length === wanted.size &&
        list.every((r) => wanted.get(r.id) > 0 && wanted.get(r.id) <= r.sponsorOutstanding) &&
        sum(list, (r) => wanted.get(r.id)) === total;
      if (!valid) return res.status(400).json({ message: "Check the amount for each student" });
      list = list.map((r) => ({ ...r, sponsorOutstanding: wanted.get(r.id) }));
    }

    const made = [];
    await session.withTransaction(async () => {
      made.length = 0;
      let left = total;
      for (const r of list) {
        if (left <= 0) break;
        const x = Math.min(left, r.sponsorOutstanding);
        const { allocations, remaining } = await allocateToOpenInvoices({ studentId: r.id, amount: x, session });
        if (remaining > 0) throw new Error(`${r.name} has no open balance left to apply this payment to`);

        const receiptNumber = await generateReceiptNumber();
        const [payment] = await Payment.create(
          [
            {
              receiptNumber,
              student: r.id,
              amount: x,
              method: "sponsor",
              sponsor: sponsorId,
              reference: reference?.trim() || undefined,
              paymentDate: when,
              allocations,
              recordedBy: req.user._id,
            },
          ],
          { session }
        );
        made.push({ receiptNumber: payment.receiptNumber, studentId: r.id, admissionNumber: r.admissionNumber, name: r.name, amount: x });
        left -= x;
      }
    });

    await logAction({
      actor: req.user,
      action: "SPONSOR_PAYMENT_RECORDED",
      targetType: "Sponsor",
      targetId: sponsorId,
      details: { amount: total, students: made.length },
      req,
    });
    res.status(201).json({ total, payments: made });
  } catch (err) {
    res.status(400).json({ message: err.message || "Sponsor payment failed" });
  } finally {
    session.endSession();
  }
};

/* =====================================================================
   BULK IMPORT — POST /api/fees/payments/import
   body: { preview?, rows: [{ admissionNumber, amount, date, method, reference, sponsor }] }
   preview: checks every row and saves nothing.
   Each row is validated and saved on its own, so one bad row never blocks the rest.
===================================================================== */
export const importPayments = async (req, res) => {
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    const preview = req.body.preview === true;
    if (!rows.length) return res.status(400).json({ message: "The file has no rows" });
    if (rows.length > 2000) return res.status(400).json({ message: "Import at most 2,000 rows at a time" });

    const [{ students }, sponsors] = await Promise.all([buildRoster({ feesOnly: true }), Sponsor.find().lean()]);
    const byAdm = new Map(students.map((r) => [r.admissionNumber.toLowerCase(), r]));
    const parentApplied = new Map();
    const sponsorApplied = new Map();
    const seenRefs = new Set();

    let imported = 0;
    let total = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const line = `Row ${i + 2}`;
      const r = rows[i];
      const row = byAdm.get(String(r.admissionNumber || "").trim().toLowerCase());
      const amount = Math.round(Number(r.amount));
      const rawMethod = String(r.method || "").trim().toLowerCase();
      const isSponsor = rawMethod === "sponsor";
      const method = isSponsor ? "sponsor" : PARENT_METHODS.includes(rawMethod.replace("-", "")) ? rawMethod.replace("-", "") : "cash";
      const ref = String(r.reference || "").trim();
      const when = r.date && !Number.isNaN(new Date(r.date).getTime()) ? new Date(r.date) : new Date();

      let sponsorDoc = null;
      if (isSponsor) {
        const key = String(r.sponsor || "").trim().toLowerCase();
        sponsorDoc = sponsors.find((s) => s.name.toLowerCase() === key || String(s._id) === key);
      }

      let err = "";
      if (!row) err = "Unknown admission number";
      else if (!(amount > 0) || amount > MAX) err = "Invalid amount";
      else if (row.billed + row.arrearsBF <= 0) err = "Student has no invoice";
      else if (isSponsor && !sponsorDoc) err = "Unknown sponsor";
      else if (isSponsor && row.sponsor?.id !== String(sponsorDoc._id)) err = `Student is not sponsored by ${sponsorDoc.name}`;
      else if (isSponsor && amount > row.sponsorOutstanding - (sponsorApplied.get(row.id) || 0)) err = "Exceeds sponsor balance";
      else if (!isSponsor && amount > row.parentOwed - (parentApplied.get(row.id) || 0)) err = "Exceeds parent balance";
      else if (ref && !isSponsor) {
        const key = `${row.id}|${ref}`;
        if (seenRefs.has(key) || (await Payment.exists({ student: row.id, reference: ref, status: "completed" }))) err = "Duplicate reference";
        else seenRefs.add(key);
      }
      if (err) {
        errors.push(`${line}: ${err}`);
        continue;
      }

      const applied = isSponsor ? sponsorApplied : parentApplied;
      if (preview) {
        applied.set(row.id, (applied.get(row.id) || 0) + amount);
        imported++;
        total += amount;
        continue;
      }

      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          await applyCredit({ studentId: row.id, actor: req.user, session });
          const { allocations } = await allocateToOpenInvoices({ studentId: row.id, amount, session });
          const receiptNumber = await generateReceiptNumber();
          await Payment.create(
            [
              {
                receiptNumber,
                student: row.id,
                amount,
                method,
                sponsor: sponsorDoc?._id,
                reference: ref || undefined,
                paymentDate: when,
                allocations,
                recordedBy: req.user._id,
              },
            ],
            { session }
          );
        });
        applied.set(row.id, (applied.get(row.id) || 0) + amount);
        imported++;
        total += amount;
      } catch (e) {
        errors.push(`${line}: ${e.message}`);
      } finally {
        session.endSession();
      }
    }

    if (!preview) {
      await logAction({ actor: req.user, action: "FEE_PAYMENTS_IMPORTED", targetType: "Payment", details: { imported, skipped: errors.length, total }, req });
    }
    res.json({ preview, imported, total, errors });
  } catch (err) {
    res.status(500).json({ message: "Import failed", error: err.message });
  }
};

/* =====================================================================
   REMINDERS — POST /api/fees/reminders  { template, studentIds? }
   Placeholders: {name} {id} {class} {balance} {paid} {school}
   {balance} is what the PARENT owes today (after sponsor cover), including
   earlier years. Upcoming terms and separate extras are left out. SMS only.
===================================================================== */
export const sendFeeReminders = async (req, res) => {
  try {
    const { template, studentIds } = req.body;
    if (!template?.trim()) return res.status(400).json({ message: "A message template is required" });
    if (template.length > 480) return res.status(400).json({ message: "Message is too long (480 characters max)" });

    const [{ students }, school] = await Promise.all([buildRoster({ feesOnly: true }), School.getConfig()]);
    const wanted = Array.isArray(studentIds) && studentIds.length ? new Set(studentIds.map(String)) : null;
    const due = students.filter((r) => r.parentDueNow > 0 && (!wanted || wanted.has(r.id)));
    if (!due.length) return res.status(400).json({ message: "No parents with an outstanding balance" });

    const docs = await Student.find({ _id: { $in: due.map((r) => r.id) } }).select("guardians").lean();
    const phoneBy = new Map(
      docs.map((d) => {
        const g = d.guardians.find((x) => x.isPrimaryContact && x.phone) || d.guardians.find((x) => x.phone);
        return [String(d._id), g?.phone || null];
      })
    );

    const fill = (r) =>
      template
        .replace(/\{name\}/g, r.name)
        .replace(/\{id\}/g, r.admissionNumber)
        .replace(/\{class\}/g, r.className)
        .replace(/\{balance\}/g, `KES ${r.parentDueNow.toLocaleString()}`)
        .replace(/\{paid\}/g, `KES ${r.paid.toLocaleString()}`)
        .replace(/\{school\}/g, school.name);

    const tally = { attempted: 0, sent: 0, failed: 0, noPhone: 0 };
    const jobs = [];
    for (const r of due) {
      const phone = phoneBy.get(r.id);
      if (!phone) {
        tally.noPhone++;
        continue;
      }
      tally.attempted++;
      jobs.push(
        sendSms({ to: phone, message: fill(r) })
          .then(() => tally.sent++)
          .catch(() => tally.failed++)
      );
    }
    await Promise.allSettled(jobs);

    await logAction({ actor: req.user, action: "FEE_REMINDERS_SENT", targetType: "Student", details: tally, req });
    res.json(tally);
  } catch (err) {
    res.status(500).json({ message: "Failed to send reminders", error: err.message });
  }
};
