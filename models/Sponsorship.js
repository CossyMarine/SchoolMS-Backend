// models/Sponsorship.js — a sponsor covering part (or all) of one student's fees
import mongoose from "mongoose";

const sponsorshipSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true, unique: true },
    type: { type: String, enum: ["external", "internal"], default: "external" },
    // external sponsors only
    sponsor: { type: mongoose.Schema.Types.ObjectId, ref: "Sponsor" },
    pledgeAmount: { type: Number, min: 1 },
    // internal (school) sponsorship only
    cover: { type: String, enum: ["full", "percent", "fixed"] },
    value: { type: Number, min: 0 }, // percent, or fixed amount per term
    includeExtras: [{ type: mongoose.Schema.Types.ObjectId, ref: "FeeStructure" }],
    includeArrears: { type: Boolean, default: false },
    startsAt: { academicYear: String, term: String },
    reason: { type: String, trim: true, maxlength: 300 },
    setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

sponsorshipSchema.index({ sponsor: 1 });

export default mongoose.model("Sponsorship", sponsorshipSchema);
