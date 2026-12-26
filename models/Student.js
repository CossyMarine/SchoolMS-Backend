// models/Student.js
import mongoose from "mongoose";
import { assertDormPlace } from "../utils/dormAllocation.js";

const identifiersSchema = new mongoose.Schema(
  {
    upi: String, // only as officially issued — never generated here
    legacyNemisNo: String,
    registrationStatus: { type: String, enum: ["pending", "registered", "unavailable"], default: "pending" },
    verificationStatus: { type: String, enum: ["unverified", "verified"], default: "unverified" },
    verifiedAt: Date,
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    birthCertEntryNo: String,
    birthCertSerialNo: String,
    assessmentNo: String,
    kpseaNo: String,
    kjseaNo: String,
  },
  { _id: false }
);

const previousSchoolSchema = new mongoose.Schema(
  {
    category: { type: String, enum: ["new", "transfer"], default: "new" },
    name: String,
    code: String,
    location: String,
    lastClass: String,
    lastYear: String,
    transferDate: Date,
    transferLetterNo: String,
    assessmentNotes: String,
  },
  { _id: false }
);

const studentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, // optional — only if student has own login
    admissionNumber: { type: String, required: true, unique: true, trim: true },
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    dateOfBirth: Date,
    gender: { type: String, enum: ["male", "female"] },

    class: { type: mongoose.Schema.Types.ObjectId, ref: "Class", required: true },
    stream: { type: String, trim: true },

    action: { type: String, enum: ["enrolled", "promoted", "repeated", "transferred", "graduated"] },

    boardingStatus: { type: String, enum: ["day", "boarder"] },
    dorm: { type: mongoose.Schema.Types.ObjectId, ref: "Dorm", default: null },
    displayRole: { type: String, trim: true, default: "" },

    guardians: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        name: String,
        relationship: String,
        phone: String,
        email: String,
        isPrimaryContact: { type: Boolean, default: false },
      },
    ],

    officialIdentifiers: { type: identifiersSchema, select: false },
    previousSchool: { type: previousSchoolSchema, select: false },

    photoUrl: String, // Cloudinary

    status: {
      type: String,
      enum: ["active", "transferred", "graduated", "suspended", "archived"],
      default: "active",
    },

    admissionDate: { type: Date, default: Date.now },
    enrolledAcademicYear: String,
    admissionYearOverridden: { type: Boolean, default: false },

    classHistory: [
      {
        class: { type: mongoose.Schema.Types.ObjectId, ref: "Class" },
        stream: String,
        academicYear: String,
        action: { type: String, enum: ["enrolled", "promoted", "repeated", "transferred"] },
        date: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

// every save that changes the dorm is checked for gender, class and free beds
studentSchema.pre("save", async function () {
  if (!this.isModified("dorm")) return;
  if (!this.dorm) {
    if (!this.isModified("boardingStatus")) this.boardingStatus = "day";
    return;
  }
  this.boardingStatus = "boarder";
  await assertDormPlace(this.dorm, this);
});

studentSchema.index({ class: 1, stream: 1 });
studentSchema.index({ dorm: 1 });
studentSchema.index({ dateOfBirth: 1 });

// no two learners may share an official identifier (blank values are ignored)
for (const key of ["upi", "birthCertEntryNo", "assessmentNo", "kpseaNo", "kjseaNo"]) {
  const path = `officialIdentifiers.${key}`;
  studentSchema.index({ [path]: 1 }, { unique: true, partialFilterExpression: { [path]: { $type: "string" } } });
}

export default mongoose.model("Student", studentSchema);
