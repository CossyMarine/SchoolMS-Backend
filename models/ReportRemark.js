// models/ReportRemark.js — class teacher's remark on one student's report card for one exam
import mongoose from "mongoose";

const reportRemarkSchema = new mongoose.Schema(
  {
    exam: { type: mongoose.Schema.Types.ObjectId, ref: "Exam", required: true },
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true },
    class: { type: mongoose.Schema.Types.ObjectId, ref: "Class", required: true },
    remark: { type: String, required: true, trim: true, maxlength: 500 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

reportRemarkSchema.index({ exam: 1, student: 1 }, { unique: true });
reportRemarkSchema.index({ exam: 1, class: 1 });

export default mongoose.model("ReportRemark", reportRemarkSchema);
