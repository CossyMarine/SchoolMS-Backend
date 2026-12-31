// models/FeeInvoice.js — one invoice per student per term
import mongoose from "mongoose";
import { applyCover, pickRecord, cmpPeriod } from "../utils/sponsorCover.js";

// What happened before the system was used. History only: just `balance` is billed.
const openingSchema = new mongoose.Schema(
  {
    billed: Number,
    paid: Number,
    balance: Number,
    at: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    byName: String,
  },
  { _id: false }
);

const lineItemSchema = new mongoose.Schema(
  {
    feeTypeId: { type: mongoose.Schema.Types.ObjectId, required: true }, // FeeStructure._id (older lines: School.feeTypes._id)
    name: { type: String, required: true }, // snapshot at billing time — survives renames
    kind: { type: String, enum: ["fee", "extra", "arrears"], default: "fee" },
    separate: { type: Boolean, default: false }, // extra charge kept off the fee balance
    opening: openingSchema, // arrears lines brought in from before the system
    amountExpected: { type: Number, required: true },
    amountPaid: { type: Number, default: 0 },
    sponsored: { type: Number, default: 0 }, // school-covered share, already taken off amountExpected
    sponsorshipId: { type: mongoose.Schema.Types.ObjectId, ref: "Sponsorship" },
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

    // totals cover every line, separate extras included
    totalExpected: { type: Number, default: 0 },
    totalPaid: { type: Number, default: 0 },
    balance: { type: Number, default: 0 },

    sponsorCarry: { sponsorshipId: mongoose.Schema.Types.ObjectId, amount: Number },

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
  const session = this.$session();
  const records = await mongoose.model("Sponsorship")
    .find({ student: this.student, type: "internal" })
    .sort({ createdAt: -1 }).session(session).lean();
  if (!records.length && !this.lineItems.some((li) => li.sponsored)) return;

  const sp = pickRecord(records, this);
  let capLeft = Infinity;
  let carryIn = 0;
  if (sp && (sp.totalCap || sp.cover === "fixed")) {
    const others = await this.constructor
      .find({ student: this.student, _id: { $ne: this._id } }).session(session).lean();
    const mine = (id) => String(id) === String(sp._id);
    if (sp.totalCap) {
      const used = others.flatMap((i) => i.lineItems)
        .filter((li) => mine(li.sponsorshipId))
        .reduce((t, li) => t + li.sponsored, 0);
      capLeft = Math.max(0, sp.totalCap - used);
    }
    const prev = others
      .filter((i) => cmpPeriod(i, this) < 0 && mine(i.sponsorCarry?.sponsorshipId))
      .sort(cmpPeriod).pop();
    carryIn = prev?.sponsorCarry.amount || 0;
  }
  applyCover(this, sp, { capLeft, carryIn });
  this.recalculate();
});

export default mongoose.model("FeeInvoice", feeInvoiceSchema);
