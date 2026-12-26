// models/Dorm.js
import mongoose from "mongoose";

const dormSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    genderRestriction: { type: String, enum: ["male", "female", "any"], default: "any" },
    capacity: { type: Number, default: 0, min: 0 }, // beds; 0 = unlimited (old records)
    classes: [{ type: mongoose.Schema.Types.ObjectId, ref: "Class" }], // empty = all school
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

dormSchema.index({ isActive: 1 });

export default mongoose.model("Dorm", dormSchema);
