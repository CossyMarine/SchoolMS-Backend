import Result from "../models/Result.js";
import Student from "../models/Student.js";
import StudentSubject from "../models/StudentSubject.js";
import ResultRule, { ruleFor } from "../models/ResultRule.js";
import { gradeFor } from "./assessment.js";
import { computeGrade } from "./grading.js";

export const idOf = (v) => String(v?._id ?? v);
export const round2 = (n) => Math.round(n * 100) / 100;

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

export async function standings(exam, classId, system) {
  const [results, rules] = await Promise.all([
    Result.find({ exam: exam._id, class: classId }).setOptions({ withIncomplete: true }).lean(),
    exam.status === "approved"
      ? exam.resultRules || []
      : ResultRule.find({ academicYear: exam.academicYear }).lean(),
  ]);
  const rule = ruleFor(rules, classId);
  const excluded = new Set((rule.excluded || []).map(String));
  const weights = new Map((rule.weights || []).map((w) => [String(w.subject), w.weight]));
  const weightOf = (subject) => weights.get(idOf(subject)) ?? 1;

  const ids = [...new Set(results.map((r) => idOf(r.student)))];
  const [students, picks] = await Promise.all([
    Student.find({ _id: { $in: ids } }).select("firstName lastName admissionNumber stream gender").lean(),
    StudentSubject.find({ student: { $in: ids }, academicYear: exam.academicYear }).lean(),
  ]);
  const picked = new Set(picks.map((p) => `${p.student}:${p.subject}`));
  const listed = (exam.subjects || []).filter((s) => s.class === idOf(classId));
  const everySubject = [...new Set(results.map((r) => idOf(r.subject)))];

  const rows = students.map((student) => {
    const mine = results.filter((r) => idOf(r.student) === idOf(student));
    const done = mine.filter((r) => r.status !== "incomplete");
    const counted = done.filter((r) => !excluded.has(idOf(r.subject)));
    const expected = listed.length
      ? listed.filter((s) => !s.optional || picked.has(`${student._id}:${s.subject}`)).map((s) => s.subject)
      : everySubject;
    const pending = expected.filter((subject) => {
      if (excluded.has(subject)) return false;
      const r = mine.find((x) => idOf(x.subject) === subject);
      return !r || (r.status === "incomplete" && excuseOf(r, exam) !== "exempt");
    }).length;
    const total = counted.reduce((t, r) => t + weightOf(r.subject), 0);
    const mean = total
      ? round2(counted.reduce((t, r) => t + r.totalPercentage * weightOf(r.subject), 0) / total)
      : null;
    const points = counted
      .map((r) => gradeOf(exam, classId, r.totalPercentage, system, r.subject).points)
      .filter((p) => typeof p === "number");

    return {
      id: idOf(student),
      name: `${student.firstName} ${student.lastName}`,
      admissionNumber: student.admissionNumber,
      stream: student.stream || "",
      gender: student.gender || "",
      subjects: done.length,
      pending,
      mean,
      grade: gradeOf(exam, classId, mean, system).grade,
      points: points.length ? points.reduce((a, b) => a + b, 0) : null,
      rank: null,
      streamRank: null,
      streamSize: null,
      genderRank: null,
    };
  });

  const ranked = (r) => (r.pending ? null : r.mean);
  const within = (field, key, sizeKey) => {
    for (const value of new Set(rows.map((r) => r[field]))) {
      const group = rows.filter((r) => r[field] === value);
      const count = rankBy(group, ranked, key);
      if (sizeKey) group.forEach((r) => (r[sizeKey] = count));
    }
  };
  let size = 0;
  if (rule.classPosition !== false) size = rankBy(rows, ranked, "rank");
  if (rule.streamPosition !== false) within("stream", "streamRank", "streamSize");
  if (rule.genderPosition) within("gender", "genderRank");
  rows.sort((a, b) => (b.mean ?? -1) - (a.mean ?? -1));
  return { rows, size };
}
