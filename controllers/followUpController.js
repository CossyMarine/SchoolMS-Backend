// controllers/followUpController.js — drafts and the follow-up list
import mongoose from "mongoose";
import Student from "../models/Student.js";
import AdmissionDraft from "../models/AdmissionDraft.js";
import { StudentDocument, StudentForeign } from "../models/LearnerExtras.js";

const DAY = 864e5;
const FIELDS = [
  "fullName", "admissionDate", "academicYear", "yearTouched", "dateOfBirth", "gender", "classId",
  "stream", "dormId", "displayRole", "guardians", "records", "manualAdmission", "manualNumber",
];

export const listDrafts = async (req, res) => {
  try {
    const drafts = await AdmissionDraft.find({ owner: req.user._id }).sort({ updatedAt: -1 }).limit(20).lean();
    res.json({ drafts });
  } catch {
    res.status(500).json({ message: "Failed to load drafts" });
  }
};

// POST /api/students/drafts  { draftId?, data }
export const saveDraft = async (req, res) => {
  try {
    const { draftId, data } = req.body;
    if (!data || typeof data !== "object") return res.status(400).json({ message: "Nothing to save" });

    const clean = Object.fromEntries(FIELDS.filter((k) => data[k] !== undefined).map((k) => [k, data[k]]));
    const update = {
      label: String(clean.fullName || "Unnamed learner").slice(0, 80),
      data: clean,
      expiresAt: new Date(Date.now() + 30 * DAY),
    };
    const draft =
      (mongoose.isValidObjectId(draftId) &&
        (await AdmissionDraft.findOneAndUpdate({ _id: draftId, owner: req.user._id }, update, { new: true }))) ||
      (await AdmissionDraft.create({ owner: req.user._id, ...update }));

    res.json({ draft });
  } catch {
    res.status(500).json({ message: "Failed to save draft" });
  }
};

export const deleteDraft = async (req, res) => {
  try {
    const { draftId } = req.params;
    if (mongoose.isValidObjectId(draftId)) {
      await AdmissionDraft.deleteOne({ _id: draftId, owner: req.user._id });
    }
    res.json({ message: "Deleted" });
  } catch {
    res.status(500).json({ message: "Failed to delete draft" });
  }
};

// GET /api/students/follow-up
export const getFollowUp = async (req, res) => {
  try {
    const students = await Student.find({ status: "active" })
      .select("+officialIdentifiers +previousSchool admissionNumber firstName lastName dateOfBirth guardians class")
      .populate("class", "name")
      .lean();
    const ids = students.map((s) => s._id);

    const [documents, permits] = await Promise.all([
      StudentDocument.find({ student: { $in: ids } }).select("student kind status").lean(),
      StudentForeign.find({
        student: { $in: ids },
        isForeign: true,
        permitExpiry: { $lte: new Date(Date.now() + 60 * DAY) },
      }).select("student permitExpiry").lean(),
    ]);

    const docsBy = new Map();
    documents.forEach((d) => {
      const key = String(d.student);
      docsBy.set(key, [...(docsBy.get(key) || []), d]);
    });
    const permitBy = new Map(permits.map((p) => [String(p.student), p.permitExpiry]));

    const items = [];
    for (const s of students) {
      const docs = docsBy.get(String(s._id)) || [];
      const has = (kind) => docs.some((d) => d.kind === kind && d.status !== "rejected");
      const expiry = permitBy.get(String(s._id));
      const issues = [];

      if (expiry) {
        issues.push(`${expiry < new Date() ? "Permit expired" : "Permit expires"} ${expiry.toISOString().slice(0, 10)}`);
      }
      if (!s.officialIdentifiers?.upi) issues.push("No UPI");
      if (!s.officialIdentifiers?.birthCertEntryNo) issues.push("No birth certificate number");
      if (!s.dateOfBirth) issues.push("No date of birth");
      if (!s.guardians?.some((g) => g.phone)) issues.push("No guardian phone");
      if (!has("birth_certificate") && !has("passport")) issues.push("No birth certificate or passport uploaded");
      if (s.previousSchool?.category === "transfer" && !has("transfer_letter")) issues.push("No transfer letter");
      if (docs.some((d) => d.status === "rejected")) issues.push("Rejected document");
      if (docs.some((d) => ["received", "pending"].includes(d.status))) issues.push("Documents to verify");

      if (issues.length) {
        items.push({
          id: s._id,
          admissionNumber: s.admissionNumber,
          name: `${s.firstName} ${s.lastName}`,
          className: s.class?.name || "",
          issues,
          urgent: !!expiry,
        });
      }
    }
    items.sort((a, b) => b.urgent - a.urgent || a.name.localeCompare(b.name));

    res.json({ total: items.length, urgent: items.filter((i) => i.urgent).length, items: items.slice(0, 200) });
  } catch {
    res.status(500).json({ message: "Failed to load the follow-up list" });
  }
};
