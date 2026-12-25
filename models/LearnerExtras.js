// models/LearnerExtras.js — sensitive learner data, kept out of the Student document
import mongoose from "mongoose";

const student = { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true };

const medicalSchema = new mongoose.Schema(
  {
    student: { ...student, unique: true },
    conditions: String,
    allergies: String,
    emergencyInstructions: String,
    medication: String,
    restrictions: String,
    emergencyContactName: String,
    emergencyContactPhone: String,
  },
  { timestamps: true }
);

const foreignSchema = new mongoose.Schema(
  {
    student: { ...student, unique: true },
    isForeign: { type: Boolean, default: false },
    countryOfOrigin: String,
    nationality: String,
    documentType: { type: String, enum: ["passport", "alienId", "other"] },
    documentNumber: String,
    permitType: String,
    permitNumber: String,
    permitExpiry: Date,
    embassyContact: String,
    history: [{ changedAt: Date, changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, previous: Object }],
  },
  { timestamps: true }
);
foreignSchema.index(
  { countryOfOrigin: 1, documentType: 1, documentNumber: 1 },
  { unique: true, partialFilterExpression: { documentNumber: { $type: "string" } } }
);

const documentSchema = new mongoose.Schema(
  {
    student,
    kind: {
      type: String,
      required: true,
      enum: ["birth_certificate", "passport", "transfer_letter", "report_card", "assessment", "other"],
    },
    fileName: String,
    publicId: { type: String, required: true },
    format: { type: String, required: true },
    status: { type: String, enum: ["received", "pending", "verified", "rejected"], default: "received" },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reviewedAt: Date,
  },
  { timestamps: true }
);
documentSchema.index({ student: 1 });

export const StudentMedical = mongoose.model("StudentMedical", medicalSchema);
export const StudentForeign = mongoose.model("StudentForeign", foreignSchema);
export const StudentDocument = mongoose.model("StudentDocument", documentSchema);
