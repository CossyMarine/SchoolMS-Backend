import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import Event from "../models/Event.js";
import { logAction } from "../models/AuditLog.js";

const router = express.Router();
router.use(protect);

const run = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    const bad = ["ValidationError", "CastError"].includes(err.name);
    res.status(bad ? 400 : 500).json({ message: bad ? "Check the event details" : "Something went wrong" });
  }
};

// admins see every event; everyone else sees upcoming ones
router.get("/", run(async (req, res) => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
  const filter = req.user.role === "admin" ? {} : { date: { $gte: today } };
  res.json({ events: await Event.find(filter).sort({ date: 1 }).lean() });
}));

router.post("/", authorize("admin"), run(async (req, res) => {
  const { title, date, details } = req.body;
  const event = await Event.create({ title, date, details });
  await logAction({ actor: req.user, action: "EVENT_CREATED", targetType: "Event", targetId: event._id, req });
  res.status(201).json({ event });
}));

router.delete("/:id", authorize("admin"), run(async (req, res) => {
  const event = await Event.findByIdAndDelete(req.params.id);
  if (!event) return res.status(404).json({ message: "Event not found" });
  await logAction({ actor: req.user, action: "EVENT_DELETED", targetType: "Event", targetId: event._id, req });
  res.json({ message: "Event deleted" });
}));

export default router;
