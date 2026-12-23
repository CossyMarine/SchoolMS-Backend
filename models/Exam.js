import mongoose from "mongoose";

const componentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    weight: { type: Number, required: true },
    maxScore: { type: Number, default: 100 },
    usesPapers: { type: Boolean, default: false }, // marked paper by paper
  },
  { _id: true }
);

const examSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    academicYear: { type: String, required: true },
    term: { type: String, required: true },
    classes: [{ type: mongoose.Schema.Types.ObjectId, ref: "Class", required: true }],
    components: [componentSchema],
    // frozen copies, so later configuration changes never alter this exam
    paperSetups: [mongoose.Schema.Types.Mixed],
    gradings: [mongoose.Schema.Types.Mixed],
    status: { type: String, enum: ["draft", "open", "approved"], default: "draft" },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    approvedAt: Date,
  },
  { timestamps: true }
);

export default mongoose.model("Exam", examSchema);
