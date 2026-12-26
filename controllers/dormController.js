// controllers/dormController.js
import mongoose from "mongoose";
import Dorm from "../models/Dorm.js";
import Student from "../models/Student.js";
import School from "../models/School.js";
import { logAction } from "../models/AuditLog.js";
import { BED_HOLDERS, fits, occupancy, freeBeds, pickDorm } from "../utils/dormAllocation.js";

const bad = (message, status = 400) => ({ status, message });
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    res.status(err.status || 500).json({ message: err.status ? err.message : "Dorm request failed" });
  }
};
const audit = (req, action, targetId, details) =>
  logAction({ actor: req.user, action, targetType: "Dorm", targetId, details, req });
const findDorm = async (id) => {
  const dorm = mongoose.isValidObjectId(id) && (await Dorm.findById(id));
  if (!dorm) throw bad("Dorm not found", 404);
  return dorm;
};

async function applyFields(dorm, body) {
  const { name, genderRestriction, capacity, classes, isActive } = body;
  if (name !== undefined) dorm.name = String(name).trim();
  if (!dorm.name) throw bad("Dorm name is required");
  if (await Dorm.exists({ name: dorm.name, _id: { $ne: dorm._id } })) throw bad("That dorm name is taken", 409);

  const { genderMode } = (await School.getConfig()).admissionSettings || {};
  if (genderMode === "allMale") dorm.genderRestriction = "male";
  else if (genderMode === "allFemale") dorm.genderRestriction = "female";
  else if (genderRestriction !== undefined || dorm.isNew) {
    if (!["male", "female"].includes(genderRestriction)) throw bad("Choose Male or Female for this dorm");
    dorm.genderRestriction = genderRestriction;
  }

  if (capacity !== undefined || dorm.isNew) {
    const beds = Number(capacity);
    if (!Number.isInteger(beds) || beds < 1) throw bad("Enter the number of beds");
    dorm.capacity = beds;
  }
  if (classes !== undefined) {
    if (!Array.isArray(classes) || !classes.every((c) => mongoose.isValidObjectId(c))) throw bad("Invalid classes");
    dorm.classes = classes;
  }
  if (isActive !== undefined) dorm.isActive = !!isActive;
}

export const createDorm = handle(async (req, res) => {
  const dorm = new Dorm();
  await applyFields(dorm, req.body);
  await dorm.save();
  await audit(req, "DORM_CREATED", dorm._id, { name: dorm.name });
  res.status(201).json({ dorm });
});

export const listDorms = handle(async (req, res) => {
  const [dorms, counts] = await Promise.all([Dorm.find().sort({ name: 1 }), occupancy()]);
  const list = dorms.map((d) => {
    const free = freeBeds(d, counts);
    return { ...d.toObject(), occupantCount: counts.get(String(d._id)) || 0, freeBeds: free === Infinity ? null : free };
  });
  const unallocated = await Student.countDocuments({
    boardingStatus: "boarder", dorm: null, status: { $in: BED_HOLDERS },
  });
  res.json({ dorms: list, unallocated });
});

export const updateDorm = handle(async (req, res) => {
  const dorm = await findDorm(req.params.id);
  await applyFields(dorm, req.body);

  const residents = await Student.find({ dorm: dorm._id, status: { $in: BED_HOLDERS } }).select("gender class").lean();
  if (dorm.capacity > 0 && residents.length > dorm.capacity) {
    throw bad(`${residents.length} learners sleep here — move some before reducing beds`);
  }
  if (residents.some((s) => !fits(dorm, s))) throw bad("Move the learners this change would exclude first");

  await dorm.save();
  await audit(req, "DORM_UPDATED", dorm._id, req.body);
  res.json({ dorm });
});

export const addBeds = handle(async (req, res) => {
  const beds = Number(req.body.beds);
  if (!Number.isInteger(beds) || beds < 1) throw bad("Enter how many beds to add");
  const dorm = await findDorm(req.params.id);
  dorm.capacity += beds;
  await dorm.save();
  await audit(req, "DORM_BEDS_ADDED", dorm._id, { beds, total: dorm.capacity });
  res.json({ dorm });
});

export const listResidents = handle(async (req, res) => {
  const dorm = await findDorm(req.params.id);
  const students = await Student.find({ dorm: dorm._id, status: { $in: BED_HOLDERS } })
    .select("admissionNumber firstName lastName gender class stream status")
    .populate("class", "name")
    .sort({ lastName: 1, firstName: 1 });
  res.json({ students });
});

export const moveStudents = handle(async (req, res) => {
  const ids = [...new Set((req.body.studentIds || []).map(String))];
  if (!ids.length || !ids.every((i) => mongoose.isValidObjectId(i))) throw bad("Choose the learners to move");
  const dorm = await findDorm(req.body.dormId);
  const students = await Student.find({ _id: { $in: ids }, status: { $in: BED_HOLDERS } })
    .select("gender class dorm firstName lastName").lean();
  if (students.length !== ids.length) throw bad("Some learners cannot be moved");

  const misfit = students.find((s) => !fits(dorm, s));
  if (misfit) throw bad(`${dorm.name} does not take ${misfit.firstName} ${misfit.lastName}`);
  const incoming = students.filter((s) => String(s.dorm) !== String(dorm._id)).length;
  const free = freeBeds(dorm, await occupancy());
  if (incoming > free) throw bad(`Only ${free} bed(s) free in ${dorm.name}`);

  await Student.updateMany({ _id: { $in: ids } }, { dorm: dorm._id, boardingStatus: "boarder" });
  await audit(req, "DORM_STUDENTS_MOVED", dorm._id, { students: ids });
  res.json({ moved: incoming });
});

// keeps learners where they are unless a move evens out the dorms
async function planBalance() {
  const dorms = await Dorm.find({ isActive: true });
  const students = await Student.find({
    status: { $in: BED_HOLDERS },
    $or: [{ dorm: { $ne: null } }, { boardingStatus: "boarder" }],
  }).select("admissionNumber firstName lastName gender class dorm").lean();

  const byId = new Map(dorms.map((d) => [String(d._id), d]));
  const counts = new Map();
  const place = new Map();
  const n = (d) => counts.get(String(d._id)) || 0;
  const put = (s, d) => {
    place.set(String(s._id), d);
    counts.set(String(d._id), n(d) + 1);
  };

  const waiting = [];
  for (const s of students) {
    const d = byId.get(String(s.dorm));
    if (d && fits(d, s) && freeBeds(d, counts) > 0) put(s, d);
    else waiting.push(s);
  }
  const options = (s) => dorms.filter((d) => fits(d, s)).length;
  waiting.sort((a, b) => options(a) - options(b));
  for (const s of waiting) {
    const d = pickDorm(dorms, counts, s);
    if (d) put(s, d);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const s of students) {
      const from = place.get(String(s._id));
      if (!from?.capacity) continue;
      const to = pickDorm(dorms.filter((d) => d !== from && d.capacity > 0), counts, s);
      if (to && (n(to) + 1) / to.capacity < n(from) / from.capacity) {
        counts.set(String(from._id), n(from) - 1);
        put(s, to);
        changed = true;
      }
    }
  }

  const row = (s, to) => ({
    studentId: s._id,
    admissionNumber: s.admissionNumber,
    name: `${s.firstName} ${s.lastName}`,
    from: byId.get(String(s.dorm))?.name || null,
    toId: to?._id || null,
    to: to?.name || null,
  });
  return {
    moves: students
      .filter((s) => place.has(String(s._id)) && String(place.get(String(s._id))._id) !== String(s.dorm))
      .map((s) => row(s, place.get(String(s._id)))),
    unplaced: students.filter((s) => !place.has(String(s._id))).map((s) => row(s, null)),
  };
}

// POST /api/dorms/rebalance  { apply }  — without apply it is only a preview
export const rebalance = handle(async (req, res) => {
  const plan = await planBalance();
  if (req.body.apply && plan.moves.length) {
    await Student.bulkWrite(plan.moves.map((m) => ({
      updateOne: { filter: { _id: m.studentId }, update: { dorm: m.toId, boardingStatus: "boarder" } },
    })));
    await audit(req, "DORMS_REBALANCED", undefined, { moved: plan.moves.length });
  }
  res.json({ ...plan, applied: !!req.body.apply });
});

export const deleteDorm = handle(async (req, res) => {
  const dorm = await findDorm(req.params.id);
  if (await Student.exists({ dorm: dorm._id, status: { $in: BED_HOLDERS } })) {
    throw bad("Move the learners out before deleting this dorm", 409);
  }
  await dorm.deleteOne();
  await audit(req, "DORM_DELETED", dorm._id, { name: dorm.name });
  res.json({ message: "Dorm deleted" });
});
