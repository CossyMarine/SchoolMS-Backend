import mongoose from "mongoose";
const ref = (r) => ({ type: mongoose.Schema.Types.ObjectId, ref: r });

const schema = new mongoose.Schema({
  book: { ...ref("Book"), required: true },
  copy: ref("BookCopy"),
  copyCode: String,
  borrowerType: { type: String, enum: ["student", "teacher"], required: true },
  borrower: { type: mongoose.Schema.Types.ObjectId, required: true, refPath: "borrowerModel" },
  borrowerModel: { type: String, enum: ["Student", "Teacher"] },
  batchId: String,
  issuedBy: { ...ref("User"), required: true },
  issuedDate: { type: Date, default: Date.now },
  dueDate: { type: Date, required: true },
  renewals: [{ _id: false, from: Date, to: Date, by: ref("User"), at: Date }],
  returnedDate: Date,
  receivedBy: ref("User"),
  status: { type: String, enum: ["issued", "returned", "lost", "damaged", "stolen"], default: "issued" },
  condition: { type: String, enum: ["good", "damaged", "lost", "stolen"], default: "good" },
  fineAmount: { type: Number, default: 0, min: 0 },
  notes: String,
}, { timestamps: true });

schema.pre("validate", function (next) {
  this.borrowerModel = this.borrowerType === "teacher" ? "Teacher" : "Student";
  next();
});
schema.index({ borrowerType: 1, borrower: 1, status: 1 });
schema.index({ status: 1, dueDate: 1 });
schema.index({ copy: 1 }, { unique: true,
  partialFilterExpression: { status: "issued", copy: { $exists: true } } });

export default mongoose.model("BookIssue", schema);
