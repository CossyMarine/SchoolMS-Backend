import mongoose from "mongoose";

const day = { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ };

const schema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 }, // also the reason
    type: { type: String, enum: ["half_term", "holiday", "closure", "event", "waiver"], required: true },
    start: day,
    end: day,
    class: { type: mongoose.Schema.Types.ObjectId, ref: "Class", default: null }, // null = whole school
    stream: { type: String, default: "" }, // "" = all streams
    attendanceRequired: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

export default mongoose.model("CalendarEntry", schema);
