// utils/admissionNumber.js
import Counter from "../models/Counter.js";

const DEFAULT_FORMAT = "ADM-{YEAR}-{SEQ:3}";

// Supported tokens: {YEAR}, {SEQ}, {SEQ:3} (zero-padded to 3 digits)
// Falls back to DEFAULT_FORMAT when the format is empty or missing.
export function formatAdmission(format, academicYear, seq) {
  const f = typeof format === "string" && format.trim() ? format.trim() : DEFAULT_FORMAT;

  let out = f.replace(/\{SEQ(?::(\d+))?\}|\{YEAR\}/g, (match, padLength) => {
    if (match === "{YEAR}") return String(academicYear);
    const pad = padLength ? parseInt(padLength, 10) : 0;
    return String(seq).padStart(pad, "0");
  });

  // Format had no {SEQ}: append one so numbers stay unique
  if (!/\{SEQ/.test(f)) {
    out += `-${String(seq).padStart(3, "0")}`;
  }

  return out;
}

export async function generateAdmissionNumber(school, academicYear) {
  const seq = await Counter.nextSequence(`admission-${academicYear}`);
  return formatAdmission(school.admissionNumberFormat, academicYear, seq);
}
