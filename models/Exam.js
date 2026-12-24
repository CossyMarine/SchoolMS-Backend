import mongoose from "mongoose";
import ResultRule, { ruleFor } from "./ResultRule.js";
import OfficialProfile from "./OfficialProfile.js";

const { ObjectId, Mixed } = mongoose.Schema.Types;

const componentSchema = new mongoose.Schema({
  name: { type: String, required: true },
  weight: { type: Number, required: true },
  maxScore: { type: Number, default: 100 },
  usesPapers: { type: Boolean, default: false },
});

const sittingSchema = new mongoose.Schema({
  classes: [{ type: ObjectId, ref: "Class" }],
  stream: { type: String, default: "" }, // blank = all streams
  subject: { type: ObjectId, ref: "Subject", required: true },
  subjectName: String,
  paperId: String,
  paperName: String,
  date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  start: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
  duration: { type: Number, required: true, min: 5, max: 600 }, // minutes
  venue: { type: String, trim: true, default: "" },
  invigilator: { type: ObjectId, ref: "Teacher" },
});

const examSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    academicYear: { type: String, required: true },
    term: { type: String, required: true },
    classes: [{ type: ObjectId, ref: "Class", required: true }],
    components: [componentSchema],
    subjects: [{ _id: false, class: String, subject: String, subjectName: String, optional: Boolean }],
    schedule: [sittingSchema],
    paperSetups: [Mixed],
    gradings: [Mixed],
    resultRules: [Mixed], // frozen at approval
    officialProfiles: [Mixed], // frozen at approval
    status: { type: String, enum: ["draft", "open", "approved"], default: "draft" },
    approvedBy: { type: ObjectId, ref: "User" },
    approvedAt: Date,
  },
  { timestamps: true }
);

// editing an exam rebuilds its components, so carry the paper link over by name
examSchema.post("init", (doc) => {
  doc.$locals.paperComponent = doc.components?.find((c) => c.usesPapers)?.name;
});
examSchema.pre("save", function () {
  const name = this.$locals.paperComponent;
  if (!name || this.components.some((c) => c.usesPapers)) return;
  const match = this.components.find((c) => c.name === name);
  if (match) match.usesPapers = true;
});

// freeze the rules on approval, and clear subject positions where they are off
examSchema.pre("save", async function () {
  if (!this.isModified("status") || this.status !== "approved") return;
  const [rules, profiles] = await Promise.all([
    ResultRule.find({ academicYear: this.academicYear }).lean(),
    OfficialProfile.find({ academicYear: this.academicYear, active: true }).lean(),
  ]);
  this.resultRules = rules.map((r) => ({ ...r, class: r.class ? String(r.class) : null }));
  this.officialProfiles = profiles.map((p) => ({ ...p, classes: p.classes.map(String) }));
  for (const classId of this.classes) {
    if (ruleFor(rules, classId).subjectPosition === false) {
      await mongoose.model("Result").updateMany({ exam: this._id, class: classId }, { $unset: { classPosition: 1 } });
    }
  }
});

export default mongoose.model("Exam", examSchema);
