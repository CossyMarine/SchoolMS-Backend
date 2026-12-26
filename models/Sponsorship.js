import mongoose from "mongoose";

const period = { academicYear: String, term: String };
const user = { type: mongoose.Schema.Types.ObjectId, ref: "User" };

// One document per version. Never deleted.
const sponsorshipSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true },
    type: { type: String, enum: ["external", "internal"], default: "external" },
    sponsor: { type: mongoose.Schema.Types.ObjectId, ref: "Sponsor" },
    pledgeAmount: { type: Number, min: 1 },
    cover: { type: String, enum: ["full", "percent", "fixed"] },
    value: { type: Number, min: 0 },
    totalCap: { type: Number, min: 1 },
    includeExtras: [{ type: mongoose.Schema.Types.ObjectId, ref: "FeeStructure" }],
    includeArrears: { type: Boolean, default: false },
    startsAt: period,   // first term covered
    endsAt: period,     // last term covered (empty = until the student leaves)
    stoppedAt: period,  // first term NOT covered, after a change/pause/stop
    reason: { type: String, trim: true, maxlength: 300 },
    setBy: user,
    open: { type: Boolean, default: true },
    closedAt: Date,
    closedBy: user,
    closeReason: String,
    closeKind: { type: String, enum: ["replaced", "paused", "stopped", "exit"] },
  },
  { timestamps: true }
);

sponsorshipSchema.index({ sponsor: 1 });
sponsorshipSchema.index({ student: 1, createdAt: -1 });
sponsorshipSchema.index(
  { student: 1 },
  { unique: true, partialFilterExpression: { open: true }, name: "one_open_per_student" }
);

export default mongoose.model("Sponsorship", sponsorshipSchema);
