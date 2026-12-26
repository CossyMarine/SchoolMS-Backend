// utils/dormAllocation.js
import mongoose from "mongoose";
import Dorm from "../models/Dorm.js";

// suspended learners keep their bed
export const BED_HOLDERS = ["active", "suspended"];
const bad = (message) => ({ status: 400, message });

export const schoolModeOf = (s) =>
  s?.schoolMode || (s?.dormMode && s.dormMode !== "none" ? "both" : "day");

export function fits(dorm, student) {
  const classId = String(student.class?._id || student.class);
  return (
    dorm.isActive &&
    (dorm.genderRestriction === "any" || dorm.genderRestriction === student.gender) &&
    (!dorm.classes?.length || dorm.classes.map(String).includes(classId))
  );
}

export async function occupancy() {
  const rows = await mongoose.model("Student").aggregate([
    { $match: { status: { $in: BED_HOLDERS }, dorm: { $ne: null } } },
    { $group: { _id: "$dorm", n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

const used = (d, counts) => counts.get(String(d._id)) || 0;
export const freeBeds = (d, counts) =>
  d.capacity > 0 ? Math.max(0, d.capacity - used(d, counts)) : Infinity;
const ratio = (d, counts) => (d.capacity > 0 ? used(d, counts) / d.capacity : 1);

// least-filled dorm that accepts this learner
export const pickDorm = (dorms, counts, student) =>
  dorms
    .filter((d) => fits(d, student) && freeBeds(d, counts) > 0)
    .sort((a, b) => ratio(a, counts) - ratio(b, counts) || used(a, counts) - used(b, counts))[0] || null;

export async function assertDormPlace(dormId, student) {
  const dorm = await Dorm.findById(dormId);
  if (!dorm || !dorm.isActive) throw bad("Selected dorm is invalid or inactive");
  if (!fits(dorm, student)) throw bad(`"${dorm.name}" does not take this learner's gender or class`);
  if (dorm.capacity > 0) {
    const n = await mongoose.model("Student").countDocuments({
      dorm: dorm._id, status: { $in: BED_HOLDERS }, _id: { $ne: student._id },
    });
    if (n >= dorm.capacity) throw bad(`"${dorm.name}" is full`);
  }
  return dorm;
}

// insertMany skips save hooks, so imports are checked here
export async function prepareImportBeds(docs) {
  const dorms = await Dorm.find();
  const counts = await occupancy();
  for (const d of docs) {
    d.boardingStatus = d.dorm ? "boarder" : "day";
    if (!d.dorm) continue;
    const dorm = dorms.find((x) => String(x._id) === String(d.dorm));
    if (!dorm || !fits(dorm, d)) throw bad(`${d.admissionNumber}: that dorm does not take this learner`);
    if (freeBeds(dorm, counts) < 1) throw bad(`${dorm.name} has no free bed for ${d.admissionNumber}`);
    counts.set(String(dorm._id), (counts.get(String(dorm._id)) || 0) + 1);
  }
}
