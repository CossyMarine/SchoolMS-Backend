// models/BookIssue.js — tracks a single copy's journey out and back
import mongoose from "mongoose";

const bookIssueSchema = new mongoose.Schema(
  {
    book: { type: mongoose.Schema.Types.ObjectId, ref: "Book", required: true },

    borrowerType: { type: String, enum: ["student", "teacher"], required: true },
    borrower: { type: mongoose.Schema.Types.ObjectId, required: true, refPath: "borrowerModel" },
    // Real stored field (not a virtual) so populate("borrower") works reliably,
    // including on lean queries. Filled automatically from borrowerType below.
    borrowerModel: { type: String, enum: ["Student", "Teacher"] },

    // Class-wide issue: copies handed out together share one batch id
    batchId: String,

    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    issuedDate: { type: Date, default: Date.now },
    dueDate: { type: Date, required: true },
    returnedDate: Date,

    status: { type: String, enum: ["issued", "returned", "lost", "damaged"], default: "issued" },
    condition: { type: String, enum: ["good", "damaged", "lost"], default: "good" }, // condition at return
    fineAmount: { type: Number, default: 0, min: 0 },
    notes: String,
  },
  { timestamps: true }
);

// Keeps borrowerModel in sync with borrowerType (also runs for insertMany)
bookIssueSchema.pre("validate", function (next) {
  this.borrowerModel = this.borrowerType === "teacher" ? "Teacher" : "Student";
  next();
});

bookIssueSchema.index({ borrowerType: 1, borrower: 1, status: 1 });
bookIssueSchema.index({ status: 1, dueDate: 1 });
bookIssueSchema.index({ book: 1, status: 1 });

export default mongoose.model("BookIssue", bookIssueSchema);
