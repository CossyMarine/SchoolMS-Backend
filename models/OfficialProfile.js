import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const schema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    authority: { type: String, default: "KNEC", trim: true },
    source: { type: String, required: true, trim: true }, // circular or document reference
    academicYear: { type: String, required: true },
    classes: [{ type: ObjectId, ref: "Class" }],
    bands: {
      type: [{ _id: false, min: { type: Number, required: true, min: 0, max: 100 }, grade: { type: String, required: true }, descriptor: String, points: Number }],
      validate: [(v) => v.length >= 2 && v.some((b) => b.min === 0), "Add at least two bands, one starting at 0"],
    },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

export default mongoose.model("OfficialProfile", schema);
