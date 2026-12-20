// routes/libraryRoutes.js
import express from "express";
import mongoose from "mongoose";
import { protect } from "../Middlewares/auth.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import {
  addBook, listBooks, updateBook,
  issueBook, returnBook, listOutstanding, getBorrowerHistory,
} from "../controllers/libraryController.js";

const router = express.Router();
router.use(protect);

// Admin, librarian, or a moderator who has the library permission
const isLibraryStaff = (u) =>
  u.role === "admin" ||
  u.role === "librarian" ||
  (u.role === "moderator" && u.permissions?.library === true);

const libraryStaff = (req, res, next) =>
  isLibraryStaff(req.user)
    ? next()
    : res.status(403).json({ message: "You don't have access to this module" });

// Staff can see anyone's history; students/parents/teachers only their own
const canViewBorrowerHistory = async (req, res, next) => {
  const u = req.user;
  const { borrowerType, borrowerId } = req.params;

  if (isLibraryStaff(u)) return next();
  if (!mongoose.isValidObjectId(borrowerId)) return res.status(400).json({ message: "Invalid borrower" });

  if (borrowerType === "student" && ["student", "parent"].includes(u.role)) {
    const owns = await Student.exists({
      _id: borrowerId,
      $or: [{ user: u._id }, { "guardians.user": u._id }],
    });
    if (owns) return next();
  }

  if (borrowerType === "teacher" && u.role === "teacher") {
    const owns = await Teacher.exists({ _id: borrowerId, user: u._id });
    if (owns) return next();
  }

  return res.status(403).json({ message: "You don't have access to this record" });
};

router.get("/books", listBooks); // catalogue is readable by any signed-in user
router.post("/books", libraryStaff, addBook);
router.patch("/books/:id", libraryStaff, updateBook);

router.post("/issue", libraryStaff, issueBook);
router.patch("/issue/:id/return", libraryStaff, returnBook);
router.get("/outstanding", libraryStaff, listOutstanding);
router.get("/borrower/:borrowerType/:borrowerId", canViewBorrowerHistory, getBorrowerHistory);

export default router;
