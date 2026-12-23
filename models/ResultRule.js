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
  },
  { timestamps: true }
);

schema.index({ academicYear: 1, class: 1 }, { unique: true });

export const ruleFor = (rules, classId) =>
  rules.find((r) => String(r.class) === String(classId)) || rules.find((r) => !r.class) || {};

export default mongoose.model("ResultRule", schema);
