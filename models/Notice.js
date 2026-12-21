// models/Notice.js
import mongoose from "mongoose";

export const NOTICE_TAGS = ["Exams", "Staff", "Fees", "Duty", "General"];

const noticeSchema = new mongoose.Schema(
  {
    tag: { type: String, enum: NOTICE_TAGS, default: "General" },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    body: { type: String, required: true, trim: true, maxlength: 2000 },
    postedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    postedByName: String,
    readBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  },
  { timestamps: true }
);

noticeSchema.index({ createdAt: -1 });

export default mongoose.model("Notice", noticeSchema);
