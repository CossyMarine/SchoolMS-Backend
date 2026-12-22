import mongoose from "mongoose";

const eventSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // YYYY-MM-DD, no timezone shifts
    details: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true }
);

eventSchema.index({ date: 1 });

export default mongoose.model("Event", eventSchema);
