// controllers/announcementController.js
import School from "../models/School.js";
import { logAction } from "../models/AuditLog.js";

/** POST /api/settings/announcements  { title, body, category } */
export const addAnnouncement = async (req, res) => {
  const title = String(req.body.title || "").trim().slice(0, 120);
  const body = String(req.body.body || "").trim().slice(0, 1000);
  const category = String(req.body.category || "Notice").trim().slice(0, 40);
  if (!title || !body) {
    return res.status(400).json({ message: "Title and message are required" });
  }

  const school = await School.getConfig();
  school.landingPage.announcements.unshift({ title, body, category });
  await school.save();

  await logAction({ actor: req.user, action: "ANNOUNCEMENT_POSTED", targetType: "School", targetId: school._id, details: { title }, req });
  res.status(201).json({ announcements: school.landingPage.announcements });
};

/** DELETE /api/settings/announcements/:id */
export const deleteAnnouncement = async (req, res) => {
  const school = await School.getConfig();
  const item = school.landingPage.announcements.id(req.params.id);
  if (!item) return res.status(404).json({ message: "Announcement not found" });

  const { title } = item;
  item.deleteOne();
  await school.save();

  await logAction({ actor: req.user, action: "ANNOUNCEMENT_DELETED", targetType: "School", targetId: school._id, details: { title }, req });
  res.json({ announcements: school.landingPage.announcements });
};
