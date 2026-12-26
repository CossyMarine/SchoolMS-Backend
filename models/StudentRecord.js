// models/StudentRecord.js
import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const studentRecordSchema = new mongoose.Schema(
  {
    student: { type: ObjectId, ref: "Student", required: true },
    type: { type: String, enum: ["suspension", "transfer_out"], required: true },
    reason: { type: String, required: true, trim: true },
    startDate: { type: Date, required: true }, // suspension start or transfer date
    endDate: Date, // last day of a suspension; blank = until reinstated
    destination: { type: String, trim: true },
    letterNo: { type: String, trim: true },
    liftedAt: Date,
    liftedBy: { type: ObjectId, ref: "User" },
    liftNote: String,
    createdBy: { type: ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

studentRecordSchema.index({ student: 1, startDate: -1 });
studentRecordSchema.index({ type: 1, liftedAt: 1, endDate: 1 });

export default mongoose.model("StudentRecord", studentRecordSchema);
