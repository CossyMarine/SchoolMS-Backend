// models/Book.js
import mongoose from "mongoose";

const bookSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    author: { type: String, trim: true },
    isbn: { type: String, trim: true },
    bookNumber: { type: String, required: true, unique: true, trim: true }, // catalogue tag, e.g. "LIB-0042"
    category: { type: String, trim: true },
    totalCopies: { type: Number, default: 1, min: 0 },
    availableCopies: { type: Number, default: 1, min: 0 },
    status: { type: String, enum: ["active", "lost", "damaged", "retired"], default: "active" },
    coverImageUrl: String, // Cloudinary
  },
  { timestamps: true }
);

// Powers GET /api/library/books?search=
bookSchema.index({ title: "text", author: "text" });
bookSchema.index({ status: 1, category: 1 });

export default mongoose.model("Book", bookSchema);
