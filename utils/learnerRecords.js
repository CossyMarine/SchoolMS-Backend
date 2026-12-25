// utils/learnerRecords.js — validation for official identifiers and previous school
import Student from "../models/Student.js";

const bad = (message, status = 400) => ({ status, message });
const text = (v, max = 120) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max) || undefined;

const UNIQUE = {
  upi: "UPI / learner identifier",
  birthCertEntryNo: "Birth certificate entry number",
  assessmentNo: "Assessment number",
  kpseaNo: "KPSEA number",
  kjseaNo: "KJSEA number",
};

function code(value, label) {
  const v = String(value ?? "").replace(/\s+/g, "").toUpperCase();
  if (!v) return undefined;
  if (!/^[A-Z0-9/-]{3,30}$/.test(v)) throw bad(`${label}: use 3–30 letters, numbers, / or -`);
  return v;
}

function optionalDate(value, label) {
  if (!value) return undefined;
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date > new Date()) throw bad(`${label} is not a valid past date`);
  return date;
}

export async function cleanRecords(input = {}, studentId) {
  const ids = input.officialIdentifiers || {};
  const prev = input.previousSchool || {};

  const officialIdentifiers = {
    legacyNemisNo: code(ids.legacyNemisNo, "Legacy NEMIS number"),
    birthCertSerialNo: code(ids.birthCertSerialNo, "Birth certificate serial number"),
    registrationStatus: ids.registrationStatus || "pending",
    verificationStatus: ids.verificationStatus || "unverified",
  };
  for (const [key, label] of Object.entries(UNIQUE)) officialIdentifiers[key] = code(ids[key], label);

  if (!["pending", "registered", "unavailable"].includes(officialIdentifiers.registrationStatus)) {
    throw bad("Invalid registration status");
  }
  if (!["unverified", "verified"].includes(officialIdentifiers.verificationStatus)) {
    throw bad("Invalid verification status");
  }
  if (officialIdentifiers.upi) officialIdentifiers.registrationStatus = "registered";
  else if (
    officialIdentifiers.registrationStatus === "registered" ||
    officialIdentifiers.verificationStatus === "verified"
  ) {
    throw bad("Enter the UPI before marking it registered or verified");
  }

  const category = prev.category === "transfer" ? "transfer" : "new";
  const previousSchool = {
    category,
    name: text(prev.name),
    code: text(prev.code, 30),
    location: text(prev.location),
    lastClass: text(prev.lastClass, 40),
    lastYear: text(prev.lastYear, 4),
    transferDate: optionalDate(prev.transferDate, "Transfer date"),
    transferLetterNo: text(prev.transferLetterNo, 60),
    assessmentNotes: text(prev.assessmentNotes, 500),
  };
  if (category === "transfer" && !previousSchool.name) throw bad("Enter the previous school's name");
  if (previousSchool.lastYear && !/^\d{4}$/.test(previousSchool.lastYear)) {
    throw bad("Last year attended must be a 4-digit year");
  }

  for (const [key, label] of Object.entries(UNIQUE)) {
    if (!officialIdentifiers[key]) continue;
    const other = await Student.findOne({
      [`officialIdentifiers.${key}`]: officialIdentifiers[key],
      ...(studentId && { _id: { $ne: studentId } }),
    }).select("admissionNumber firstName lastName");
    if (other) {
      throw bad(`${label} already belongs to ${other.firstName} ${other.lastName} (${other.admissionNumber})`, 409);
    }
  }

  return { officialIdentifiers, previousSchool };
}
