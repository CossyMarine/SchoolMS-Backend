// controllers/libraryController.js
import mongoose from "mongoose";
import Book from "../models/Book.js";
import BookIssue from "../models/BookIssue.js";
import { logAction } from "../models/AuditLog.js";
import { v4 as uuidv4 } from "uuid";

// true  = damaged copies go back on the shelf
// false = damaged copies stay out of circulation until an admin fixes the count
const DAMAGED_RETURNS_TO_STOCK = true;

const EDITABLE_BOOK_FIELDS = ["title", "author", "isbn", "category", "coverImageUrl", "status"];

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Library request failed", error: err.message });
  }
};

// Teachers keep their name on User, students on themselves — give the UI one shape
const shapeBorrower = (b, type) => {
  if (!b) return null;
  if (type === "teacher") {
    const full = b.user?.fullName || "";
    const [first, ...rest] = full.split(" ");
    return { _id: b._id, firstName: first || "", lastName: rest.join(" "), fullName: full, staffId: b.staffId };
  }
  return {
    _id: b._id,
    firstName: b.firstName,
    lastName: b.lastName,
    fullName: `${b.firstName || ""} ${b.lastName || ""}`.trim(),
    admissionNumber: b.admissionNumber,
  };
};

const populateBorrower = { path: "borrower", populate: { path: "user", select: "fullName" } };

/* ---------------- BOOK CATALOG ---------------- */

// POST /api/library/books
export const addBook = handle(async (req, res) => {
  const { title, author, isbn, bookNumber, category, coverImageUrl } = req.body;
  const copies = req.body.totalCopies === undefined ? 1 : Number(req.body.totalCopies);

  if (!title || !bookNumber) return res.status(400).json({ message: "Title and book number are required" });
  if (!Number.isInteger(copies) || copies < 1) {
    return res.status(400).json({ message: "Total copies must be a whole number of at least 1" });
  }

  try {
    const book = await Book.create({
      title, author, isbn, bookNumber, category, coverImageUrl,
      totalCopies: copies,
      availableCopies: copies,
    });
    await logAction({ actor: req.user, action: "BOOK_ADDED", targetType: "Book", targetId: book._id, details: { title }, req });
    res.status(201).json({ book });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "Book number already in use" });
    throw err;
  }
});

// GET /api/library/books?search=&category=
export const listBooks = handle(async (req, res) => {
  const filter = { status: "active" };
  if (req.query.category) filter.category = req.query.category;
  if (req.query.search) filter.$text = { $search: req.query.search };
  const books = await Book.find(filter).sort({ title: 1 }).limit(200);
  res.json({ books });
});

// PATCH /api/library/books/:id
// Only catalogue details are editable here. Changing totalCopies adjusts
// availableCopies by the same amount, so copies currently on loan stay correct.
export const updateBook = handle(async (req, res) => {
  const book = await Book.findById(req.params.id);
  if (!book) return res.status(404).json({ message: "Book not found" });

  for (const f of EDITABLE_BOOK_FIELDS) {
    if (req.body[f] !== undefined) book[f] = req.body[f];
  }

  if (req.body.totalCopies !== undefined) {
    const newTotal = Number(req.body.totalCopies);
    if (!Number.isInteger(newTotal) || newTotal < 0) {
      return res.status(400).json({ message: "Total copies must be a whole number, 0 or more" });
    }
    const onLoan = book.totalCopies - book.availableCopies;
    if (newTotal < onLoan) {
      return res.status(400).json({ message: `${onLoan} copies are currently on loan — total can't go below that` });
    }
    book.totalCopies = newTotal;
    book.availableCopies = newTotal - onLoan;
  }

  await book.save();
  await logAction({ actor: req.user, action: "BOOK_UPDATED", targetType: "Book", targetId: book._id, details: { title: book.title }, req });
  res.json({ book });
});

/* ---------------- ISSUE / RETURN ---------------- */

// POST /api/library/issue
// body: { bookId, borrowerType, borrowerIds: [], dueDate }
// Issues to one student/teacher or a whole class at once (batch)
export const issueBook = handle(async (req, res) => {
  const { bookId, borrowerType, dueDate } = req.body;
  const borrowerIds = [...new Set((req.body.borrowerIds || []).map(String))]; // drop duplicates

  if (!bookId || !borrowerType || !borrowerIds.length || !dueDate) {
    return res.status(400).json({ message: "Missing required fields" });
  }
  if (!["student", "teacher"].includes(borrowerType)) {
    return res.status(400).json({ message: "borrowerType must be student or teacher" });
  }
  if (![bookId, ...borrowerIds].every((id) => mongoose.isValidObjectId(id))) {
    return res.status(400).json({ message: "Invalid id supplied" });
  }

  const due = new Date(dueDate);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  if (Number.isNaN(due.getTime()) || due < startOfToday) {
    return res.status(400).json({ message: "Due date must be today or later" });
  }

  const book = await Book.findById(bookId);
  if (!book || book.status !== "active") return res.status(404).json({ message: "Book not found or not available" });

  // Nobody should hold two copies of the same title at once
  const alreadyHolding = await BookIssue.countDocuments({
    book: bookId, borrowerType, borrower: { $in: borrowerIds }, status: "issued",
  });
  if (alreadyHolding > 0) {
    return res.status(409).json({ message: `${alreadyHolding} selected borrower(s) already have this book` });
  }

  // Atomic stock check + decrement: two librarians can't take the last copy together
  const reserved = await Book.findOneAndUpdate(
    { _id: bookId, availableCopies: { $gte: borrowerIds.length } },
    { $inc: { availableCopies: -borrowerIds.length } },
    { new: true }
  );
  if (!reserved) {
    return res.status(400).json({ message: `Only ${book.availableCopies} copies available` });
  }

  const batchId = borrowerIds.length > 1 ? uuidv4() : undefined;
  let issues;
  try {
    issues = await BookIssue.insertMany(
      borrowerIds.map((borrowerId) => ({
        book: bookId,
        borrowerType,
        borrower: borrowerId,
        batchId,
        issuedBy: req.user._id,
        dueDate: due,
      }))
    );
  } catch (err) {
    // put the copies back if the records couldn't be saved
    await Book.updateOne({ _id: bookId }, { $inc: { availableCopies: borrowerIds.length } });
    throw err;
  }

  await logAction({
    actor: req.user, action: "BOOK_ISSUED", targetType: "Book", targetId: book._id,
    details: { title: book.title, count: borrowerIds.length }, req,
  });
  res.status(201).json({ issues });
});

// PATCH /api/library/issue/:id/return
// body: { condition: "good" | "damaged" | "lost", fineAmount }
export const returnBook = handle(async (req, res) => {
  const condition = req.body.condition || "good";
  const fineAmount = Number(req.body.fineAmount || 0);

  if (!["good", "damaged", "lost"].includes(condition)) {
    return res.status(400).json({ message: "Condition must be good, damaged or lost" });
  }
  if (!Number.isFinite(fineAmount) || fineAmount < 0) {
    return res.status(400).json({ message: "Fine must be 0 or more" });
  }

  // Only flips if still "issued", so a double-click can't return the same copy twice
  const issue = await BookIssue.findOneAndUpdate(
    { _id: req.params.id, status: "issued" },
    {
      status: condition === "good" ? "returned" : condition, // "damaged" | "lost"
      condition,
      returnedDate: new Date(),
      fineAmount,
    },
    { new: true }
  );

  if (!issue) {
    const exists = await BookIssue.exists({ _id: req.params.id });
    return exists
      ? res.status(400).json({ message: "This copy was already returned" })
      : res.status(404).json({ message: "Issue record not found" });
  }

  // Lost copies reduce total stock; others go back on the shelf
  if (condition === "lost") {
    await Book.updateOne({ _id: issue.book }, { $inc: { totalCopies: -1 } });
  } else if (condition === "good" || DAMAGED_RETURNS_TO_STOCK) {
    await Book.updateOne({ _id: issue.book }, { $inc: { availableCopies: 1 } });
  }

  await logAction({ actor: req.user, action: "BOOK_RETURNED", targetType: "BookIssue", targetId: issue._id, details: { condition, fineAmount }, req });
  res.json({ issue });
});

// GET /api/library/outstanding — everything currently checked out, overdue first
export const listOutstanding = handle(async (req, res) => {
  const issues = await BookIssue.find({ status: "issued" })
    .populate("book", "title bookNumber")
    .populate(populateBorrower)
    .sort({ dueDate: 1 });

  const now = new Date();
  res.json({
    issues: issues.map((i) => {
      const o = i.toObject();
      return { ...o, borrower: shapeBorrower(o.borrower, o.borrowerType), isOverdue: o.dueDate < now };
    }),
  });
});

// GET /api/library/borrower/:borrowerType/:borrowerId — a student/teacher's borrowing record
export const getBorrowerHistory = handle(async (req, res) => {
  const { borrowerType, borrowerId } = req.params;
  if (!["student", "teacher"].includes(borrowerType) || !mongoose.isValidObjectId(borrowerId)) {
    return res.status(400).json({ message: "Invalid borrower" });
  }
  const issues = await BookIssue.find({ borrowerType, borrower: borrowerId })
    .populate("book", "title bookNumber")
    .sort({ issuedDate: -1 });
  res.json({ issues });
});
