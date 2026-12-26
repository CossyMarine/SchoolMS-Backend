import School from "../models/School.js";
import Student from "../models/Student.js";
import Sponsorship from "../models/Sponsorship.js";
import { listPeriods, currentPeriod } from "./feePlanner.js";
import { cmpPeriod } from "./sponsorCover.js";

export async function closeExited(actor) {
  const open = await Sponsorship.find({ open: true });
  if (!open.length) return;
  const gone = await Student.find({
    _id: { $in: open.map((r) => r.student) },
    status: { $in: ["transferred", "graduated", "archived"] },
  }).select("status").lean();
  const status = new Map(gone.map((s) => [String(s._id), s.status]));
  const cur = currentPeriod(listPeriods(await School.getConfig()));

  for (const r of open) {
    const left = status.get(String(r.student));
    if (!left) continue;
    const last = cur && { academicYear: cur.year, term: cur.term };
    if (last && (!r.endsAt?.academicYear || cmpPeriod(r.endsAt, last) > 0)) r.endsAt = last;
    Object.assign(r, {
      open: false, closedAt: new Date(), closedBy: actor?._id,
      closeKind: "exit", closeReason: `Student ${left}`,
    });
    await r.save();
  }
}
