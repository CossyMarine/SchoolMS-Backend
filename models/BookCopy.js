import mongoose from "mongoose";
const ref = (r) => ({ type: mongoose.Schema.Types.ObjectId, ref: r });

const schema = new mongoose.Schema({
  book: { ...ref("Book"), required: true },
  number: { type: Number, required: true },
  code: { type: String, required: true, unique: true },
  status: { type: String, default: "available",
    enum: ["available", "issued", "damaged", "repair", "lost", "stolen", "retired"] },
  condition: { type: String, enum: ["new", "good", "fair", "poor", "damaged"], default: "good" },
  batch: ref("StockBatch"),
  cost: { type: Number, default: 0 },
}, { timestamps: true });

schema.index({ book: 1, status: 1, number: 1 });
export default mongoose.model("BookCopy", schema);
