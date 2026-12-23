import mongoose from "mongoose";

const { ObjectId, Mixed } = mongoose.Schema.Types;

const schema = new mongoose.Schema(
  {
    exam: { type: ObjectId, ref: "Exam", required: true },
    student: { type: ObjectId, ref: "Student", required: true },
    subject: { type: ObjectId, ref: "Subject", required: true },
    changedBy: { type: ObjectId, ref: "User", required: true },
    before: Mixed,
    after: Mixed,
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false }
);

schema.index({ exam: 1, student: 1, subject: 1, createdAt: -1 });

export default mongoose.model("MarkHistory", schema);
