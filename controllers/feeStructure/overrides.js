// Per-student exclusions / opt-ins
import Student from "../../models/Student.js";
import FeeInvoice from "../../models/FeeInvoice.js";
import FeeStructure from "../../models/FeeStructure.js";
import StudentFeeOverride from "../../models/StudentFeeOverride.js";
import { logAction } from "../../models/AuditLog.js";
import { fail, send, inTx, loadPlan } from "./shared.js";
import { applyOverride } from "./applyOverride.js";

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// PUT /api/fees/structures/:id/students/:studentId  { mode, reason }
export const setStudentOverride = async (req, res) => {
  try {
    const mode = req.body.mode;
    if (!["exclude", "include", "clear"].includes(mode)) return res.status(400).json({ message: "Invalid action" });
    const { periods, cur } = await loadPlan();
    const out = await inTx(async (session) => {
      const [fee, student] = await Promise.all([
        FeeStructure.findOne({ _id: req.params.id, status: { $ne: "deleted" } }).session(session),
        Student.findOne({ _id: req.params.studentId, status: "active" }).select("class admissionNumber").session(session),
      ]);
      if (!fee) throw fail("Fee not found", 404);
      if (!student) throw fail("Student not found", 404);
      return applyOverride({ fee, student, mode, reason: String(req.body.reason || "").trim(), req, periods, cur, session });
    });
    await logAction({ actor: req.user, action: "FEE_OVERRIDE", targetType: "FeeStructure", targetId: req.params.id, details: { student: req.params.studentId, mode }, req });
    res.json(out);
  } catch (err) {
    send(res, err, "Failed to save");
  }
};

// GET /api/fees/structures/:id/students?q=  — students this fee could apply to, with their state
export const listFeeStudents = async (req, res) => {
  try {
    const fee = await FeeStructure.findById(req.params.id).lean();
    if (!fee) return res.status(404).json({ message: "Fee not found" });
    const filter = { status: "active" };
    if (fee.classes?.length) filter.class = { $in: fee.classes };
    const q = String(req.query.q || "").trim();
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      filter.$or = [{ firstName: rx }, { lastName: rx }, { admissionNumber: rx }];
    }
    const students = await Student.find(filter).select("admissionNumber firstName lastName class stream")
      .populate("class", "name").sort({ admissionNumber: 1 }).limit(300).lean();
    const ids = students.map((s) => s._id);
    const [ovs, billed] = await Promise.all([
      StudentFeeOverride.find({ fee: fee._id, student: { $in: ids } }).select("student mode reason").lean(),
      FeeInvoice.aggregate([
        { $match: { student: { $in: ids }, "lineItems.feeTypeId": fee._id } },
        { $group: { _id: "$student", n: { $sum: 1 } } },
      ]),
    ]);
    const ovBy = new Map(ovs.map((o) => [String(o.student), o]));
    const billedBy = new Map(billed.map((b) => [String(b._id), b.n]));
    res.json({
      optional: !!fee.optional,
      students: students.map((s) => ({
        id: String(s._id),
        admissionNumber: s.admissionNumber,
        name: `${s.firstName} ${s.lastName}`,
        className: `${s.class?.name || "—"}${s.stream ? ` ${s.stream}` : ""}`,
        mode: ovBy.get(String(s._id))?.mode || null,
        reason: ovBy.get(String(s._id))?.reason || "",
        billedTerms: billedBy.get(String(s._id)) || 0,
      })),
    });
  } catch (err) {
    send(res, err, "Failed to load students");
  }
};
