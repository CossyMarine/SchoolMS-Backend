import mongoose from "mongoose";
import { v4 as uuid } from "uuid";
import Book from "../models/Book.js";
import BookCopy from "../models/BookCopy.js";
import BookIssue from "../models/BookIssue.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import User from "../models/User.js";
import Counter from "../models/Counter.js";
import AuditLog, { logAction } from "../models/AuditLog.js";
import { StockBatch, LibraryCharge, LibraryExpense } from "../models/LibraryRecords.js";

/* ---------- HELPERS ---------- */
export const isLibraryStaff = (u) =>
  ["admin", "librarian"].includes(u.role) ||
  (u.role === "moderator" && u.permissions?.library) ||
  (u.role === "teacher" && u.extraRoles?.includes("librarian"));

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "Duplicate book or copy number" });
    if (!err.status) console.error(err);
    res.status(err.status || 500).json({ message: err.status ? err.message : "Library request failed" });
  }
};
const log = (req, action, targetType, targetId, details) =>
  logAction({ actor: req.user, req, action: `LIBRARY_${action}`, targetType, targetId,
    details: { actedAs: req.user.role === "teacher" ? "librarian" : req.user.role, ...details } });

const checkId = (id) => mongoose.isValidObjectId(id) || fail("Invalid id");
const amountOf = (v) => {
  const n = Number(v || 0);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : fail("Invalid amount");
};
const endOfDay = (d) => new Date(`${d}T23:59:59+03:00`);
const startOfDay = (d) => new Date(`${d}T00:00:00+03:00`);
const personName = (p) => p && (p.firstName ? `${p.firstName} ${p.lastName}` : p.user?.fullName);

async function namesFor(ids) {
  const [students, teachers] = await Promise.all([
    Student.find({ _id: { $in: ids } }).select("firstName lastName").lean(),
    Teacher.find({ _id: { $in: ids } }).populate("user", "fullName").lean(),
  ]);
  return new Map([...students, ...teachers].map((p) => [String(p._id), personName(p)]));
}

const parseRange = (text = "") => String(text).split(",").filter((p) => p.trim()).flatMap((p) => {
  const m = p.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
  if (!m) fail("Invalid copy numbers");
  const from = +m[1], to = +(m[2] || m[1]);
  if (from < 1 || to < from || to - from >= 2000) fail("Invalid copy numbers");
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
});

async function sync(bookId) {
  const [totalCopies, availableCopies] = await Promise.all([
    BookCopy.countDocuments({ book: bookId, status: { $nin: ["lost", "stolen", "retired"] } }),
    BookCopy.countDocuments({ book: bookId, status: "available" }),
  ]);
  await Book.updateOne({ _id: bookId }, { totalCopies, availableCopies });
}

/* ---------- CATALOGUE AND STOCK ---------- */
const FIELDS = ["title", "author", "isbn", "category", "subject", "publisher", "edition",
  "purchasePrice", "replacementCost", "gradeScope", "classes", "coverImageUrl", "status"];
const pick = (body) => Object.fromEntries(FIELDS.filter((f) => body[f] !== undefined).map((f) => [f, body[f]]));

async function receive(req, book, body) {
  const packs = (body.packs || []).map((p) => ({ name: p.name, qty: Number(p.qty), unitQty: Number(p.unitQty || 1) }));
  if (packs.some((p) => !Number.isInteger(p.qty) || !Number.isInteger(p.unitQty) || p.qty < 0 || p.unitQty < 1))
    fail("Invalid pack quantities");
  const bought = packs.reduce((s, p) => s + p.qty * p.unitQty, 0);
  const free = amountOf(body.freeCopies);
  const total = bought + free;
  if (!Number.isInteger(total) || total < 1 || total > 2000) fail("Add between 1 and 2000 copies");

  const source = body.source || "purchase";
  const unitPrice = source === "purchase" ? amountOf(body.unitPrice ?? book.purchasePrice) : 0;
  const discountPct = amountOf(body.discountPct), discountAmt = amountOf(body.discountAmt);
  if (discountPct > 100) fail("Discount can't exceed 100%");
  const gross = bought * unitPrice;
  const net = amountOf(Math.max(0, gross * (1 - discountPct / 100) - discountAmt));

  let numbers;
  if (body.numbers) {
    const skip = new Set(parseRange(body.skip));
    numbers = [...new Set(parseRange(body.numbers))].filter((n) => !skip.has(n));
    if (numbers.length !== total) fail(`You gave ${numbers.length} numbers for ${total} copies`);
  } else {
    const b = await Book.findByIdAndUpdate(book._id, { $inc: { copySeq: total } }, { new: true });
    numbers = Array.from({ length: total }, (_, i) => b.copySeq - total + 1 + i);
  }
  const codes = numbers.map((n) => `${book.bookNumber}-${String(n).padStart(4, "0")}`);
  if (await BookCopy.exists({ code: { $in: codes } })) fail("Some copy numbers already exist", 409);

  const batch = await StockBatch.create({ book: book._id, source, packs, freeCopies: free, copies: total,
    unitPrice, discountPct, discountAmt, gross, total: net, codes, receivedBy: req.user._id,
    supplier: body.supplier, reference: body.reference, note: body.note });
  await BookCopy.insertMany(numbers.map((number, i) => ({ book: book._id, number, code: codes[i],
    batch: batch._id, condition: body.condition || "new", cost: net / total })));
  await Book.updateOne({ _id: book._id }, { $max: { copySeq: Math.max(...numbers) } });
  await sync(book._id);
  await log(req, "STOCK_RECEIVED", "Book", book._id, { title: book.title, source, total: net, codes });
  return batch;
}

export const addBook = handle(async (req, res) => {
  const data = pick(req.body);
  if (!data.title?.trim()) fail("Title is required");
  if (data.classes?.length) data.gradeScope = "classes";
  if (await Book.exists({ title: data.title.trim(), author: data.author?.trim() || null, edition: data.edition?.trim() || null }))
    fail("This book is already registered. Add stock to it instead", 409);
  const bookNumber = String(req.body.bookNumber || "").trim() ||
    `BK-${String(await Counter.nextSequence("library-book")).padStart(4, "0")}`;
  const book = await Book.create({ ...data, bookNumber });
  await log(req, "BOOK_ADDED", "Book", book._id, { title: book.title });
  const copies = Number(req.body.totalCopies || 0);
  if (req.body.stock || copies) await receive(req, book, req.body.stock || { packs: [{ name: "Single", qty: copies }] });
  res.status(201).json({ book: await Book.findById(book._id) });
});

export const addStock = handle(async (req, res) => {
  checkId(req.params.id);
  const book = await Book.findById(req.params.id);
  if (!book) fail("Book not found", 404);
  res.status(201).json({ batch: await receive(req, book, req.body) });
});

export const updateBook = handle(async (req, res) => {
  checkId(req.params.id);
  const book = await Book.findById(req.params.id);
  if (!book) fail("Book not found", 404);
  const changes = pick(req.body);
  const before = Object.fromEntries(Object.keys(changes).map((k) => [k, book.get(k)]));
  book.set(changes);
  if (changes.classes?.length) book.gradeScope = "classes";
  await book.save();
  await log(req, "BOOK_UPDATED", "Book", book._id, { title: book.title, before, after: changes });
  res.json({ book });
});

export const listBooks = handle(async (req, res) => {
  const { search, category, subject, classId, available } = req.query;
  const and = [{ status: "active" }];
  if (category) and.push({ category });
  if (subject) and.push({ subject });
  if (available === "1") and.push({ availableCopies: { $gt: 0 } });
  if (classId) { checkId(classId); and.push({ $or: [{ classes: classId }, { gradeScope: "all" }] }); }
  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    and.push({ $or: ["title", "author", "isbn", "subject", "category", "bookNumber"].map((f) => ({ [f]: rx })) });
  }
  const books = await Book.find({ $and: and }).select(isLibraryStaff(req.user) ? "" : "-purchasePrice")
    .populate("classes", "name").sort({ title: 1 }).limit(500);
  res.json({ books });
});

export const listCopies = handle(async (req, res) => {
  checkId(req.params.id);
  res.json({ copies: await BookCopy.find({ book: req.params.id }).sort({ number: 1 }) });
});

export const copyHistory = handle(async (req, res) => {
  checkId(req.params.id);
  const copy = await BookCopy.findById(req.params.id).populate("book batch");
  if (!copy) fail("Copy not found", 404);
  const [issues, logs] = await Promise.all([
    BookIssue.find({ copy: copy._id }).sort({ issuedDate: -1 }),
    AuditLog.find({ $or: [{ targetId: copy._id }, { "details.codes": copy.code }] }).sort({ createdAt: -1 }),
  ]);
  res.json({ copy, issues, logs });
});

export const updateCopy = handle(async (req, res) => {
  checkId(req.params.id);
  const { status, condition, note } = req.body;
  if (!["available", "damaged", "repair", "lost", "stolen", "retired"].includes(status)) fail("Invalid status");
  if (!note?.trim()) fail("Give a reason");
  const before = await BookCopy.findOneAndUpdate({ _id: req.params.id, status: { $ne: "issued" } },
    { status, ...(condition && { condition }) }, { runValidators: true });
  if (!before) fail("Copy not found, or it is on loan");
  await sync(before.book);
  await log(req, "COPY_UPDATED", "BookCopy", before._id,
    { codes: [before.code], before: before.status, after: status, reason: note });
  res.json({ openCharges: await LibraryCharge.find({ copyCode: before.code, status: { $in: ["unpaid", "partial"] } }) });
});

/* ---------- ISSUE, RENEW, RETURN ---------- */
export const listBorrowers = handle(async (req, res) => {
  const { type, classId, stream } = req.query;
  if (type === "teacher") {
    const list = await Teacher.find({ isActive: true }).populate("user", "fullName").lean();
    return res.json({ borrowers: list.map((t) => ({ _id: t._id, name: personName(t), ref: t.staffId })) });
  }
  checkId(classId);
  const list = await Student.find({ class: classId, status: "active", ...(stream && { stream: String(stream) }) })
    .select("firstName lastName admissionNumber").sort({ firstName: 1 }).lean();
  res.json({ borrowers: list.map((s) => ({ _id: s._id, name: personName(s), ref: s.admissionNumber })) });
});

export const issueBook = handle(async (req, res) => {
  const { bookId, borrowerType, dueDate, copyCodes } = req.body;
  const ids = [...new Set((req.body.borrowerIds || []).map(String))];
  if (!["student", "teacher"].includes(borrowerType) || !ids.length) fail("Select borrowers");
  [bookId, ...ids].forEach(checkId);
  if (copyCodes?.length && (copyCodes.length !== ids.length || ids.length !== req.body.borrowerIds.length))
    fail("Give one copy code per borrower");
  const due = endOfDay(dueDate);
  if (Number.isNaN(+due) || due < new Date()) fail("Invalid due date");

  const book = await Book.findById(bookId);
  if (!book || book.status !== "active") fail("Book not available", 404);
  const Model = borrowerType === "teacher" ? Teacher : Student;
  if (await Model.countDocuments({ _id: { $in: ids } }) !== ids.length) fail("Borrower not found");
  if (await BookIssue.exists({ book: bookId, borrower: { $in: ids }, status: "issued" }))
    fail("A selected borrower already has this book", 409);

  const claimed = [];
  let issues;
  try {
    for (let i = 0; i < ids.length; i++) {
      const copy = await BookCopy.findOneAndUpdate(
        { book: bookId, status: "available", ...(copyCodes?.length && { code: copyCodes[i] }) },
        { status: "issued" }, { new: true, sort: { number: 1 } });
      if (!copy) fail(copyCodes?.length ? `${copyCodes[i]} is not available` : "Not enough copies available");
      claimed.push(copy);
    }
    const batchId = ids.length > 1 ? uuid() : undefined;
    issues = await BookIssue.insertMany(claimed.map((c, i) => ({ book: bookId, copy: c._id, copyCode: c.code,
      borrowerType, borrower: ids[i], batchId, issuedBy: req.user._id, dueDate: due })));
  } catch (err) {
    await BookCopy.updateMany({ _id: { $in: claimed.map((c) => c._id) } }, { status: "available" });
    throw err;
  }
  await sync(bookId);
  await log(req, "BOOK_ISSUED", "Book", book._id, { title: book.title, borrowers: ids, codes: claimed.map((c) => c.code) });
  res.status(201).json({ issues });
});

export const renewBook = handle(async (req, res) => {
  checkId(req.params.id);
  const issue = await BookIssue.findOne({ _id: req.params.id, status: "issued" });
  if (!issue) fail("Loan not found", 404);
  const to = endOfDay(req.body.dueDate);
  if (!(to > issue.dueDate && to > new Date())) fail("New due date must be later");
  issue.renewals.push({ from: issue.dueDate, to, by: req.user._id, at: new Date() });
  issue.dueDate = to;
  await issue.save();
  await log(req, "BOOK_RENEWED", "BookIssue", issue._id, { codes: [issue.copyCode], to });
  res.json({ issue });
});

export const returnBook = handle(async (req, res) => {
  checkId(req.params.id);
  const { condition = "good", note } = req.body;
  if (!["good", "damaged", "lost", "stolen"].includes(condition)) fail("Invalid condition");
  if (condition === "stolen" && !note?.trim()) fail("Describe the theft incident");
  const book = await BookIssue.findById(req.params.id).populate("book").then((i) => i?.book);
  const given = req.body.amount ?? req.body.fineAmount;
  const amount = amountOf(given ?? (condition === "lost" ? book?.replacementCost : 0));
  if (amount && amount < 1) fail("Charge must be at least 1");

  const issue = await BookIssue.findOneAndUpdate({ _id: req.params.id, status: "issued" },
    { status: condition === "good" ? "returned" : condition, condition, notes: note,
      returnedDate: new Date(), receivedBy: req.user._id, fineAmount: amount }, { new: true });
  if (!issue) fail("Loan not found or already closed");
  await BookCopy.updateOne({ _id: issue.copy }, condition === "good" ? { status: "available" }
    : condition === "damaged" ? { status: "damaged", condition: "damaged" } : { status: condition });
  await sync(issue.book);
  if (amount) await LibraryCharge.create({ borrowerType: issue.borrowerType, borrower: issue.borrower,
    issue: issue._id, copyCode: issue.copyCode, bookTitle: book?.title,
    reason: condition === "good" ? "overdue" : condition, amount, note, createdBy: req.user._id });
  await log(req, "BOOK_RETURNED", "BookIssue", issue._id, { codes: [issue.copyCode], condition, amount, note });
  res.json({ issue });
});

export const listOutstanding = handle(async (req, res) => {
  const issues = await BookIssue.find({ status: "issued" }).populate("book", "title bookNumber")
    .populate({ path: "borrower", populate: { path: "user", select: "fullName" } }).sort({ dueDate: 1 }).lean();
  res.json({ issues: issues.map((i) => {
    const b = i.borrower;
    const [first = "", ...rest] = (b?.user?.fullName || "").split(" ");
    return { ...i, isOverdue: i.dueDate < new Date(), borrower: b && {
      _id: b._id, admissionNumber: b.admissionNumber, staffId: b.staffId,
      firstName: b.firstName || first, lastName: b.lastName || rest.join(" ") } };
  }) });
});

export const getBorrowerHistory = handle(async (req, res) => {
  const { borrowerType, borrowerId: borrower } = req.params;
  checkId(borrower);
  const [issues, charges] = await Promise.all([
    BookIssue.find({ borrowerType, borrower }).populate("book", "title bookNumber").sort({ issuedDate: -1 }),
    LibraryCharge.find({ borrowerType, borrower }).sort({ createdAt: -1 }),
  ]);
  const balance = charges.filter((c) => c.status !== "waived").reduce((s, c) => s + c.amount - c.paid, 0);
  const booksOut = issues.filter((i) => i.status === "issued").length;
  res.json({ issues, charges, balance, booksOut, cleared: !booksOut && balance <= 0 });
});

/* ---------- CHARGES AND EXPENSES ---------- */
export const listCharges = handle(async (req, res) => {
  const filter = req.query.status ? { status: String(req.query.status) } : {};
  const charges = await LibraryCharge.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const names = await namesFor(charges.map((c) => c.borrower));
  res.json({ charges: charges.map((c) => ({ ...c, name: names.get(String(c.borrower)) || "Unknown" })) });
});

export const addCharge = handle(async (req, res) => {
  const { borrowerType, borrowerId, reason, note, bookTitle } = req.body;
  checkId(borrowerId);
  const amount = amountOf(req.body.amount);
  if (amount < 1) fail("Charge must be at least 1");
  if (!["lost", "damaged", "overdue", "stolen", "other"].includes(reason)) fail("Invalid reason");
  const Model = borrowerType === "teacher" ? Teacher : Student;
  if (!["student", "teacher"].includes(borrowerType) || !await Model.exists({ _id: borrowerId })) fail("Borrower not found");
  const charge = await LibraryCharge.create({ borrowerType, borrower: borrowerId, reason, amount, note, bookTitle, createdBy: req.user._id });
  await log(req, "CHARGE_ADDED", "LibraryCharge", charge._id, { amount, reason, note });
  res.status(201).json({ charge });
});

export const settleCharge = handle(async (req, res) => {
  checkId(req.params.id);
  const { waive, reason, method, reference } = req.body;
  const c = await LibraryCharge.findById(req.params.id);
  if (!c || ["paid", "waived"].includes(c.status)) fail("Charge is not open");
  let update;
  if (waive) {
    if (!reason?.trim()) fail("Give a reason for waiving");
    update = { status: "waived", waivedReason: reason };
  } else {
    const amount = amountOf(req.body.payment);
    if (!amount || amount > c.amount - c.paid) fail("Payment must be within the balance");
    update = { paid: c.paid + amount, status: c.paid + amount >= c.amount ? "paid" : "partial",
      $push: { payments: { amount, method, reference, by: req.user._id, at: new Date() } } };
  }
  const charge = await LibraryCharge.findOneAndUpdate({ _id: c._id, paid: c.paid, status: c.status }, update, { new: true });
  if (!charge) fail("Charge changed, please retry", 409);
  await log(req, waive ? "CHARGE_WAIVED" : "PAYMENT", "LibraryCharge", c._id,
    { amount: waive ? c.amount - c.paid : req.body.payment, reason, reference, codes: [c.copyCode] });
  res.json({ charge });
});

export const listExpenses = handle(async (req, res) =>
  res.json({ expenses: await LibraryExpense.find().sort({ date: -1 }).limit(500) }));

export const addExpense = handle(async (req, res) => {
  const { category, date, description, reference } = req.body;
  if (!category?.trim()) fail("Category is required");
  const expense = await LibraryExpense.create({ category, date, description, reference,
    amount: amountOf(req.body.amount), recordedBy: req.user._id });
  await log(req, "EXPENSE_ADDED", "LibraryExpense", expense._id, { category, amount: expense.amount });
  res.status(201).json({ expense });
});

/* ---------- ACCESS, ACTIVITY, STOCKTAKE, REPORT ---------- */
export const setTeacherLibrarian = handle(async (req, res) => {
  checkId(req.params.userId);
  const on = req.body.librarian === true;
  const user = await User.findOneAndUpdate({ _id: req.params.userId, role: "teacher" },
    on ? { $addToSet: { extraRoles: "librarian" } } : { $pull: { extraRoles: "librarian" } }, { new: true });
  if (!user) fail("Teacher not found", 404);
  await log(req, on ? "ACCESS_GRANTED" : "ACCESS_REMOVED", "User", user._id, { name: user.fullName });
  res.json({ user });
});

export const logSwitch = handle(async (req, res) => {
  await log(req, "DASHBOARD_SWITCH", "User", req.user._id, { to: req.body.to === "teacher" ? "teacher" : "librarian" });
  res.json({ ok: true });
});

export const listActivity = handle(async (req, res) => {
  const { from, to } = req.query;
  const filter = { action: /^LIBRARY_/ };
  if (from || to) filter.createdAt = { ...(from && { $gte: startOfDay(from) }), ...(to && { $lte: endOfDay(to) }) };
  const logs = await AuditLog.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const names = await namesFor(logs.flatMap((l) => l.details?.borrowers || []));
  for (const l of logs) if (l.details?.borrowers)
    l.details.borrowers = l.details.borrowers.map((id) => names.get(String(id)) || "Unknown");
  res.json({ logs });
});

export const stocktake = handle(async (req, res) => {
  const { bookId } = req.body;
  if (bookId) checkId(bookId);
  const scanned = new Set((req.body.codes || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean));
  if (!scanned.size) fail("Scan at least one copy");
  const copies = await BookCopy.find(bookId ? { book: bookId } : {}).select("code status").lean();
  const onShelf = ["available", "damaged", "repair"];
  const known = new Set(copies.map((c) => c.code));
  const result = {
    scanned: scanned.size,
    missing: copies.filter((c) => onShelf.includes(c.status) && !scanned.has(c.code)).map((c) => c.code),
    unexpected: copies.filter((c) => !onShelf.includes(c.status) && scanned.has(c.code)).map((c) => `${c.code} (${c.status})`),
    unknown: [...scanned].filter((c) => !known.has(c)),
  };
  await log(req, "STOCKTAKE", "Book", bookId, { ...result, codes: result.missing });
  res.json(result);
});

export const report = handle(async (req, res) => {
  const { from, to } = req.query;
  const start = from ? startOfDay(from) : new Date(0);
  const end = to ? endOfDay(to) : new Date();
  const range = { $gte: start, $lte: end };
  const inside = (d) => d >= start && d <= end;
  const [copies, stock, charges, expenses] = await Promise.all([
    BookCopy.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    StockBatch.find({ createdAt: range }).lean(),
    LibraryCharge.find().lean(),
    LibraryExpense.find({ date: range }).lean(),
  ]);
  const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);
  const rows = [
    ...copies.map((c) => [`Copies now: ${c._id}`, c.n]),
    ...["purchase", "government", "donation", "existing", "replacement"].map((s) =>
      [`Copies received: ${s}`, sum(stock.filter((b) => b.source === s), (b) => b.copies)]),
    ["Stock purchases (KES)", sum(stock, (b) => b.total)],
    ["Other expenses (KES)", sum(expenses, (e) => e.amount)],
    ["Charges raised (KES)", sum(charges.filter((c) => inside(c.createdAt)), (c) => c.amount)],
    ["Charges collected (KES)", sum(charges.flatMap((c) => c.payments || []).filter((p) => inside(p.at)), (p) => p.amount)],
    ["Waived (KES)", sum(charges.filter((c) => c.status === "waived" && inside(c.updatedAt)), (c) => c.amount - c.paid)],
  ];
  res.json({ rows });
});
