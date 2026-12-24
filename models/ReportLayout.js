import mongoose from "mongoose";

const flag = { type: Boolean, default: true };

const schema = new mongoose.Schema(
  {
    class: { type: mongoose.Schema.Types.ObjectId, ref: "Class", default: null, unique: true },
    title: { type: String, default: "STUDENT REPORT CARD", maxlength: 80 },
    logo: { type: String, default: "", maxlength: 90000, match: /^$|^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/ },
    color: { type: String, default: "#f97316", match: /^#[0-9a-fA-F]{6}$/ },
    footer: { type: String, default: "", maxlength: 300 },
    signatures: { type: [String], default: ["Class teacher", "Principal", "Date"] },
    showPositions: flag,
    showPapers: flag,
    showClassAverage: flag,
    showPoints: flag,
    showComments: flag,
  },
  { timestamps: true }
);

export default mongoose.model("ReportLayout", schema);
