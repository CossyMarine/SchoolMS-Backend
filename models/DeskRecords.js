import mongoose from "mongoose";

const { Schema, model } = mongoose;
const userRef = { type: Schema.Types.ObjectId, ref: "User" };
const str = { type: String, default: "" };

const record = new Schema({
  kind: { type: String, required: true },
  name: { type: String, required: true },
  phone: str, person: str, details: str, response: str, date: str, time: str,
  timeOut: str, direction: str, recipient: str, refNo: str, status: str,
  gateVisitor: { type: Schema.Types.ObjectId, ref: "GateVisitor" },
  voidAt: { type: Date, default: null }, voidReason: str,
  by: userRef, byName: String,
}, { timestamps: true });
record.index({ kind: 1, createdAt: -1 });

// gate visitors the secretary has already used or dismissed
const seen = new Schema({
  visitor: { type: Schema.Types.ObjectId, ref: "GateVisitor", required: true, unique: true },
  action: String, by: userRef,
}, { timestamps: true });

const document = new Schema({
  area: { type: String, required: true },
  title: { type: String, required: true },
  category: str, html: str, refNo: str,
  paper: { type: String, enum: ["A4", "Letter", "A5"], default: "A4" },
  orient: { type: String, enum: ["Portrait", "Landscape"], default: "Portrait" },
  margin: { type: String, enum: ["Narrow", "Normal", "Wide"], default: "Normal" },
  status: { type: String, enum: ["Draft", "Final", "Archived"], default: "Draft" },
  versions: [{ _id: false, at: Date, byName: String, html: String }],
  by: userRef, byName: String,
}, { timestamps: true, optimisticConcurrency: true });
document.index({ area: 1, updatedAt: -1 });

const template = new Schema({
  area: { type: String, required: true },
  name: { type: String, required: true },
  category: str, html: str, by: userRef,
}, { timestamps: true });
template.index({ area: 1, name: 1 }, { unique: true });

// letterhead extras only: name, logo, motto and contacts come from School
const profile = new Schema({
  area: { type: String, required: true, unique: true },
  footer: str, signatory: str, signatoryTitle: str,
});

export const DeskRecord = model("DeskRecord", record);
export const DeskSeen = model("DeskSeen", seen);
export const StudioDocument = model("StudioDocument", document);
export const StudioTemplate = model("StudioTemplate", template);
export const StudioProfile = model("StudioProfile", profile);
