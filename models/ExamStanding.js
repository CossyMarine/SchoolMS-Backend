import mongoose from "mongoose";

const { ObjectId, Mixed } = mongoose.Schema.Types;

// published standings; never edited, a re-approval writes a new revision
const schema = new mongoose.Schema(
  {
    exam: { type: ObjectId, ref: "Exam", required: true },
    revision: { type: Number, required: true },
    class: { type: ObjectId, ref: "Class", required: true },
    student: { type: ObjectId, ref: "Student", required: true },
    row: { type: Mixed, required: true },
  },
  { timestamps: true, minimize: false }
);

schema.index({ exam: 1, revision: 1, class: 1, student: 1 }, { unique: true });

export default mongoose.model("ExamStanding", schema);
