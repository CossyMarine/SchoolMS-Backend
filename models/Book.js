import mongoose from "mongoose";
const money = { type: Number, default: 0, min: 0 };
const count = { type: Number, default: 0, min: 0 };

const schema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  author: { type: String, trim: true },
  isbn: { type: String, trim: true },
  bookNumber: { type: String, required: true, unique: true, trim: true, uppercase: true },
  category: { type: String, trim: true },
  subject: { type: String, trim: true },
  publisher: { type: String, trim: true },
  edition: { type: String, trim: true },
  purchasePrice: money,
  replacementCost: money,
  gradeScope: { type: String, enum: ["classes", "all", "none"], default: "none" },
  classes: [{ type: mongoose.Schema.Types.ObjectId, ref: "Class" }],
  copySeq: count,          // last copy number used
  totalCopies: count,      // cached from BookCopy
  availableCopies: count,
  status: { type: String, enum: ["active", "lost", "damaged", "retired"], default: "active" },
  coverImageUrl: String,
}, { timestamps: true });

export default mongoose.model("Book", schema);
