import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const paperSchema = new mongoose.Schema({
  name: String,
  type: { type: String, default: "Theory" },
  maxScore: Number,
  weight: Number,
  required: { type: Boolean, default: true },
  active: { type: Boolean, default: true },
});

const bandSchema = new mongoose.Schema(
  { min: Number, max: Number, grade: String, descriptor: String, description: String, points: Number },
  { _id: false }
);

const schema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["papers", "grading"], required: true },
    name: { type: String, required: true, trim: true },
    academicYear: String,
    classes: [{ type: ObjectId, ref: "Class" }], // grading: empty = all classes
    subject: { type: ObjectId, ref: "Subject" },
    method: { type: String, enum: ["total", "weighted", "bestOf", "average"], default: "weighted" },
    bestOf: Number,
    outOf: Number, // subject total the percentage is normalised to
    papers: [paperSchema],
    purpose: { type: String, enum: ["subject", "overall"], default: "subject" },
    scale: {
      type: String,
      enum: ["percentage", "competency", "rubric", "letter", "points", "descriptive", "custom"],
      default: "percentage",
    },
    scaleMax: Number, // overall policies only, e.g. 84 points
    usePoints: { type: Boolean, default: true },
    bands: [bandSchema],
    passMark: Number,
    status: { type: String, enum: ["draft", "active", "archived"], default: "draft" },
    family: { type: ObjectId, default: () => new mongoose.Types.ObjectId() },
    version: { type: Number, default: 1 },
    createdBy: { type: ObjectId, ref: "User" },
    updatedBy: { type: ObjectId, ref: "User" },
    activatedBy: { type: ObjectId, ref: "User" },
    activatedAt: Date,
  },
  { timestamps: true }
);

export default mongoose.model("AssessmentConfig", schema);
