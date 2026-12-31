import mongoose from "mongoose";
import { gradeFor } from "../utils/assessment.js";

const { ObjectId } = mongoose.Schema.Types;
const STATES = ["entered", "missing", "absent", "exempt", "incomplete", "retake"];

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
    state: { type: String, enum: STATES },
    retaken: Boolean,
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
    componentStates: [{ _id: false, componentId: ObjectId, name: String, state: { type: String, enum: STATES } }],
    status: { type: String, enum: ["complete", "incomplete"], default: "complete" },
    excuse: String, // "absent" | "exempt" | "" ; unset on old records
    flags: { type: [String], default: undefined },
    retaken: Boolean,
    totalPercentage: { type: Number, default: 0 },
    marks: Number,
    outOf: Number,
    grade: String,
    descriptor: String,
    description: String,
    points: Number,
    teacherComment: String,
    classPosition: Number, // same as subjectPosition, kept for existing screens
    subjectPosition: Number,
    subjectStreamPosition: Number,
  },
  { timestamps: true }
);

resultSchema.index({ exam: 1, student: 1, subject: 1 }, { unique: true });
resultSchema.index({ exam: 1, class: 1, subject: 1 });

resultSchema.pre("find", function () {
  if (!this.getOptions().withIncomplete) this.where({ status: { $ne: "incomplete" } });
});
resultSchema.pre("aggregate", function () {
  this.pipeline().unshift({ $match: { status: { $ne: "incomplete" } } });
});

// the exam's frozen policy always decides the grade
resultSchema.pre("save", async function () {
  if (this.status === "incomplete" || !(this.isModified("totalPercentage") || this.isModified("grade"))) return;
  const exam = await mongoose.model("Exam").findById(this.exam).select("gradings").lean();
  const mine = exam?.gradings?.filter((g) => g.class === String(this.class)) || [];
  const policy = mine.find((g) => g.subject === String(this.subject)) || mine.find((g) => !g.subject);
  if (!policy) return;
  const band = gradeFor(this.totalPercentage, policy.bands);
  this.set({ grade: band?.grade, descriptor: band?.descriptor, description: band?.description, points: band?.points });
});

/** exempt parts have no score, so the remaining weights are rescaled */
resultSchema.methods.recalculate = function (components) {
  let total = 0;
  let weight = 0;
  for (const s of this.scores) {
    const comp = components.find((c) => String(c._id) === String(s.componentId));
    if (!comp) continue;
    total += (s.score / s.maxScore) * comp.weight;
    weight += comp.weight;
  }
  this.totalPercentage = weight ? Math.round((total / weight) * 10000) / 100 : 0;
};

export default mongoose.model("Result", resultSchema);
