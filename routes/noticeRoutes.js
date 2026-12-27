// routes/noticeRoutes.js
import express from "express";
import { protect, authorize } from "../Middlewares/auth.js";
import {
  listNotices, createNotice, readAllNotices, deleteNotice,
} from "../controllers/noticeController.js";

const router = express.Router();
router.use(protect, authorize("admin", "moderator", "teacher", "librarian", "kitchen", "gate"));

router.get("/", listNotices);
router.post("/", createNotice);
router.patch("/read-all", readAllNotices);
router.delete("/:id", deleteNotice);

export default router;
