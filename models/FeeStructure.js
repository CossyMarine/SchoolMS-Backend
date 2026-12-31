// models/FeeStructure.js — a fee is set ONCE here. Deleting only hides it (status "deleted"), so past records stay.
import mongoose from "mongoose";

const { Schema } = mongoose;
const MAX = 10_000_000;
const whole = { validator: Number.isInteger, message: "Amounts must be whole shillings" };
const money = () => ({ type: Number, required: true, min: 0, max: MAX, validate: whole });

const historySchema = new Schema(
  {
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: "User" },
    byName: String,
    action: { type: String, required: true }, // created | edited | disabled | enabled
    note: String,
    changes: [{ field: String, from: String, to: String, _id: false }],
  },
  { _id: false }
);

const feeSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },
    nameKey: String, // lower-cased name, for the uniqueness check
    scope: String, // "default" or the academic year — same name allowed in different scopes
    code: { type: String, trim: true, uppercase: true, maxlength: 8 },

    // core = normal school fee · extra = remedial, RIM papers, tour, transport…
    category: { type: String, enum: ["core", "extra"], required: true },
    // term  = a different amount per term (e.g. 21,000 / 12,000 / 7,000)
    // month = monthly rate, billed each term as rate × months in the term
    // year  = one amount a year, billed in billTerm (first term if empty)
    frequency: { type: String, enum: ["term", "month", "year"], default: "term" },
    termAmounts: [{ termName: { type: String, required: true }, amount: money(), _id: false }],
    amount: { type: Number, default: 0, min: 0, max: MAX, validate: whole },
    billTerm: String,

    // optional breakdown of the fee (weights must add up to the fee's total)
    components: [{ name: { type: String, required: true, trim: true, maxlength: 40 }, amount: money(), _id: false }],

    classes: [{ type: Schema.Types.ObjectId, ref: "Class" }], // [] = every class
    // rule for who is billed (see utils/audience.js); applies to future students too
    audience: {
      mode: { type: String, enum: ["all", "except", "only"], default: "all" },
      classes: [{ type: Schema.Types.ObjectId, ref: "Class" }],
      students: [{ type: Schema.Types.ObjectId, ref: "Student" }],
      boarding: { type: String, enum: ["", "boarder", "day"], default: "" },
      sponsorship: [String],
    },
    optional: { type: Boolean, default: false }, // extras only: charged only to students who opted in
    addToFees: { type: Boolean, default: false }, // extras only: false = own balance, never fee arrears
    isDefault: { type: Boolean, default: true }, // true = keeps billing every year, survives rollover
    academicYear: String, // set only when isDefault is false

    startsAt: { academicYear: String, term: String },
    status: { type: String, enum: ["active", "disabled", "deleted"], default: "active" },
    disabledReason: String,

    history: [historySchema],
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

feeSchema.pre("validate", function () {
  this.nameKey = String(this.name || "").trim().toLowerCase();
  if (this.status === "deleted") this.nameKey += `#${this._id}`; // frees the name for a new fee
  this.scope = this.isDefault ? "default" : this.academicYear || "";
});
feeSchema.index({ nameKey: 1, scope: 1 }, { unique: true });
feeSchema.index({ status: 1 });

export default mongoose.model("FeeStructure", feeSchema);
