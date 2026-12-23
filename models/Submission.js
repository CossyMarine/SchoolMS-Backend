import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const schema = new mongoose.Schema(
  {
    exam: { type: ObjectId, ref: "Exam", required: true },
    class: { type: ObjectId, ref: "Class", required: true },
    subject: { type: ObjectId, ref: "Subject", required: true },
    stream: { type: String, default: "" }, // "" = whole class
    status: { type: String, enum: ["submitted", "returned"], default: "submitted" },
    submittedBy: { type: ObjectId, ref: "User" },
    submittedAt: Date,
    returnedBy: { type: ObjectId, ref: "User" },
    returnedAt: Date,
    note: { type: String, default: "", maxlength: 500 },
  },
  { timestamps: true }
);

schema.index({ exam: 1, class: 1, subject: 1, stream: 1 }, { unique: true });

export default mongoose.model("Submission", schema);
