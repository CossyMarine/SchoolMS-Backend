// models/Payment.js
import mongoose from "mongoose";
import { appendBlock } from "./LedgerBlock.js";

const { Schema } = mongoose;

const allocationSchema = new Schema(
  {
    invoice: { type: Schema.Types.ObjectId, ref: "FeeInvoice", required: true },
    lineItemId: { type: Schema.Types.ObjectId },
    amount: { type: Number, required: true },
  },
  { _id: false }
);

// every time carried-forward money is used on a later bill
const creditLogSchema = new Schema(
  {
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: "User" },
    byName: String,
    invoice: { type: Schema.Types.ObjectId, ref: "FeeInvoice" },
    academicYear: String,
    term: String,
    item: String,
    amount: { type: Number, required: true },
  },
  { _id: false }
);

const paymentSchema = new Schema(
  {
    receiptNumber: { type: String, required: true, unique: true },
    student: { type: Schema.Types.ObjectId, ref: "Student", required: true },
    amount: { type: Number, required: true },
    method: { type: String, enum: ["mpesa", "cash", "bank", "cheque", "other", "sponsor", "bursary", "scholarship"], required: true },
    bursarySource: String,
    reference: String,
    sponsor: { type: Schema.Types.ObjectId, ref: "Sponsor" },
    paymentDate: { type: Date, default: Date.now },
    allocations: [allocationSchema], // amount - sum(allocations) = credit still unused
    creditLog: [creditLogSchema],
    requestId: String, // stops a double click recording twice
    recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    status: { type: String, enum: ["completed", "reversed"], default: "completed" },
    reversal: {
      reversedBy: { type: Schema.Types.ObjectId, ref: "User" },
      reversedAt: Date,
      reason: String,
    },
  },
  { timestamps: true }
);

paymentSchema.index({ student: 1, createdAt: -1 });
paymentSchema.index({ paymentDate: -1 });
paymentSchema.index({ requestId: 1 }, { unique: true, sparse: true });

paymentSchema.pre("save", function () {
  this.$locals.wasNew = this.isNew;
  this.$locals.reversedNow = !this.isNew && this.isModified("status") && this.status === "reversed";
});

// only new payments and reversals are chained here; credit use is chained in feeCredit.js
paymentSchema.post("save", async function (doc) {
  if (!doc.$locals.wasNew && !doc.$locals.reversedNow) return;
  await appendBlock({
    action: doc.$locals.reversedNow ? "PAYMENT_REVERSED" : "PAYMENT_RECORDED",
    payload: { paymentId: String(doc._id), receipt: doc.receiptNumber, amount: doc.amount },
    session: doc.$session(),
  });
});

export default mongoose.model("Payment", paymentSchema);
