// models/Payment.js
import mongoose from "mongoose";
import { appendBlock } from "./LedgerBlock.js";

const allocationSchema = new mongoose.Schema(
  {
    invoice: { type: mongoose.Schema.Types.ObjectId, ref: "FeeInvoice", required: true },
    lineItemId: { type: mongoose.Schema.Types.ObjectId },
    amount: { type: Number, required: true },
  },
  { _id: false }
);

const paymentSchema = new mongoose.Schema(
  {
    receiptNumber: { type: String, required: true, unique: true },
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true },
    amount: { type: Number, required: true },
    method: { type: String, enum: ["mpesa", "cash", "bank", "cheque", "other", "sponsor", "bursary", "scholarship"], required: true },
    bursarySource: String, // optional: who the bursary or scholarship is from
    reference: String,
    sponsor: { type: mongoose.Schema.Types.ObjectId, ref: "Sponsor" },
    paymentDate: { type: Date, default: Date.now },
    allocations: [allocationSchema],
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    status: { type: String, enum: ["completed", "reversed"], default: "completed" },
    reversal: {
      reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      reversedAt: Date,
      reason: String,
    },
  },
  { timestamps: true }
);

paymentSchema.index({ student: 1, createdAt: -1 });
paymentSchema.index({ paymentDate: -1 });

// every payment and reversal goes onto the chain
paymentSchema.post("save", async function (doc) {
  await appendBlock({
    action: doc.status === "reversed" ? "PAYMENT_REVERSED" : "PAYMENT_RECORDED",
    payload: { paymentId: String(doc._id), receipt: doc.receiptNumber, amount: doc.amount },
    session: doc.$session(),
  });
});

export default mongoose.model("Payment", paymentSchema);
