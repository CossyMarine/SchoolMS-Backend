// controllers/recordsController.js
import mongoose from "mongoose";
import Student from "../models/Student.js";
import { cleanRecords } from "../utils/learnerRecords.js";
import { logAction } from "../models/AuditLog.js";

const HIDDEN = "+officialIdentifiers +previousSchool";

const fail = (res, err, fallback) => {
  if (err.code === 11000) return res.status(409).json({ message: "That identifier belongs to another learner" });
  res.status(err.status || 500).json({ message: err.status ? err.message : fallback });
};

// runs before admission, so a bad or duplicate identifier stops it early
export const checkRecords = async (req, res, next) => {
  try {
    if (req.body.records) await cleanRecords(req.body.records);
    next();
  } catch (err) {
    fail(res, err, "Could not check the learner details");
  }
};

const find = (id) => (mongoose.isValidObjectId(id) ? Student.findById(id).select(HIDDEN) : null);

// GET /api/students/:id/records
export const getRecords = async (req, res) => {
  try {
    const student = await find(req.params.id);
    if (!student) return res.status(404).json({ message: "Student not found" });
    res.json({
      records: {
        officialIdentifiers: student.officialIdentifiers || {},
        previousSchool: student.previousSchool || {},
      },
    });
  } catch (err) {
    fail(res, err, "Failed to load learner details");
  }
};

// PATCH /api/students/:id/records  { records }
export const updateRecords = async (req, res) => {
  try {
    const student = await find(req.params.id);
    if (!student) return res.status(404).json({ message: "Student not found" });

    const next = await cleanRecords(req.body.records, student._id);
    const old = student.officialIdentifiers?.toObject() || {};
    const ids = next.officialIdentifiers;
    if (ids.verificationStatus === "verified") {
      const same = old.verificationStatus === "verified" && old.upi === ids.upi;
      ids.verifiedAt = same ? old.verifiedAt : new Date();
      ids.verifiedBy = same ? old.verifiedBy : req.user._id;
    }

    // log which fields changed, never their values
    const changed = [];
    for (const group of ["officialIdentifiers", "previousSchool"]) {
      const before = student[group]?.toObject() || {};
      for (const key of new Set([...Object.keys(before), ...Object.keys(next[group])])) {
        if (String(before[key] ?? "") !== String(next[group][key] ?? "")) changed.push(`${group}.${key}`);
      }
      student[group] = next[group];
    }
    await student.save();

    if (changed.length) {
      await logAction({
        actor: req.user,
        action: "STUDENT_RECORDS_UPDATED",
        targetType: "Student",
        targetId: student._id,
        details: { changed },
        req,
      });
    }
    res.json({ message: "Saved" });
  } catch (err) {
    fail(res, err, "Failed to save learner details");
  }
};
