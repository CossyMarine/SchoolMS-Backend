import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const paperSchema = new mongoose.Schema({
  name: String,
  type: { type: String, default: "Theory" }, // free text, so schools can add their own
  maxScore: Number,
  weight: Number,
  required: { type: Boolean, default: true },
});

const schema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["papers", "grading"], required: true },
    name: { type: String, required: true, trim: true },
    academicYear: String,
    classes: [{ type: ObjectId, ref: "Class" }], // grading: empty = all classes
    subject: { type: ObjectId, ref: "Subject" }, // papers only
    method: { type: String, enum: ["total", "weighted", "bestOf"], default: "weighted" },
    bestOf: Number,
    papers: [paperSchema],
    bands: [{ min: Number, grade: String, descriptor: String, points: Number }],
    passMark: Number,
    status: { type: String, enum: ["draft", "active", "archived"], default: "draft" },
    family: { type: ObjectId, default: () => new mongoose.Types.ObjectId() }, // links versions
    version: { type: Number, default: 1 },
  },
  { timestamps: true }
);

export default mongoose.model("AssessmentConfig", schema);
