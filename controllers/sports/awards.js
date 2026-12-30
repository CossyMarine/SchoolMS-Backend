// Awards and activity flags
import { StudentMedical } from "../../models/LearnerExtras.js";
import { SportAward } from "../../models/SportsRecords.js";
import { handle, log } from "./shared.js";
import { person } from "./person.js";

export const listAwards = handle(async (req, res) =>
  res.json({ awards: await SportAward.find().sort({ createdAt: -1 }).limit(300).lean() }));

export const addAward = handle(async (req, res) => {
  const { studentId, discipline, award } = req.body;
  const studentName = await person("student", studentId);
  const created = await SportAward.create({ student: studentId, studentName, discipline,
    award: award || undefined, createdBy: req.user._id });
  await log(req, "AWARD_ADDED", "SportAward", created._id, { studentName, discipline });
  res.status(201).json({ award: created });
});

// read-only: restrictions and emergency steps, never conditions or medication
export const activityFlags = handle(async (req, res) => {
  const present = { $exists: true, $nin: ["", null] };
  const records = await StudentMedical.find({ $or: [{ restrictions: present }, { emergencyInstructions: present }] })
    .select("student restrictions emergencyInstructions")
    .populate("student", "firstName lastName admissionNumber status").lean();
  await log(req, "FLAGS_VIEWED", "StudentMedical", undefined, { count: records.length });
  res.json({ flags: records.filter((r) => r.student?.status === "active") });
});
