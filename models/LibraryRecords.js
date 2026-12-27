import mongoose from "mongoose";
const ref = (r) => ({ type: mongoose.Schema.Types.ObjectId, ref: r });
const model = (name, fields) =>
  mongoose.model(name, new mongoose.Schema(fields, { timestamps: true }));

export const StockBatch = model("StockBatch", {
  book: ref("Book"), source: String, supplier: String, reference: String,
  packs: [{ _id: false, name: String, qty: Number, unitQty: Number }],
  freeCopies: Number, copies: Number, unitPrice: Number,
  discountPct: Number, discountAmt: Number, gross: Number, total: Number,
  codes: [String], receivedBy: ref("User"), note: String,
});

export const LibraryCharge = model("LibraryCharge", {
  borrowerType: { type: String, enum: ["student", "teacher"], required: true },
  borrower: { type: mongoose.Schema.Types.ObjectId, required: true },
  issue: ref("BookIssue"), copyCode: String, bookTitle: String,
  reason: { type: String, enum: ["lost", "damaged", "overdue", "stolen", "other"], required: true },
  amount: { type: Number, required: true, min: 1 },
  paid: { type: Number, default: 0 },
  status: { type: String, enum: ["unpaid", "partial", "paid", "waived"], default: "unpaid" },
  payments: [{ _id: false, amount: Number, method: String, reference: String, by: ref("User"), at: Date }],
  waivedReason: String, note: String, createdBy: ref("User"),
});

export const LibraryExpense = model("LibraryExpense", {
  category: { type: String, required: true }, // repair, binding, labels...
  amount: { type: Number, required: true, min: 0 },
  date: { type: Date, default: Date.now },
  description: String, reference: String, recordedBy: ref("User"),
});
