// models/FeeInvoice.js — one invoice per student per term
import mongoose from "mongoose";
import { applyCover } from "../utils/sponsorCover.js";

const lineItemSchema = new mongoose.Schema(
  {
    feeTypeId: { type: mongoose.Schema.Types.ObjectId, required: true }, // FeeStructure._id (older lines: School.feeTypes._id)
    name: { type: String, required: true }, // snapshot at billing time — survives renames
    kind: { type: String, enum: ["fee", "extra", "arrears"], default: "fee" },
    amountExpected: { type: Number, required: true },
    amountPaid: { type: Number, default: 0 },
    sponsored: { type: Number, default: 0 }, // school-covered share, already taken off amountExpected
    // snapshot of the fee's breakdown for this term, e.g. Tuition 9,000 + Meals 3,000
    components: [{ name: String, amount: Number, _id: false }],
  },
  { _id: true }
);

const feeInvoiceSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true },
    academicYear: { type: String, required: true },
    term: { type: String, required: true },
    lineItems: [lineItemSchema],

    totalExpected: { type: Number, default: 0 },
    totalPaid: { type: Number, default: 0 },
    balance: { type: Number, default: 0 },

    status: { type: String, enum: ["open", "cleared"], default: "open" },
  },
  { timestamps: true }
);

feeInvoiceSchema.index({ student: 1, academicYear: 1, term: 1 }, { unique: true });
feeInvoiceSchema.index({ academicYear: 1, term: 1 });
feeInvoiceSchema.index({ "lineItems.feeTypeId": 1 });

feeInvoiceSchema.methods.recalculate = function () {
  this.totalExpected = this.lineItems.reduce((sum, li) => sum + li.amountExpected, 0);
  this.totalPaid = this.lineItems.reduce((sum, li) => sum + li.amountPaid, 0);
  this.balance = this.totalExpected - this.totalPaid;
  this.status = this.balance <= 0 ? "cleared" : "open";
};

// School (internal) sponsorship applies itself every time an invoice is saved
feeInvoiceSchema.pre("save", async function () {
  const sp = await mongoose.model("Sponsorship")
    .findOne({ student: this.student, type: "internal" }).session(this.$session()).lean();
  if (!sp && !this.lineItems.some((li) => li.sponsored)) return;
  applyCover(this, sp);
  this.recalculate();
});

export default mongoose.model("FeeInvoice", feeInvoiceSchema);
