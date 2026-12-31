import mongoose from "mongoose";

const ref = (model) => ({ type: mongoose.Schema.Types.ObjectId, ref: model });
const status = { type: String, enum: ["present", "absent", "late", "excused"] };

const attendanceSchema = new mongoose.Schema(
  {
    class: { ...ref("Class"), required: true },
    stream: { type: String, default: "" },
    date: { type: Date, required: true },
    recordedBy: { ...ref("User"), required: true },
    lateEntry: { type: Boolean, default: false },
    records: [{ student: { ...ref("Student"), required: true }, status: { ...status, default: "present" } }],
    history: [{ by: ref("User"), at: Date, changes: [{ student: ref("Student"), from: String, to: String }] }],
  },
  { timestamps: true }
);

attendanceSchema.index({ class: 1, stream: 1, date: 1 }, { unique: true });

export default mongoose.model("Attendance", attendanceSchema);
