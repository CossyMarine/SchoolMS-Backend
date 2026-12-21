// controllers/sponsorshipController.js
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

const fail = (message) => Object.assign(new Error(message), { status: 400 });

// Saves the change and re-prices the student's invoices in one transaction
async function change(req, studentId, data) {
  const session = await mongoose.startSession();
  try {
    let before;
    await session.withTransaction(async () => {
      before = await Sponsorship.findOne({ student: studentId }).session(session).lean();
      await Sponsorship.deleteOne({ student: studentId }, { session });
      if (data) await Sponsorship.create([{ ...data, student: studentId, setBy: req.user._id }], { session });
      const invoices = await FeeInvoice.find({ student: studentId }).session(session);
      for (const invoice of invoices) await invoice.save({ session });
      const action = data ? "SPONSORSHIP_SET" : "SPONSORSHIP_REMOVED";
      await appendBlock({ action, payload: { studentId, type: data?.type, cover: data?.cover, value: data?.value }, actorName: req.user.fullName, session });
    });
    await logAction({
      actor: req.user,
      action: data ? "SPONSORSHIP_SET" : "SPONSORSHIP_REMOVED",
      targetType: "Student",
      targetId: studentId,
      details: { before, after: data },
      req,
    });
  } finally {
    session.endSession();
  }
}

async function sponsorRow(studentId) {
  const { students } = await buildRoster();
  return students.find((r) => r.id === studentId);
}

// PUT /api/fees/sponsorship/:studentId
// external: { sponsorId, amount }
// internal: { type: "internal", cover, value, includeExtras, includeArrears, reason }
export const assignSponsorship = async (req, res) => {
  try {
    const { studentId } = req.params;
    const b = req.body;
    if (!(await Student.exists({ _id: studentId }))) return res.status(404).json({ message: "Student not found" });
    const row = await sponsorRow(studentId);
    let data;

    if (b.type === "internal") {
      if (row?.sponsorPaid > 0) throw fail("The external sponsor has already paid. Reverse those receipts first");
      if (!["full", "percent", "fixed"].includes(b.cover)) throw fail("Choose full, percentage or fixed amount");
      const value = b.cover === "full" ? undefined : Math.round(Number(b.value));
      if (b.cover !== "full" && !(value > 0)) throw fail("Enter a value greater than 0");
      if (b.cover === "percent" && value > 100) throw fail("Percentage cannot exceed 100");
      if (!b.reason?.trim()) throw fail("Give a reason for the sponsorship");
      const school = await School.getConfig();
      const cur = currentPeriod(listPeriods(school));
      if (!cur) throw fail("Set the current academic year and term first");
      data = {
        type: "internal", cover: b.cover, value,
        includeExtras: Array.isArray(b.includeExtras) ? b.includeExtras : [],
        includeArrears: b.includeArrears === true,
        startsAt: { academicYear: cur.year, term: cur.term },
        reason: b.reason.trim(),
      };
    } else {
      const sponsor = mongoose.isValidObjectId(b.sponsorId) && (await Sponsor.findById(b.sponsorId));
      if (!sponsor) throw fail("Choose a sponsor");
      if (!row || row.billed <= 0) throw fail("Generate invoices for this student first");
      const value = Math.round(Number(b.amount));
      if (!(value > 0)) throw fail("Enter a pledge amount");
      const pledgeAmount = Math.min(value, row.billed);
      if (row.sponsor && row.sponsor.id !== b.sponsorId && row.sponsorPaid > 0) throw fail("The current sponsor has already paid. Reverse those receipts first");
      if (pledgeAmount < row.sponsorPaid) throw fail("Pledge is below what the sponsor has already paid");
      data = { type: "external", sponsor: sponsor._id, pledgeAmount };
    }

    await change(req, studentId, data);
    res.json({ message: "Sponsorship saved" });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message || "Failed to save sponsorship" });
  }
};

// DELETE /api/fees/sponsorship/:studentId
export const removeSponsorship = async (req, res) => {
  try {
    const row = await sponsorRow(req.params.studentId);
    if (row?.sponsorPaid > 0) return res.status(400).json({ message: "Sponsor already paid. Reverse those receipts first" });
    await change(req, req.params.studentId, null);
    res.json({ message: "Sponsorship removed" });
  } catch (err) {
    res.status(500).json({ message: "Failed to remove sponsorship", error: err.message });
  }
};
