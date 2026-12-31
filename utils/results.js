import Result from "../models/Result.js";
import Student from "../models/Student.js";
import StudentSubject from "../models/StudentSubject.js";
import Class from "../models/Class.js";
import ExamStanding from "../models/ExamStanding.js";
import ResultRule, { ruleFor } from "../models/ResultRule.js";
import { gradeWith, resolvePolicy } from "./grading.js";
import { attachOverallPolicies, overallOf } from "./overall.js";

export const idOf = (v) => String(v?._id ?? v);
export const round2 = (n) => Math.round(n * 100) / 100;

export function gradeOf(exam, classId, value, _system, subjectId) {
  return gradeWith(exam.gradings, { classId, subjectId, value });
}

/** Why an incomplete result needs no more marks: "absent", "exempt" or null */
export function excuseOf(result, exam) {
  if (result.status !== "incomplete") return null;
  if (result.excuse !== undefined) return result.excuse || null;

  // results saved before excuses were stored
  const papers = result.paperScores || [];
  if (!papers.length) return null;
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

/** method: competition 1,1,3 | dense 1,1,2 | ordinal 1,2,3 */
export function rankBy(rows, value, key, method = "competition") {
  const sorted = rows
    .filter((r) => value(r) !== null && value(r) !== undefined)
    .sort((a, b) => value(b) - value(a) || String(a.name || "").localeCompare(String(b.name || "")));
  sorted.forEach((row, i) => {
    const prev = sorted[i - 1];
    const tie = prev && value(row) === value(prev);
    if (method === "ordinal") row[key] = i + 1;
    else if (tie) row[key] = prev[key];
    else row[key] = method === "dense" ? (prev ? prev[key] + 1 : 1) : i + 1;
  });
  return sorted.length;
}

/** every class of an exam, with all rankings */
export async function examStandings(exam) {
  const classIds = exam.classes.map(idOf);
  const [results, liveRules, classes] = await Promise.all([
    Result.find({ exam: exam._id }).setOptions({ withIncomplete: true }).populate("subject", "name").lean(),
    exam.status === "approved"
      ? exam.resultRules || []
      : ResultRule.find({ academicYear: exam.academicYear }).lean(),
    Class.find({ _id: { $in: classIds } }).select("name level").lean(),
  ]);
  const rules = await attachOverallPolicies(liveRules, exam.academicYear);
  const ids = [...new Set(results.map((r) => idOf(r.student)))];
  const [students, picks] = await Promise.all([
    Student.find({ _id: { $in: ids } }).select("firstName lastName admissionNumber stream gender").lean(),
    StudentSubject.find({ student: { $in: ids }, academicYear: exam.academicYear }).lean(),
  ]);
  const picked = new Set(picks.map((p) => `${p.student}:${p.subject}`));
  const studentById = new Map(students.map((s) => [idOf(s), s]));
  const all = [];

  for (const classId of classIds) {
    const inClass = results.filter((r) => idOf(r.class) === classId);
    if (!inClass.length) continue;

    const rule = ruleFor(rules, classId);
    const settings = rule.ranking || {};
    const include = settings.include || {};
    const tie = settings.method || "competition";
    const excluded = new Set((rule.excluded || []).map(String));
    const outside = new Set((settings.excludedStudents || []).map(String));
    const general = resolvePolicy(exam.gradings, classId);
    const method = rule.overall?.method || "mean";
    const bands =
      rule.overall?.bands ||
      (!rule.overall?.policy && ["mean", "competency"].includes(method) ? general?.bands : null);
    const passMark = rule.overall?.bands ? rule.overall.passMark : bands ? general?.passMark : null;
    const listed = (exam.subjects || []).filter((s) => s.class === classId);
    const everySubject = [...new Set(inClass.map((r) => idOf(r.subject)))];
    const level = classes.find((c) => idOf(c) === classId)?.level || "";

    const rows = [...new Set(inClass.map((r) => idOf(r.student)))]
      .filter((id) => studentById.has(id))
      .map((id) => {
        const student = studentById.get(id);
        const mine = inClass.filter((r) => idOf(r.student) === id);
        const done = mine.filter((r) => r.status !== "incomplete");
        const expected = listed.length
          ? listed.filter((s) => !s.optional || picked.has(`${id}:${s.subject}`)).map((s) => s.subject)
          : everySubject;

        let incomplete = 0;
        let absent = 0;
        for (const subject of expected.filter((s) => !excluded.has(s))) {
          const r = mine.find((x) => idOf(x.subject) === subject);
          if (!r) incomplete++;
          else if (r.status === "incomplete") {
            const excuse = excuseOf(r, exam);
            if (excuse === "absent") absent++;
            else if (excuse !== "exempt") incomplete++;
          }
        }

        const subjectResults = mine.map((r) => {
          const subject = idOf(r.subject);
          const complete = r.status !== "incomplete";
          const band = complete ? gradeOf(exam, classId, r.totalPercentage, null, subject) : {};
          return {
            resultId: idOf(r),
            subject,
            subjectName: r.subject?.name || "",
            status: r.status || "complete",
            excuse: excuseOf(r, exam),
            percentage: complete ? r.totalPercentage : null,
            marks: complete ? r.marks ?? r.totalPercentage : null,
            outOf: r.outOf ?? 100,
            grade: complete ? r.grade || band.grade : null,
            descriptor: r.descriptor ?? band.descriptor ?? null,
            points: complete ? r.points ?? band.points ?? null : null,
            retaken: !!r.retaken,
            exempt: r.excuse === "exempt" || !!r.flags?.includes("exempt"),
            position: null,
            streamPosition: null,
          };
        });

        const overall = overallOf(
          subjectResults.filter((s) => s.percentage !== null && !excluded.has(s.subject)),
          rule,
          bands
        );
        const eligible =
          !outside.has(id) &&
          (include.incomplete || !incomplete) &&
          (include.absent || !absent) &&
          (include.exempt !== false || !subjectResults.some((s) => s.exempt)) &&
          (include.retake !== false || !subjectResults.some((s) => s.retaken));

        return {
          id,
          class: classId,
          level,
          name: `${student.firstName} ${student.lastName}`,
          admissionNumber: student.admissionNumber,
          stream: student.stream || "",
          gender: student.gender || "",
          subjects: done.length,
          pending: incomplete + absent,
          eligible,
          method: overall.method,
          value: overall.value,
          mean: overall.mean,
          total: overall.total,
          totalOutOf: overall.totalOutOf,
          points: overall.totalPoints,
          meanPoints: overall.meanPoints,
          grade: overall.grade,
          descriptor: overall.descriptor,
          suggestedRemark: overall.remark || "",
          passed: typeof passMark === "number" && overall.value !== null ? overall.value >= passMark : null,
          counts: overall.counts,
          gradeMissing: !!(rule.overall?.policy && !rule.overall.bands),
          basis: `${method}:${rule.overall?.policy || general?.family || general?.name || classId}:${rule.overall?.bestN || 0}`,
          showLevel: !!settings.level,
          showSchool: !!settings.school,
          tie,
          rank: null, classRank: null, classSize: 0,
          streamRank: null, streamSize: null,
          genderRank: null, genderSize: null,
          levelRank: null, levelSize: null,
          schoolRank: null, schoolSize: null,
          groupRanks: [],
          subjectResults,
        };
      });

    const ranked = (r) => (r.eligible ? r.value : null);
    const within = (field, key, sizeKey) => {
      for (const v of new Set(rows.map((r) => r[field]))) {
        const group = rows.filter((r) => r[field] === v);
        const count = rankBy(group, ranked, key, tie);
        group.forEach((r) => (r[sizeKey] = count));
      }
    };
    if (rule.classPosition !== false) {
      const count = rankBy(rows, ranked, "classRank", tie);
      rows.forEach((r) => {
        r.rank = r.classRank;
        r.classSize = count;
      });
    }
    if (rule.streamPosition !== false) within("stream", "streamRank", "streamSize");
    if (rule.genderPosition) within("gender", "genderRank", "genderSize");

    for (const g of settings.groups || []) {
      const members = new Set((g.students || []).map(String));
      const list = rows.filter((r) => members.has(r.id)).map((r) => ({ name: r.name, row: r, v: ranked(r) }));
      const of = rankBy(list, (x) => x.v, "pos", tie);
      list.forEach((x) => x.row.groupRanks.push({ name: g.name, rank: x.pos ?? null, of }));
    }

    if (rule.subjectPosition !== false) {
      for (const subject of everySubject) {
        const entries = rows
          .filter((r) => !outside.has(r.id))
          .flatMap((r) =>
            r.subjectResults
              .filter((s) => s.subject === subject && (include.retake !== false || !s.retaken))
              .map((s) => ({ name: r.name, stream: r.stream, s }))
          );
        rankBy(entries, (e) => e.s.percentage, "pos", tie);
        entries.forEach((e) => (e.s.position = e.pos ?? null));
        if (rule.streamPosition === false) continue;
        for (const stream of new Set(entries.map((e) => e.stream))) {
          const group = entries.filter((e) => e.stream === stream);
          rankBy(group, (e) => e.s.percentage, "streamPos", tie);
          group.forEach((e) => (e.s.streamPosition = e.streamPos ?? null));
        }
      }
    }
    all.push(...rows);
  }

  // level and school ranks only compare learners graded on the same basis
  const across = (flag, keyOf, rankKey, sizeKey) => {
    const groups = new Map();
    for (const r of all.filter((x) => x[flag])) {
      const key = keyOf(r);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    for (const group of groups.values()) {
      const count = rankBy(group, (r) => (r.eligible ? r.value : null), rankKey, group[0].tie);
      group.forEach((r) => (r[sizeKey] = count));
    }
  };
  across("showLevel", (r) => `${r.level}|${r.basis}`, "levelRank", "levelSize");
  across("showSchool", (r) => r.basis, "schoolRank", "schoolSize");
  return all;
}

/** one class: the published snapshot once approved, otherwise calculated live */
export async function standings(exam, classId) {
  let rows = [];
  if (exam.status === "approved") {
    const saved = await ExamStanding.find({ exam: exam._id, class: idOf(classId), revision: exam.revision || 1 }).lean();
    rows = saved.map((s) => s.row);
  }
  if (!rows.length) rows = (await examStandings(exam)).filter((r) => r.class === idOf(classId));
  rows.sort((a, b) => (b.value ?? b.mean ?? -1) - (a.value ?? a.mean ?? -1));
  return { rows, size: rows[0]?.classSize ?? rows.filter((r) => r.rank).length };
}
