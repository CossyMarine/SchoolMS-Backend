import mongoose from "mongoose";

const subjectSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    code: { type: String, trim: true, uppercase: true },
    levels: [{ type: String, trim: true }],
    isCore: { type: Boolean, default: true },
  },
  { timestamps: true }
);

export default mongoose.model("Subject", subjectSchema);
