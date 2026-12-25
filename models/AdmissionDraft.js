// models/AdmissionDraft.js — unfinished admission forms, removed after they expire
import mongoose from "mongoose";

const admissionDraftSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    label: String,
    data: mongoose.Schema.Types.Mixed,
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

admissionDraftSchema.index({ owner: 1, updatedAt: -1 });
admissionDraftSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("AdmissionDraft", admissionDraftSchema);
