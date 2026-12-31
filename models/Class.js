import mongoose from "mongoose";

const streamSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    capacity: { type: Number, default: null },
  },
  { _id: true }
);

const classSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    level: { type: String, required: true, trim: true }, // any level: pre-primary, tvet, 844...
    streams: [streamSchema],
    capacity: { type: Number, default: null },
    room: { type: String, trim: true, default: "" },
    promotesTo: { type: mongoose.Schema.Types.ObjectId, ref: "Class", default: null },
    isGraduating: { type: Boolean, default: false },
    order: { type: Number, default: 0 },
  },
  { timestamps: true }
);

classSchema.index({ level: 1, order: 1 });

export default mongoose.model("Class", classSchema);
