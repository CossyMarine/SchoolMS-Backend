// models/SupportStaff.js — staff without a login, and who has staff meals switched off
import mongoose from "mongoose";

const supportStaffSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true, maxlength: 80 },
    jobTitle: { type: String, required: true, trim: true, maxlength: 60 },
    phone: { type: String, default: "", trim: true, maxlength: 20 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// no record means the person eats every meal
const staffMealPrefSchema = new mongoose.Schema(
  {
    person: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true }, // User or SupportStaff
    offAll: { type: Boolean, default: false }, // also covers meals added later
    off: [{ type: mongoose.Schema.Types.ObjectId, ref: "KitchenMeal" }],
  },
  { timestamps: true }
);

export const SupportStaff = mongoose.model("SupportStaff", supportStaffSchema);
export const StaffMealPref = mongoose.model("StaffMealPref", staffMealPrefSchema);
