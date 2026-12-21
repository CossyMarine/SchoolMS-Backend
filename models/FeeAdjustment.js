// models/FeeAdjustment.js
import mongoose from "mongoose";

const user = { type: mongoose.Schema.Types.ObjectId, ref: "User" };

const adjustmentSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true },
    type: { type: String, enum: ["waiver", "surcharge"], required: true },
    amount: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true, trim: true, minlength: 6, maxlength: 500 },
    status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
    requestedBy: { ...user, required: true },
    reviewedBy: user,
    reviewedAt: Date,
  },
  { timestamps: true }
);

export default mongoose.model("FeeAdjustment", adjustmentSchema);
