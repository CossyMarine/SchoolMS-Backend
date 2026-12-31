import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const schema = new mongoose.Schema(
  {
    academicYear: { type: String, required: true },
    class: { type: ObjectId, ref: "Class", default: null }, // null = all classes
    excluded: [{ type: ObjectId, ref: "Subject" }],
    weights: [{ _id: false, subject: { type: ObjectId, ref: "Subject" }, weight: { type: Number, min: 0.1 } }],
    classPosition: { type: Boolean, default: true },
    streamPosition: { type: Boolean, default: true },
    genderPosition: { type: Boolean, default: false },
    subjectPosition: { type: Boolean, default: true },
    overall: {
      method: {
        type: String,
        enum: ["mean", "total", "points", "meanPoints", "competency", "none"],
        default: "mean",
      },
      policy: { type: ObjectId, set: (v) => v || undefined }, // overall grading policy family
      bestN: { type: Number, min: 0 },
      minSubjects: { type: Number, min: 0 },
      compulsory: [{ type: ObjectId, ref: "Subject" }],
    },
    ranking: {
      method: { type: String, enum: ["competition", "dense", "ordinal"], default: "competition" },
      include: {
        incomplete: { type: Boolean, default: false },
        absent: { type: Boolean, default: false },
        exempt: { type: Boolean, default: true },
        retake: { type: Boolean, default: true },
      },
      excludedStudents: [{ type: ObjectId, ref: "Student" }],
      groups: [{ _id: false, name: { type: String, trim: true }, students: [{ type: ObjectId, ref: "Student" }] }],
      level: { type: Boolean, default: false },
      school: { type: Boolean, default: false },
    },
    version: { type: Number, default: 1 },
    updatedBy: { type: ObjectId, ref: "User" },
  },
  { timestamps: true }
);

schema.index({ academicYear: 1, class: 1 }, { unique: true });

export const ruleFor = (rules, classId) =>
  rules.find((r) => String(r.class) === String(classId)) || rules.find((r) => !r.class) || {};

export default mongoose.model("ResultRule", schema);
