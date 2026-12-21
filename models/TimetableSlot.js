// models/TimetableSlot.js
import mongoose from "mongoose";

const ref = (name, extra = {}) => ({ type: mongoose.Schema.Types.ObjectId, ref: name, ...extra });

const slotSchema = new mongoose.Schema(
  {
    class: ref("Class", { required: true }),
    stream: { type: String, trim: true, default: "" },
    day: { type: String, enum: ["Mon", "Tue", "Wed", "Thu", "Fri"], required: true },
    period: { type: Number, required: true, min: 1, max: 8 },
    subject: ref("Subject", { required: true }),
    teacher: ref("Teacher", { default: null }),
    room: { type: String, trim: true, default: "" },
  },
  { timestamps: true }
);

slotSchema.index({ class: 1, stream: 1, day: 1, period: 1 }, { unique: true });
slotSchema.index({ teacher: 1, day: 1, period: 1 });

export default mongoose.model("TimetableSlot", slotSchema);
