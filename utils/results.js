import Result from "../models/Result.js";
import Student from "../models/Student.js";
import StudentSubject from "../models/StudentSubject.js";
import { gradeFor } from "./assessment.js";
import { computeGrade } from "./grading.js";

export const idOf = (v) => String(v?._id ?? v);
export const round2 = (n) => Math.round(n * 100) / 100;

/** Subject policy first, then the class's general one; exams without one use the school scale */
export function gradeOf(exam, classId, value, system, subjectId) {
  if (value === null) return { grade: null };
  const mine = exam.gradings?.filter((g) => g.class === idOf(classId)) || [];
  const policy =
    (subjectId && mine.find((g) => g.subject === idOf(subjectId))) ||
    mine.find((g) => !g.subject);
  if (!policy) return { grade: computeGrade(value, system) };
  return gradeFor(value, policy.bands) || { grade: null };
}

/** Why an incomplete result needs no more marks: "absent", "exempt" or null */
export function excuseOf(result, exam) {
  const papers = result.paperScores || [];
  if (result.status !== "incomplete" || !papers.length) return null;

  const setup = exam.paperSetups?.find(
    (s) => s.class === idOf(result.class) && s.subject === idOf(result.subject)
  );
  const optional = new Set(
    (setup?.papers || []).filter((p) => p.required === false).map((p) => String(p._id))
  );
  if (papers.some((p) => p.state === "missing" && !optional.has(idOf(p.paperId)))) return null;
  // every part outside the papers must still be entered
  if ((result.scores?.length || 0) < exam.components.length - 1) return null;

  if (papers.some((p) => p.state === "absent")) return "absent";
  return papers.every((p) => p.state === "exempt") ? "exempt" : null;
}

/** Equal values share a position: 1, 1, 3 */
export function rankBy(rows, value, key) {
  const sorted = rows.filter((r) => value(r) !== null).sort((a, b) => value(b) - value(a));
  sorted.forEach((row, i) => {
    row[key] = i && value(row) === value(sorted[i - 1]) ? sorted[i - 1][key] : i + 1;
  });
  return sorted.length;
}

/** Overall mean, grade, points and positions for one class in one exam */
export async function standings(exam, classId, system) {
  const results = await Result.find({ exam: exam._id, class: classId })
    .setOptions({ withIncomplete: true })
    .lean();
  const ids = [...new Set(results.map((r) => idOf(r.student)))];
  const [students, picks] = await Promise.all([
    Student.find({ _id: { $in: ids } }).select("firstName lastName admissionNumber stream").lean(),
    StudentSubject.find({ student: { $in: ids }, academicYear: exam.academicYear }).lean(),
  ]);
  const picked = new Set(picks.map((p) => `${p.student}:${p.subject}`));
  const listed = (exam.subjects || []).filter((s) => s.class === idOf(classId));
  const everySubject = [...new Set(results.map((r) => idOf(r.subject)))];

  const rows = students.map((student) => {
    const mine = results.filter((r) => idOf(r.student) === idOf(student));
    const done = mine.filter((r) => r.status !== "incomplete");
    const expected = listed.length
      ? listed
          .filter((s) => !s.optional || picked.has(`${student._id}:${s.subject}`))
          .map((s) => s.subject)
      : everySubject;
    const pending = expected.filter((subject) => {
      const r = mine.find((x) => idOf(x.subject) === subject);
      return !r || (r.status === "incomplete" && excuseOf(r, exam) !== "exempt");
    }).length;
    const mean = done.length
      ? round2(done.reduce((t, r) => t + r.totalPercentage, 0) / done.length)
      : null;
    const points = done
      .map((r) => gradeOf(exam, classId, r.totalPercentage, system, r.subject).points)
      .filter((p) => typeof p === "number");

    return {
      id: idOf(student),
      name: `${student.firstName} ${student.lastName}`,
      admissionNumber: student.admissionNumber,
      stream: student.stream || "",
      subjects: done.length,
      pending,
      mean,
      grade: gradeOf(exam, classId, mean, system).grade,
      points: points.length ? points.reduce((a, b) => a + b, 0) : null,
      rank: null,
      streamRank: null,
      streamSize: null,
    };
  });

  const ranked = (r) => (r.pending ? null : r.mean);
  const size = rankBy(rows, ranked, "rank");
  for (const stream of new Set(rows.map((r) => r.stream))) {
    const group = rows.filter((r) => r.stream === stream);
    const count = rankBy(group, ranked, "streamRank");
    group.forEach((r) => (r.streamSize = count));
  }
  rows.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
  return { rows, size };
}
