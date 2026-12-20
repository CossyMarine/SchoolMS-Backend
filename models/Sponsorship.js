// models/Sponsorship.js — a sponsor covering part (or all) of one student's fees
import mongoose from "mongoose";

const sponsorshipSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true, unique: true },
    sponsor: { type: mongoose.Schema.Types.ObjectId, ref: "Sponsor", required: true },
    pledgeAmount: { type: Number, required: true, min: 1 },
    setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

sponsorshipSchema.index({ sponsor: 1 });

export default mongoose.model("Sponsorship", sponsorshipSchema);
