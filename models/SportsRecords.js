import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;
const ref = (r) => ({ type: ObjectId, ref: r });
const count = { type: Number, default: 0, min: 0 };
const borrower = {
  borrowerType: { type: String, enum: ["student", "teacher"], required: true },
  borrower: { type: ObjectId, required: true },
  borrowerName: String,
};
const make = (name, fields, setup) => {
  const schema = new mongoose.Schema(fields, { timestamps: true });
  setup?.(schema);
  return mongoose.model(name, schema);
};

export const SportItem = make("SportItem", {
  name: { type: String, required: true, trim: true },
  nameKey: { type: String, required: true },
  size: { type: String, trim: true, default: "" },
  category: { type: String, trim: true, default: "General" },
  unit: { type: String, default: "piece" }, // piece, pair, set
  packs: [{ _id: false, name: String, size: Number }], // 1 bag = 10 balls
  imageUrl: String,
  imagePublicId: String,
  lowLevel: count,
  lastCost: count,        // latest price paid per unit
  fineAmount: count,      // KSh per lost or damaged unit
  replacementQty: count,  // units that replace one lost unit; 0 = cash only
  inStore: count,
  issuedOut: count,
  damaged: count,
}, (s) => s.index({ nameKey: 1, size: 1 }, { unique: true }));

// stock ledger: rows are only ever added
export const SportMove = make("SportMove", {
  item: ref("SportItem"), itemName: String,
  type: { type: String, enum: ["received", "issued", "returned", "damaged", "lost",
    "replaced", "repaired", "written_off", "transferred", "reversal"] },
  qty: Number,
  balance: { inStore: Number, issuedOut: Number, damaged: Number },
  issue: ref("SportIssue"), charge: ref("SportCharge"),
  person: String, note: String, by: ref("User"), byName: String,
  reverses: ref("SportMove"),
  // deliveries only
  batch: ObjectId,
  origin: { type: String, enum: ["bought", "government", "donation", "opening"] },
  supplier: String,
  cost: Number,     // paid, after discount
  discount: Number,
  date: String,     // YYYY-MM-DD
}, (s) => {
  s.index({ item: 1, createdAt: -1 });
  s.index({ issue: 1 });
  s.index({ batch: 1 });
  // a row can only be reversed once
  s.index({ reverses: 1 }, { unique: true, partialFilterExpression: { reverses: { $type: "objectId" } } });
});

export const SportIssue = make("SportIssue", {
  ...borrower,
  item: ref("SportItem"), itemName: String,
  qty: { type: Number, required: true, min: 1 },
  returned: count, damaged: count, lost: count, transferred: count,
  fineAmount: count, replacementQty: count, // rates at the time of issue
  dueDate: { type: Date, required: true },
  status: { type: String, enum: ["open", "closed"], default: "open" },
  parent: ref("SportIssue"), // set when a coach passed items to a learner
  issuedBy: ref("User"), note: String,
}, (s) => s.index({ borrowerType: 1, borrower: 1, status: 1 }));

export const SportCharge = make("SportCharge", {
  ...borrower,
  issue: ref("SportIssue"), item: ref("SportItem"), itemName: String,
  reason: { type: String, enum: ["lost", "damaged"], required: true },
  units: Number,
  amount: { type: Number, required: true, min: 0 },
  replaceQty: count,
  balance: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ["open", "partial", "settled", "waived", "void"], default: "open" },
  entries: [{
    kind: { type: String, enum: ["cash", "replacement", "waiver"] },
    value: Number, qty: Number, method: String, reference: String, reason: String,
    by: ref("User"), byName: String, at: Date,
    reversedAt: Date, reversedBy: ref("User"), reverseReason: String,
  }],
  createdBy: ref("User"),
}, (s) => s.index({ borrowerType: 1, borrower: 1 }));

export const SportFixture = make("SportFixture", {
  sport: { type: String, required: true, trim: true },
  opponent: { type: String, required: true, trim: true },
  date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  venue: { type: String, trim: true },
  outcome: { type: String, trim: true, default: "" },
  status: { type: String, enum: ["scheduled", "cancelled"], default: "scheduled" },
  postToEvents: { type: Boolean, default: false },
  event: ref("Event"),
  budget: {
    status: { type: String, enum: ["none", "pending", "approved", "rejected"], default: "none" },
    estimate: Number, approved: Number, note: String, reason: String,
    requestedBy: ref("User"), decidedBy: ref("User"), decidedAt: Date,
    spent: [{ amount: Number, description: String, reference: String, by: ref("User"), at: Date }],
  },
  createdBy: ref("User"),
}, (s) => s.index({ date: -1 }));

export const SportAward = make("SportAward", {
  student: ref("Student"), studentName: String,
  discipline: { type: String, required: true, trim: true },
  award: { type: String, trim: true, default: "Trialist" },
  createdBy: ref("User"),
});
