import School from "../models/School.js";
import CalendarEntry from "../models/CalendarEntry.js";
import Attendance from "../models/Attendance.js";

export const key = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
export const todayKey = () => key(new Date());
export const toDate = (k) => new Date(`${k}T00:00:00Z`);
export const addDays = (k, n) => new Date(toDate(k).getTime() + n * 864e5).toISOString().slice(0, 10);
export const isKey = (k) =>
  /^\d{4}-\d{2}-\d{2}$/.test(k) && !isNaN(toDate(k)) && toDate(k).toISOString().startsWith(k);
export const isWeekend = (k) => [0, 6].includes(toDate(k).getUTCDay());

// ±12h also matches older records saved at local midnight
export const between = (from, to = from) => ({
  $gte: new Date(toDate(from).getTime() - 432e5),
  $lt: new Date(toDate(to).getTime() + 432e5),
});
export const streamFilter = (s) => s || { $in: ["", null] };

export function termFor(school, k) {
  for (const y of school.academicYears)
    for (const t of y.terms)
      if (t.startDate && t.endDate && key(t.startDate) <= k && k <= key(t.endDate))
        return { year: y, term: t };
  return null;
}

export function termInfo(school, k) {
  const hit = termFor(school, k);
  if (!hit) return null;
  const opens = key(hit.term.startDate);
  const monday = addDays(opens, -((toDate(opens).getUTCDay() + 6) % 7));
  return {
    year: hit.year.year,
    term: hit.term.name,
    week: Math.floor((toDate(k) - toDate(monday)) / 6048e5) + 1,
    day: toDate(k).getUTCDay() || 7,
    opens,
    closes: key(hit.term.endDate),
  };
}

export const closure = (entries, k, classId, stream) =>
  entries.find(
    (e) => !e.attendanceRequired && e.start <= k && k <= e.end &&
      (!e.class || (String(e.class) === String(classId) && (!e.stream || e.stream === stream)))
  );

export const isSchoolDay = (school, entries, k, classId, stream) =>
  !isWeekend(k) && !!termFor(school, k) && !closure(entries, k, classId, stream);

export async function loadCalendar() {
  const [school, entries] = await Promise.all([School.getConfig(), CalendarEntry.find().lean()]);
  return { school, entries };
}

// school days from the start date up to `to` with no register
export function missingFrom({ school, entries }, recorded, classId, stream, to) {
  const out = [];
  if (!school.attendanceStartDate) return out;
  for (let k = school.attendanceStartDate; k <= to; k = addDays(k, 1))
    if (!recorded.has(k) && isSchoolDay(school, entries, k, classId, stream)) out.push(k);
  return out;
}

export async function missingDays(cal, classId, stream, to) {
  const docs = await Attendance.find({ class: classId, stream: streamFilter(stream) }).select("date").lean();
  return missingFrom(cal, new Set(docs.map((d) => key(d.date))), classId, stream, to);
}

const isComplete = (y) => y.terms.length > 0 && y.terms.every((t) => t.startDate && t.endDate);

// the previous year's terms moved 52 weeks, so weekdays stay the same
function shiftedTerms(prev, year) {
  const first = Math.min(...prev.terms.map((t) => t.startDate.getTime()));
  // add a week if 52 weeks still lands in the old year
  const days = new Date(first + 364 * 864e5).getUTCFullYear() < year ? 371 : 364;
  const shift = (d) => new Date(d.getTime() + days * 864e5);
  return prev.terms.map((t) => ({ name: t.name, startDate: shift(t.startDate), endDate: shift(t.endDate) }));
}

// drafts next year, refreshes untouched drafts and keeps the current term in step with the date
export async function runCalendarJobs() {
  const school = await School.getConfig();
  const today = todayKey();
  const thisYear = Number(today.slice(0, 4));
  const numeric = school.academicYears.filter((y) => /^\d{4}$/.test(y.year)).sort((a, b) => a.year - b.year);

  for (let i = 1; i < numeric.length; i++) {
    const prev = numeric[i - 1];
    const draft = numeric[i];
    if (!draft.isDraft || Number(draft.year) !== Number(prev.year) + 1 || !isComplete(prev)) continue;
    for (const next of shiftedTerms(prev, Number(draft.year))) {
      const term = draft.terms.find((t) => t.name === next.name);
      if (term) {
        term.startDate = next.startDate;
        term.endDate = next.endDate;
      }
    }
  }

  let last = numeric.at(-1);
  while (last && Number(last.year) <= thisYear && isComplete(last)) {
    const year = Number(last.year) + 1;
    school.academicYears.push({ year: String(year), isDraft: true, terms: shiftedTerms(last, year) });
    last = school.academicYears.at(-1);
  }

  const now = termFor(school, today);
  if (now) {
    school.academicYears.forEach((y) => {
      y.isCurrent = String(y._id) === String(now.year._id);
      y.terms.forEach((t) => (t.isCurrent = String(t._id) === String(now.term._id)));
    });
  }
  if (school.isModified()) await school.save();
}
