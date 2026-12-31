import Teacher from "../models/Teacher.js";
import Student from "../models/Student.js";
import School from "../models/School.js";
import Message from "../models/Message.js";
import Notification from "../models/Notification.js";
import AuditLog, { logAction } from "../models/AuditLog.js";
import { sendSms } from "../utils/bulkSend.js";
import { buildRoster } from "./feeAdminController.js";

const ACTION = "CLASS_FEE_REMINDER";

/** POST /api/teachers/my-class/reminders  { studentIds? } */
export const sendClassReminders = async (req, res) => {
  try {
    const own = (await Teacher.findOne({ user: req.user._id }))?.classTeacherOf;
    if (!own?.class) return res.status(403).json({ message: "You are not a class teacher" });

    // only students in this teacher's own class and stream can ever be picked
    const filter = { class: own.class, status: "active" };
    if (own.stream) filter.stream = own.stream;
    const mine = await Student.find(filter).select("guardians").lean();
    const byId = new Map(mine.map((s) => [String(s._id), s]));

    const { studentIds } = req.body;
    const wanted = Array.isArray(studentIds) ? new Set(studentIds.map(String)) : null;

    const [{ students }, school, recent] = await Promise.all([
      buildRoster({ classId: own.class, feesOnly: true }),
      School.getConfig(),
      AuditLog.find({
        action: ACTION,
        targetId: { $in: [...byId.keys()] },
        createdAt: { $gte: new Date(Date.now() - 864e5) },
      }).distinct("targetId"),
    ]);
    const reminded = new Set(recent.map(String));

    const owing = students.filter((r) => r.parentDueNow > 0 && byId.has(r.id) && (!wanted || wanted.has(r.id)));
    const due = owing.filter((r) => !reminded.has(r.id));
    if (!owing.length) return res.status(400).json({ message: "No parents with fees due now" });
    if (!due.length) return res.status(429).json({ message: "Already reminded in the last 24 hours" });

    const tally = { attempted: 0, sent: 0, failed: 0, noPhone: 0, inApp: 0, skipped: owing.length - due.length };

    await Promise.allSettled(
      due.map(async (r) => {
        const guardians = byId.get(r.id).guardians || [];
        const g = guardians.find((x) => x.isPrimaryContact) || guardians[0];
        const phone = g?.phone || guardians.find((x) => x.phone)?.phone;
        const body = `${school.name}: ${r.name} (${r.admissionNumber}) has school fees of KES ${r.parentDueNow.toLocaleString("en-KE")} due. Kindly clear it.`;
        let delivered = false;

        if (g?.user) {
          await Notification.create({ recipient: g.user, title: "Fee reminder", body, category: "fees" });
          tally.inApp++;
          delivered = true;
        }
        if (!phone) tally.noPhone++;
        else {
          tally.attempted++;
          try {
            await sendSms({ to: phone, message: body });
            tally.sent++;
            delivered = true;
          } catch {
            tally.failed++;
          }
        }
        if (delivered) {
          await logAction({ actor: req.user, action: ACTION, targetType: "Student", targetId: r.id, req });
        }
      })
    );

    await Message.create({
      sender: req.user._id,
      title: "Fee reminder",
      body: "Class teacher fee reminder",
      channels: ["sms", "in-app"],
      filterCriteria: { audience: "class", classId: own.class, stream: own.stream },
      recipientCount: due.length,
      deliveryResults: { sms: { attempted: tally.attempted, sent: tally.sent, failed: tally.failed } },
    });

    res.json(tally);
  } catch (err) {
    res.status(500).json({ message: "Failed to send reminders", error: err.message });
  }
};
