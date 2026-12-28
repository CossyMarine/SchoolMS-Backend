// models/GateRecords.js
import mongoose from "mongoose";
import { deskBus } from "../utils/deskKit.js";

const { Schema, model } = mongoose;
const userRef = { type: Schema.Types.ObjectId, ref: "User" };
const studentRef = { type: Schema.Types.ObjectId, ref: "Student" };

export const MODES = ["Normal day", "Opening day", "Open day", "Closing day"];

const settingsSchema = new Schema(
  {
    key: { type: String, default: "gate", unique: true },
    mode: { type: String, enum: MODES, default: "Open day" },
    late: { type: String, default: "08:00" },
  },
  { timestamps: true }
);

// gate-only details about a learner
const gateStudentSchema = new Schema(
  {
    student: { ...studentRef, required: true, unique: true },
    pick: { type: String, default: "" },
    hidden: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const logSchema = new Schema({
  student: { ...studentRef, required: true },
  adm: String,
  name: String,
  dir: { type: String, enum: ["in", "out"], required: true },
  at: { type: Date, default: Date.now },
  by: userRef,
  byName: String,
  mode: String,
  late: Boolean,
  reason: String,
  approver: String,
  back: String,
  collector: String,
  carried: String,
  flag: String,
  found: String,
  action: String,
  witness: String,
  undoneAt: Date,
  undoneBy: userRef,
  undoReason: String,
});
logSchema.index({ student: 1, at: -1 });
logSchema.index({ at: -1 });

const visitorSchema = new Schema({
  name: { type: String, required: true },
  phone: { type: String, required: true },
  idNumber: String,
  student: studentRef,
  adm: String,
  studentName: String,
  host: String,
  vehicle: String,
  tag: { type: String, required: true },
  inAt: { type: Date, default: Date.now },
  outAt: Date,
  inside: { type: Boolean, default: true },
  by: userRef,
  byName: String,
  undoneAt: Date,
  undoneBy: userRef,
  undoReason: String,
});
// one tag and one phone inside at a time
visitorSchema.index({ tag: 1 }, { unique: true, partialFilterExpression: { inside: true } });
visitorSchema.index({ phone: 1 }, { unique: true, partialFilterExpression: { inside: true } });
visitorSchema.index({ inAt: -1 });

// tell the secretary's live feed about each new sign-in
visitorSchema.pre("save", function () { this.$locals.fresh = this.isNew; });
visitorSchema.post("save", (doc) => {
  if (doc.$locals.fresh) deskBus.emit("visitor", doc);
});

const noteSchema = new Schema(
  { text: { type: String, required: true }, by: userRef, byName: String },
  { timestamps: true }
);

export const GateSettings = model("GateSettings", settingsSchema);
export const GateStudent = model("GateStudent", gateStudentSchema);
export const GateLog = model("GateLog", logSchema);
export const GateVisitor = model("GateVisitor", visitorSchema);
export const GateNote = model("GateNote", noteSchema);
