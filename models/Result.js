import mongoose from "mongoose";
import { gradeFor } from "../utils/assessment.js";

const { ObjectId } = mongoose.Schema.Types;

const scoreSchema = new mongoose.Schema(
  {
    componentId: { type: ObjectId, required: true },
    componentName: String,
    score: { type: Number, required: true },
    maxScore: { type: Number, required: true },
  },
  { _id: false }
);

const paperScoreSchema = new mongoose.Schema(
  {
    paperId: ObjectId,
    name: String,
    type: { type: String },
    score: Number,
    maxScore: Number,
    state: { type: String, enum: ["entered", "missing", "absent", "exempt"] },
  },
  { _id: false }
);

const resultSchema = new mongoose.Schema(
  {
    exam: { type: ObjectId, ref: "Exam", required: true },
    student: { type: ObjectId, ref: "Student", required: true },
    subject: { type: ObjectId, ref: "Subject", required: true },
    class: { type: ObjectId, ref: "Class", required: true },
    enteredBy: { type: ObjectId, ref: "User", required: true },
    scores: [scoreSchema],
    paperScores: [paperScoreSchema],
    status: { type: String, enum: ["complete", "incomplete"], default: "complete" },
    totalPercentage: { type: Number, default: 0 },
    grade: String,
    teacherComment: String,
    classPosition: Number,
  },
  { timestamps: true }
);

resultSchema.index({ exam: 1, student: 1, subject: 1 }, { unique: true });
resultSchema.index({ exam: 1, class: 1, subject: 1 });

// lists and averages skip incomplete results unless a query asks for them
resultSchema.pre("find", function () {
  if (!this.getOptions().withIncomplete) this.where({ status: { $ne: "incomplete" } });
});
resultSchema.pre("aggregate", function () {
  this.pipeline().unshift({ $match: { status: { $ne: "incomplete" } } });
});

// the exam's policy always decides the grade, however the marks were entered
resultSchema.pre("save", async function () {
  if (this.status === "incomplete" || !(this.isModified("totalPercentage") || this.isModified("grade"))) return;
  const exam = await mongoose.model("Exam").findById(this.exam).select("gradings").lean();
  const mine = exam?.gradings?.filter((g) => g.class === String(this.class)) || [];
  const policy = mine.find((g) => g.subject === String(this.subject)) || mine.find((g) => !g.subject);
  if (policy) this.grade = gradeFor(this.totalPercentage, policy.bands)?.grade;
});

resultSchema.methods.recalculate = function (components) {
  let total = 0;
  for (const s of this.scores) {
    const comp = components.find((c) => String(c._id) === String(s.componentId));
    if (comp) total += (s.score / s.maxScore) * comp.weight;
  }
  this.totalPercentage = Math.round(total * 100) / 100;
};

export default mongoose.model("Result", resultSchema);
