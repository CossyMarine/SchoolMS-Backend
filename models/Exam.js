import mongoose from "mongoose";
import ResultRule from "./ResultRule.js";
import OfficialProfile from "./OfficialProfile.js";
import { attachOverallPolicies } from "../utils/overall.js";

const { ObjectId, Mixed } = mongoose.Schema.Types;

const componentSchema = new mongoose.Schema({
  name: { type: String, required: true },
  weight: { type: Number, required: true },
  maxScore: { type: Number, default: 100 },
  usesPapers: { type: Boolean, default: false },
});

const sittingSchema = new mongoose.Schema({
  classes: [{ type: ObjectId, ref: "Class" }],
  stream: { type: String, default: "" },
  subject: { type: ObjectId, ref: "Subject", required: true },
  subjectName: String,
  paperId: String,
  paperName: String,
  date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  start: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
  duration: { type: Number, required: true, min: 5, max: 600 },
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
    revision: { type: Number, default: 1 },
    approvedBy: { type: ObjectId, ref: "User" },
    approvedAt: Date,
  },
  { timestamps: true }
);

examSchema.post("init", (doc) => {
  doc.$locals.paperComponent = doc.components?.find((c) => c.usesPapers)?.name;
});
examSchema.pre("save", function () {
  const name = this.$locals.paperComponent;
  if (!name || this.components.some((c) => c.usesPapers)) return;
  const match = this.components.find((c) => c.name === name);
  if (match) match.usesPapers = true;
});

// deactivated papers never reach a new exam
examSchema.pre("save", function () {
  if (!(this.isNew || this.isModified("paperSetups"))) return;
  this.paperSetups = this.paperSetups.map((s) => ({ ...s, papers: s.papers.filter((p) => p.active !== false) }));
});

examSchema.pre("save", async function () {
  if (!this.isModified("status") || this.status !== "approved") return;
  const [rules, profiles] = await Promise.all([
    ResultRule.find({ academicYear: this.academicYear }).lean(),
    OfficialProfile.find({ academicYear: this.academicYear, active: true }).lean(),
  ]);
  const full = await attachOverallPolicies(rules, this.academicYear);
  this.resultRules = full.map((r) => ({ ...r, class: r.class ? String(r.class) : null }));
  this.officialProfiles = profiles.map((p) => ({ ...p, classes: p.classes.map(String) }));
});

export default mongoose.model("Exam", examSchema);
