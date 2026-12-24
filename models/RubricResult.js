import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const schema = new mongoose.Schema(
  {
    exam: { type: ObjectId, ref: "Exam", required: true },
    class: { type: ObjectId, ref: "Class", required: true },
    student: { type: ObjectId, ref: "Student", required: true },
    subject: { type: ObjectId, ref: "Subject", required: true },
    // names and labels are copied so later rubric edits don't change old reports
    ratings: [{ _id: false, criterionId: String, criterion: String, code: String, label: String }],
    comment: { type: String, default: "", maxlength: 1000 },
    enteredBy: { type: ObjectId, ref: "User" },
  },
  { timestamps: true }
);

schema.index({ exam: 1, student: 1, subject: 1 }, { unique: true });

export default mongoose.model("RubricResult", schema);
