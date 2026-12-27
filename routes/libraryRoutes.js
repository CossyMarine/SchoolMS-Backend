import express from "express";
import mongoose from "mongoose";
import { protect, authorize } from "../Middlewares/auth.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import * as c from "../controllers/libraryController.js";

const router = express.Router();
router.use(protect, (req, res, next) => { req.body ||= {}; next(); });

const staff = (req, res, next) => c.isLibraryStaff(req.user)
  ? next() : res.status(403).json({ message: "You don't have access to this module" });

const ownOrStaff = async (req, res, next) => {
  const { borrowerType, borrowerId } = req.params;
  const u = req.user;
  if (!["student", "teacher"].includes(borrowerType) || !mongoose.isValidObjectId(borrowerId))
    return res.status(400).json({ message: "Invalid borrower" });
  if (c.isLibraryStaff(u)) return next();
  const owns = borrowerType === "student"
    ? await Student.exists({ _id: borrowerId, $or: [{ user: u._id }, { "guardians.user": u._id }] })
    : await Teacher.exists({ _id: borrowerId, user: u._id });
  return owns ? next() : res.status(403).json({ message: "You don't have access to this record" });
};

// catalogue and copies
router.get("/books", c.listBooks);
router.post("/books", staff, c.addBook);
router.patch("/books/:id", staff, c.updateBook);
router.post("/books/:id/stock", staff, c.addStock);
router.get("/books/:id/copies", staff, c.listCopies);
router.get("/copies/:id", staff, c.copyHistory);
router.patch("/copies/:id", staff, c.updateCopy);

// circulation
router.get("/borrowers", staff, c.listBorrowers);
router.post("/issue", staff, c.issueBook);
router.patch("/issue/:id/renew", staff, c.renewBook);
router.patch("/issue/:id/return", staff, c.returnBook);
router.get("/outstanding", staff, c.listOutstanding);
router.get("/borrower/:borrowerType/:borrowerId", ownOrStaff, c.getBorrowerHistory);

// money
router.get("/charges", staff, c.listCharges);
router.post("/charges", staff, c.addCharge);
router.patch("/charges/:id", staff, c.settleCharge);
router.get("/expenses", staff, c.listExpenses);
router.post("/expenses", staff, c.addExpense);

// access, audit, stocktake, reports
router.patch("/staff/:userId", authorize("admin"), c.setTeacherLibrarian);
router.post("/switch", staff, c.logSwitch);
router.get("/activity", staff, c.listActivity);
router.post("/stocktake", staff, c.stocktake);
router.get("/report", staff, c.report);

export default router;
