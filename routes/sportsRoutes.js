import express from "express";
import mongoose from "mongoose";
import { protect, authorize } from "../Middlewares/auth.js";
import Student from "../models/Student.js";
import Teacher from "../models/Teacher.js";
import * as c from "../controllers/sportsController.js";

const router = express.Router();
router.use(protect, (req, res, next) => { req.body ||= {}; next(); });

const deny = (res) => res.status(403).json({ message: "You don't have access to this module" });
const staff = (req, res, next) => (c.isSportsStaff(req.user) ? next() : deny(res));
const money = (req, res, next) =>
  (c.isSportsStaff(req.user) || c.isFinance(req.user) ? next() : deny(res));
const admin = authorize("admin");

const ownOrStaff = async (req, res, next) => {
  const { borrowerType, borrowerId } = req.params;
  const u = req.user;
  if (!["student", "teacher"].includes(borrowerType) || !mongoose.isValidObjectId(borrowerId))
    return res.status(400).json({ message: "Invalid borrower" });
  if (c.isSportsStaff(u) || c.isFinance(u)) return next();
  const owns = borrowerType === "student"
    ? await Student.exists({ _id: borrowerId, $or: [{ user: u._id }, { "guardians.user": u._id }] })
    : await Teacher.exists({ _id: borrowerId, user: u._id });
  return owns ? next() : deny(res);
};

// store
router.get("/items", staff, c.listItems);
router.post("/items", staff, c.addStock);
router.patch("/items/:id", staff, c.updateItem);
router.post("/items/:id/adjust", staff, c.adjustItem);
router.get("/moves", staff, c.listMoves);
router.post("/moves/:id/reverse", admin, c.reverseReturn);

// issue and return
router.get("/borrowers", staff, c.listBorrowers);
router.get("/issues", staff, c.listIssues);
router.post("/issues", staff, c.issueItem);
router.post("/issues/:id/return", staff, c.returnItems);
router.post("/issues/:id/transfer", staff, c.transferIssue);

// fines
router.get("/charges", money, c.listCharges);
router.post("/charges/:id/settle", money, c.settleCharge);
router.post("/charges/:id/entries/:entryId/reverse", admin, c.reverseEntry);
router.get("/borrower/:borrowerType/:borrowerId", ownOrStaff, c.borrowerSummary);

// fixtures and budgets
router.get("/fixtures", staff, c.listFixtures);
router.post("/fixtures", staff, c.addFixture);
router.patch("/fixtures/:id", staff, c.updateFixture);
router.post("/fixtures/:id/budget", staff, c.requestBudget);
router.patch("/fixtures/:id/budget", admin, c.decideBudget);
router.post("/fixtures/:id/spend", staff, c.addSpend);

// awards, flags, access, audit
router.get("/awards", staff, c.listAwards);
router.post("/awards", staff, c.addAward);
router.get("/flags", staff, c.activityFlags);
router.get("/staff", admin, c.listStaff);
router.patch("/staff/:userId", admin, c.setSportsAccess);
router.post("/switch", staff, c.logSwitch);
router.get("/activity", staff, c.listActivity);

export default router;
