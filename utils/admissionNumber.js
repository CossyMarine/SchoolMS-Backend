import Counter from "../models/Counter.js";
import Student from "../models/Student.js";

/** 0001, 0002 … 9999, 10000 and onwards */
export function formatAdmission(_format, _academicYear, seq) {
  return String(seq).padStart(4, "0");
}

export async function generateAdmissionNumber(school, academicYear) {
  let number;
  do {
    number = formatAdmission(null, academicYear, await Counter.nextSequence(`admission-${academicYear}`));
  } while (await Student.exists({ admissionNumber: number }));
  return number;
}
