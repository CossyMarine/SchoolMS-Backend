import express from "express";
import mongoose from "mongoose";
import { protect, authorize } from "../Middlewares/auth.js";
import Event from "../models/Event.js";

const router = express.Router();
router.use(protect);

// GET /api/events (today onwards, soonest first)
router.get("/", async (req, res, next) => {
  try {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
    const events = await Event.find({ date: { $gte: today } }).sort({ date: 1 }).limit(50).lean();
    res.json({ events });
  } catch (err) {
    next(err);
  }
});

router.post("/", authorize("admin"), async (req, res, next) => {
  try {
    const { title, date, details } = req.body;
    const event = await Event.create({ title, date, details });
    res.status(201).json({ event });
  } catch (err) {
    if (err.name === "ValidationError") return res.status(400).json({ message: "Enter a title and a valid date" });
    next(err);
  }
});

router.delete("/:id", authorize("admin"), async (req, res, next) => {
  try {
    const gone = mongoose.isValidObjectId(req.params.id) && (await Event.findByIdAndDelete(req.params.id));
    if (!gone) return res.status(404).json({ message: "Event not found" });
    res.json({ message: "Event deleted" });
  } catch (err) {
    next(err);
  }
});

export default router;
