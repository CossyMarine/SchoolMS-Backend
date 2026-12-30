// Borrower lookup
import Student from "../../models/Student.js";
import Teacher from "../../models/Teacher.js";
import { fail, checkId } from "./shared.js";

export async function person(type, id) {
  checkId(id);
  if (type === "student") {
    const s = await Student.findById(id).select("firstName lastName admissionNumber").lean();
    return s ? `${s.firstName} ${s.lastName} (${s.admissionNumber})` : fail("Learner not found", 404);
  }
  if (type !== "teacher") fail("Invalid borrower type");
  const t = await Teacher.findById(id).populate("user", "fullName").lean();
  return t ? `${t.user?.fullName} (${t.staffId})` : fail("Teacher not found", 404);
}
