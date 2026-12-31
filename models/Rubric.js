import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const schema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    academicYear: { type: String, required: true },
    subject: { type: ObjectId, ref: "Subject", required: true },
    classes: [{ type: ObjectId, ref: "Class" }], // empty = all classes
    levels: {
      type: [{ _id: false, code: { type: String, required: true }, label: { type: String, required: true }, description: String, points: Number }],
      validate: [(v) => v.length >= 2, "Add at least two levels"],
    },
    criteria: {
      type: [{ name: { type: String, required: true }, description: { type: String, default: "" } }],
      validate: [(v) => v.length >= 1, "Add at least one criterion"],
    },
    active: { type: Boolean, default: true },
    createdBy: { type: ObjectId, ref: "User" },
    updatedBy: { type: ObjectId, ref: "User" },
  },
  { timestamps: true }
);

export default mongoose.model("Rubric", schema);
