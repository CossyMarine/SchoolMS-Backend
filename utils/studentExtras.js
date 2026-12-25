// Optional learner fields for import and export. Nothing is included unless picked.
import { StudentForeign, StudentMedical } from "../models/LearnerExtras.js";

const group = (name, title, list) => list.map(([key, label]) => ({ id: `${name}.${key}`, group: name, title, key, label }));

export const EXTRA_FIELDS = [
  ...group("student", "Admission", [["admissionDate", "Admission Date"]]),
  ...group("ids", "Official identifiers", [
    ["upi", "UPI"], ["legacyNemisNo", "Legacy NEMIS No"], ["registrationStatus", "KEMIS Registration"],
    ["verificationStatus", "KEMIS Verification"], ["birthCertEntryNo", "Birth Cert Entry No"],
    ["birthCertSerialNo", "Birth Cert Serial No"], ["assessmentNo", "Assessment No"],
    ["kpseaNo", "KPSEA No"], ["kjseaNo", "KJSEA No"],
  ]),
  ...group("prev", "Previous school", [
    ["name", "Previous School"], ["code", "Previous School Code"], ["location", "Previous School Location"],
    ["lastClass", "Previous Class"], ["lastYear", "Last Year Attended"], ["transferDate", "Transfer Date"],
    ["transferLetterNo", "Transfer Letter Ref"], ["assessmentNotes", "Previous Assessment"],
  ]),
  ...group("foreign", "Foreign student", [
    ["countryOfOrigin", "Country of Origin"], ["nationality", "Nationality"], ["documentType", "ID Document Type"],
    ["documentNumber", "ID Document No"], ["permitType", "Permit Type"], ["permitNumber", "Permit No"],
    ["permitExpiry", "Permit Expiry"], ["embassyContact", "Embassy Contact"],
  ]),
  ...group("medical", "Medical (confidential)", [
    ["conditions", "Medical Conditions"], ["allergies", "Allergies"], ["emergencyInstructions", "Emergency Instructions"],
    ["medication", "Medication"], ["restrictions", "Health Restrictions"],
    ["emergencyContactName", "Emergency Contact Name"], ["emergencyContactPhone", "Emergency Contact Phone"],
  ]),
];

export const allowedFields = (user) =>
  EXTRA_FIELDS.filter((f) => f.group !== "medical" || user.role === "admin" || user.medicalAccess);

export const pickExtras = (raw, user) => {
  const wanted = new Set(String(raw || "").split(",").filter(Boolean));
  return allowedFields(user).filter((f) => wanted.has(f.id));
};

const show = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ?? "");

// [header, width, group, value(student)] — same shape as the export columns
export async function extraColumns(students, picked) {
  const ids = students.map((s) => s._id);
  const load = async (model, name, extra = {}) => {
    if (!picked.some((f) => f.group === name)) return new Map();
    const docs = await model.find({ student: { $in: ids }, ...extra }).lean();
    return new Map(docs.map((d) => [String(d.student), d]));
  };
  const [foreign, medical] = await Promise.all([
    load(StudentForeign, "foreign", { isForeign: true }),
    load(StudentMedical, "medical"),
  ]);
  const source = {
    student: (s) => s,
    ids: (s) => s.officialIdentifiers,
    prev: (s) => s.previousSchool,
    foreign: (s) => foreign.get(String(s._id)),
    medical: (s) => medical.get(String(s._id)),
  };
  return picked.map((f) => [f.label, 20, "extra", (s) => show(source[f.group](s)?.[f.key])]);
}
