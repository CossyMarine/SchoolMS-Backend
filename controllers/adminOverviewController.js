// controllers/adminOverviewController.js
// One round-trip that feeds the whole admin Overview page.
// GET /api/admin/overview?classId=   (classId optional — scopes KPIs/charts/lists, not the class table)
import mongoose from "mongoose";
import Student from "../models/Student.js";
import Class from "../models/Class.js";
import Teacher from "../models/Teacher.js";
import User from "../models/User.js";
import School from "../models/School.js";
import Subject from "../models/Subject.js";
import FeeInvoice from "../models/FeeInvoice.js";
import Payment from "../models/Payment.js";
import Attendance from "../models/Attendance.js";
import Exam from "../models/Exam.js";
import Result from "../models/Result.js";
import AuditLog from "../models/AuditLog.js";
import { feeContext } from "../utils/feeDue.js";

const DAY = 864e5;
const WEEKS = 8;
const ATT_WINDOW_DAYS = 90;
const MIN_ATT_DAYS = 5; // ignore students with too few recorded days on the watchlist
const LOW_ATT = 85;

const sum = (a, f) => a.reduce((t, x) => t + f(x), 0);
const avg = (a) => (a.length ? a.reduce((t, x) => t + x, 0) / a.length : null);
const r1 = (n) => Math.round(n * 10) / 10;
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

const classCapacity = (c) => {
  if (c.streams?.length) {
    const total = c.streams.reduce((a, s) => a + (s.capacity || 0), 0);
    return total > 0 ? total : null;
  }
  return c.capacity || null;
};

// school fees per student; a term counts as owed once it has started
const feesByStudent = (invoices, isUpcoming) => {
  const map = new Map();
  for (const i of invoices) {
    const due = !isUpcoming(i);
    for (const li of i.lineItems) {
      if (li.separate) continue;
      const key = String(i.student);
      const f = map.get(key) || { billed: 0, paid: 0, duePaid: 0, balance: 0 };
      f.paid += li.amountPaid;
      if (due) {
        f.billed += li.amountExpected;
        f.duePaid += li.amountPaid;
        f.balance += Math.max(0, li.amountExpected - li.amountPaid);
      }
      map.set(key, f);
    }
  }
  return map;
};

export const getAdminOverview = async (req, res) => {
  try {
    const { classId } = req.query;
    if (classId && !mongoose.isValidObjectId(classId)) {
      return res.status(400).json({ message: "Invalid class" });
    }

    const school = await School.getConfig();
    const academicYear = school.academicYears.find((y) => y.isCurrent)?.year || null;
    const yearFilter = academicYear ? { academicYear } : {};

    const now = Date.now();
    const attSince = new Date(now - ATT_WINDOW_DAYS * DAY);
    const endOfToday = new Date();
    endOfToday.setHours(24, 0, 0, 0);
    const payFrom = new Date(endOfToday.getTime() - WEEKS * 7 * DAY);

    const [classes, students, teachers, staff, invoices, ctx, attRows, exams, activity] = await Promise.all([
      Class.find().sort({ order: 1, name: 1 }).lean(),
      Student.find({ status: "active" }).select("admissionNumber firstName lastName class stream").lean(),
      Teacher.find({ isActive: true }).populate("user", "fullName").lean(),
      User.find({ role: { $in: ["admin", "teacher", "librarian", "moderator", "kitchen", "gate"] } })
        .select("fullName role moderatorTitle isActive")
        .sort({ role: 1, fullName: 1 })
        .lean(),
      FeeInvoice.find(yearFilter)
        .select("student academicYear term lineItems.amountExpected lineItems.amountPaid lineItems.separate")
        .lean(),
      feeContext(),
      Attendance.aggregate([
        { $match: { date: { $gte: attSince } } },
        { $unwind: "$records" },
        {
          $group: {
            _id: "$records.student",
            days: { $sum: 1 },
            present: { $sum: { $cond: [{ $in: ["$records.status", ["present", "late"]] }, 1, 0] } },
          },
        },
      ]),
      Exam.find({ status: "approved", ...yearFilter }).select("_id").lean(),
      AuditLog.find({ action: { $ne: "USER_LOGIN" } }).sort({ createdAt: -1 }).limit(8).lean(),
    ]);

    const examIds = exams.map((e) => e._id);

    const [studentMeans, subjectMeans] = await Promise.all([
      examIds.length
        ? Result.aggregate([
            { $match: { exam: { $in: examIds } } },
            { $group: { _id: "$student", mean: { $avg: "$totalPercentage" } } },
          ])
        : [],
      examIds.length
        ? Result.aggregate([
            {
              $match: {
                exam: { $in: examIds },
                ...(classId ? { class: new mongoose.Types.ObjectId(classId) } : {}),
              },
            },
            { $group: { _id: "$subject", mean: { $avg: "$totalPercentage" } } },
          ])
        : [],
    ]);

    const subjectDocs = await Subject.find({ _id: { $in: subjectMeans.map((s) => s._id) } })
      .select("name")
      .lean();
    const subjectName = new Map(subjectDocs.map((s) => [String(s._id), s.name]));

    const feeBy = feesByStudent(invoices, ctx.isUpcoming);
    const attBy = new Map(attRows.map((a) => [String(a._id), a]));
    const meanBy = new Map(studentMeans.map((m) => [String(m._id), m.mean]));
    const classById = new Map(classes.map((c) => [String(c._id), c]));

    // One flat row per active student — everything else is derived from these.
    const rows = students.map((s) => {
      const id = String(s._id);
      const f = feeBy.get(id);
      const a = attBy.get(id);
      const cls = classById.get(String(s.class));
      return {
        id,
        admissionNumber: s.admissionNumber,
        name: `${s.firstName} ${s.lastName}`,
        classId: String(s.class),
        className: cls ? `${cls.name}${s.stream ? ` ${s.stream}` : ""}` : "—",
        hasInvoice: !!f,
        billed: f?.billed || 0,
        paid: f?.paid || 0,
        duePaid: f?.duePaid || 0,
        balance: f?.balance || 0,
        attDays: a?.days || 0,
        attPresent: a?.present || 0,
        attPct: a ? pct(a.present, a.days) : null,
        mean: meanBy.has(id) ? r1(meanBy.get(id)) : null,
      };
    });

    const scoped = classId ? rows.filter((r) => r.classId === classId) : rows;

    /* ---------- class teachers ---------- */
    const teachersByClass = new Map();
    teachers.forEach((t) => {
      const cid = t.classTeacherOf?.class && String(t.classTeacherOf.class);
      if (!cid) return;
      if (!teachersByClass.has(cid)) teachersByClass.set(cid, []);
      teachersByClass.get(cid).push({ name: t.user?.fullName || "—", stream: t.classTeacherOf.stream || "" });
    });

    /* ---------- class table (always every class) ---------- */
    const classTable = classes.map((c) => {
      const id = String(c._id);
      const mine = rows.filter((r) => r.classId === id);
      const assigned = teachersByClass.get(id) || [];
      const wholeClassCovered = assigned.some((t) => !t.stream);
      const missingStreams = wholeClassCovered
        ? []
        : c.streams?.length
          ? c.streams.filter((st) => !assigned.some((t) => t.stream === st.name)).map((st) => st.name)
          : assigned.length
            ? []
            : [""];
      const billed = sum(mine, (r) => r.billed);
      const paid = sum(mine, (r) => r.paid);
      const days = sum(mine, (r) => r.attDays);
      const means = mine.filter((r) => r.mean !== null).map((r) => r.mean);
      return {
        id,
        name: c.name,
        level: c.level,
        enrolled: mine.length,
        capacity: classCapacity(c),
        teachers: assigned,
        hasTeacherGap: missingStreams.length > 0,
        billed,
        collected: paid,
        arrears: sum(mine, (r) => r.balance),
        collectionRate: billed ? pct(sum(mine, (r) => r.duePaid), billed) : null,
        attendance: days ? pct(sum(mine, (r) => r.attPresent), days) : null,
        meanScore: means.length ? r1(avg(means)) : null,
      };
    });

    /* ---------- KPIs (scoped) ---------- */
    const billed = sum(scoped, (r) => r.billed);
    const collected = sum(scoped, (r) => r.paid);
    const attDaysTotal = sum(scoped, (r) => r.attDays);
    const scopedMeans = scoped.filter((r) => r.mean !== null);
    const activeStaff = staff.filter((s) => s.isActive !== false);

    const kpis = {
      students: scoped.length,
      classes: classId ? 1 : classes.length,
      staffTotal: staff.length,
      staffActive: activeStaff.length,
      billed,
      collected,
      arrears: sum(scoped, (r) => r.balance),
      owing: scoped.filter((r) => r.balance > 0).length,
      collectionRate: pct(sum(scoped, (r) => r.duePaid), billed),
      attendance: attDaysTotal ? pct(sum(scoped, (r) => r.attPresent), attDaysTotal) : null,
      meanScore: scopedMeans.length ? r1(avg(scopedMeans.map((r) => r.mean))) : null,
      markedStudents: scopedMeans.length,
    };

    /* ---------- grade distribution (configured subject grades) ---------- */
    const gradeRows = examIds.length
      ? await Result.aggregate([
          {
            $match: {
              exam: { $in: examIds },
              student: { $in: scoped.map((r) => new mongoose.Types.ObjectId(r.id)) },
              grade: { $ne: null },
            },
          },
          { $group: { _id: "$grade", count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ])
      : [];
    const grades = Object.fromEntries(gradeRows.map((g) => [g._id, g.count]));

    /* ---------- fee status ---------- */
    const invoiced = scoped.filter((r) => r.hasInvoice && r.billed > 0);
    const payStatus = {
      cleared: invoiced.filter((r) => r.balance <= 0).length,
      none: invoiced.filter((r) => r.balance > 0 && r.paid === 0).length,
      partial: invoiced.filter((r) => r.balance > 0 && r.paid > 0).length,
      noInvoice: scoped.length - invoiced.length,
    };

    /* ---------- weekly collection (last 8 weeks, completed payments only) ---------- */
    const scopedIds = new Set(scoped.map((r) => r.id));
    const payments = await Payment.find({ status: "completed", createdAt: { $gte: payFrom } })
      .select("amount student createdAt")
      .lean();
    const weekly = Array.from({ length: WEEKS }, (_, i) => ({
      start: new Date(endOfToday.getTime() - (WEEKS - i) * 7 * DAY),
      amount: 0,
    }));
    payments.forEach((p) => {
      if (!scopedIds.has(String(p.student))) return;
      const idx = WEEKS - 1 - Math.floor((endOfToday.getTime() - new Date(p.createdAt).getTime()) / (7 * DAY));
      if (idx >= 0 && idx < WEEKS) weekly[idx].amount += p.amount;
    });

    /* ---------- lists ---------- */
    const pick = (r, extra) => ({ id: r.id, admissionNumber: r.admissionNumber, name: r.name, className: r.className, ...extra });

    const topArrears = scoped
      .filter((r) => r.balance > 0)
      .sort((a, b) => b.balance - a.balance)
      .slice(0, 8)
      .map((r) => pick(r, { balance: r.balance }));

    const topPerformers = scopedMeans
      .slice()
      .sort((a, b) => b.mean - a.mean)
      .slice(0, 5)
      .map((r) => pick(r, { mean: r.mean }));

    const attendanceWatch = scoped
      .filter((r) => r.attDays >= MIN_ATT_DAYS)
      .sort((a, b) => a.attPct - b.attPct)
      .slice(0, 5)
      .map((r) => pick(r, { attPct: r.attPct }));

    /* ---------- alerts (school-wide, like the prototype) ---------- */
    const alerts = {
      classesWithoutTeacher: classTable.filter((c) => c.hasTeacherGap).map((c) => c.name),
      paidNothing: rows.filter((r) => r.hasInvoice && r.billed > 0 && r.paid === 0).length,
      lowAttendance: rows.filter((r) => r.attDays >= MIN_ATT_DAYS && r.attPct < LOW_ATT).length,
      noMarks: rows.filter((r) => r.mean === null).length,
      inactiveStaff: staff.filter((s) => s.isActive === false).map((s) => s.fullName),
      overCapacity: classTable.filter((c) => c.capacity && c.enrolled > c.capacity).map((c) => c.name),
    };

    /* ---------- staff snapshot ---------- */
    const roleCounts = {};
    staff.forEach((s) => {
      roleCounts[s.role] = (roleCounts[s.role] || 0) + 1;
    });

    res.json({
      academicYear,
      attendanceWindowDays: ATT_WINDOW_DAYS,
      lowAttendanceThreshold: LOW_ATT,
      kpis,
      weekly,
      classTable,
      grades,
      subjects: subjectMeans
        .map((s) => ({ name: subjectName.get(String(s._id)) || "Subject", mean: r1(s.mean) }))
        .sort((a, b) => b.mean - a.mean),
      payStatus,
      topArrears,
      topPerformers,
      attendanceWatch,
      alerts,
      staff: {
        roleCounts,
        list: staff.slice(0, 6).map((s) => ({
          id: s._id,
          fullName: s.fullName,
          role: s.role,
          moderatorTitle: s.moderatorTitle,
          isActive: s.isActive !== false,
        })),
      },
      activity: activity.map((a) => ({ id: a._id, actorName: a.actorName, action: a.action, at: a.createdAt })),
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load overview", error: err.message });
  }
};
