// controllers/noticeController.js
import mongoose from "mongoose";
import Notice from "../models/Notice.js";
import { logAction } from "../models/AuditLog.js";

/** GET /api/notices */
export const listNotices = async (req, res) => {
  const docs = await Notice.find().sort({ createdAt: -1 }).limit(100).lean();
  const me = String(req.user._id);
  res.json({
    notices: docs.map(({ readBy = [], ...n }) => ({
      ...n,
      isRead: readBy.some((id) => String(id) === me),
      canDelete: req.user.role === "admin" || String(n.postedBy) === me,
    })),
  });
};

/** POST /api/notices  { tag, title, body } */
export const createNotice = async (req, res) => {
  const { tag, title, body } = req.body;
  if (!String(title || "").trim() || !String(body || "").trim()) {
    return res.status(400).json({ message: "Title and message are required" });
  }
  const notice = await Notice.create({
    tag, title, body,
    postedBy: req.user._id,
    postedByName: req.user.fullName,
    readBy: [req.user._id],
  });
  await logAction({ actor: req.user, action: "NOTICE_POSTED", targetType: "Notice", targetId: notice._id, details: { title }, req });
  res.status(201).json({ notice });
};

/** PATCH /api/notices/read-all */
export const readAllNotices = async (req, res) => {
  await Notice.updateMany({ readBy: { $ne: req.user._id } }, { $addToSet: { readBy: req.user._id } });
  res.json({ message: "Marked as read" });
};

/** DELETE /api/notices/:id */
export const deleteNotice = async (req, res) => {
  const notice = mongoose.isValidObjectId(req.params.id) && (await Notice.findById(req.params.id));
  if (!notice) return res.status(404).json({ message: "Notice not found" });
  if (req.user.role !== "admin" && String(notice.postedBy) !== String(req.user._id)) {
    return res.status(403).json({ message: "You can only delete your own notices" });
  }
  await notice.deleteOne();
  await logAction({ actor: req.user, action: "NOTICE_DELETED", targetType: "Notice", targetId: notice._id, details: { title: notice.title }, req });
  res.json({ message: "Notice deleted" });
};
