// models/StudentFeeOverride.js — per-student exception to a fee
//   exclude = student is NOT charged a normal fee that otherwise covers their class
//   include = student HAS opted in to an optional fee
import mongoose from "mongoose";

const schema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true },
    fee: { type: mongoose.Schema.Types.ObjectId, ref: "FeeStructure", required: true },
    mode: { type: String, enum: ["exclude", "include"], required: true },
    reason: { type: String, trim: true, maxlength: 200 },
    setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

schema.index({ student: 1, fee: 1 }, { unique: true });
schema.index({ fee: 1, mode: 1 });

export default mongoose.model("StudentFeeOverride", schema);
