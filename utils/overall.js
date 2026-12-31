import AssessmentConfig from "../models/AssessmentConfig.js";
import { gradeFor } from "./assessment.js";

export const OVERALL_METHODS = ["mean", "total", "points", "meanPoints", "competency", "none"];
const round2 = (n) => Math.round(n * 100) / 100;

/** adds the bands of each rule's overall grading policy */
export async function attachOverallPolicies(rules, academicYear) {
  const families = rules.map((r) => r.overall?.policy).filter(Boolean);
  if (!families.length) return rules;
  const found = await AssessmentConfig.find({
    family: { $in: families }, kind: "grading", purpose: "overall", status: "active", academicYear,
  }).lean();
  return rules.map((r) => {
    if (!r.overall?.policy || r.overall.bands) return r;
    const p = found.find((c) => String(c.family) === String(r.overall.policy));
    return p
      ? { ...r, overall: { ...r.overall, bands: p.bands, passMark: p.passMark, policyName: p.name, policyVersion: p.version } }
      : r;
  });
}

/** subjects: [{ subject, percentage, marks, outOf, points }] that are complete and counted */
export function overallOf(subjects, rule = {}, bands = null) {
  const cfg = rule.overall || {};
  const method = cfg.method || "mean";
  const weights = new Map((rule.weights || []).map((w) => [String(w.subject), w.weight]));
  const weightOf = (s) => weights.get(s.subject) ?? 1;

  let list = subjects;
  if (cfg.bestN) {
    const must = new Set((cfg.compulsory || []).map(String));
    const score = (s) => (["points", "meanPoints"].includes(method) ? s.points ?? -1 : s.percentage);
    const first = list.filter((s) => must.has(s.subject));
    const rest = list.filter((s) => !must.has(s.subject)).sort((a, b) => score(b) - score(a));
    list = [...first, ...rest.slice(0, Math.max(0, cfg.bestN - first.length))];
  }

  const sum = (items, f) => items.reduce((t, x) => t + f(x), 0);
  const enough = list.length >= (cfg.minSubjects || 1);
  const numeric = enough && !["competency", "none"].includes(method);
  const pointed = list.filter((s) => typeof s.points === "number");
  const counts = {};
  list.forEach((s) => s.grade && (counts[s.grade] = (counts[s.grade] || 0) + 1));

  const out = {
    method,
    mean: numeric ? round2(sum(list, (s) => s.percentage * weightOf(s)) / sum(list, weightOf)) : null,
    total: numeric ? round2(sum(list, (s) => s.marks * weightOf(s))) : null,
    totalOutOf: numeric ? round2(sum(list, (s) => s.outOf * weightOf(s))) : null,
    totalPoints: numeric && pointed.length ? round2(sum(pointed, (s) => s.points)) : null,
    meanPoints: numeric && pointed.length ? round2(sum(pointed, (s) => s.points * weightOf(s)) / sum(pointed, weightOf)) : null,
    counts,
    counted: list.map((s) => s.subject),
    value: null,
    grade: null,
    descriptor: null,
    remark: null,
  };
  out.value = { mean: out.mean, total: out.total, points: out.totalPoints, meanPoints: out.meanPoints }[method] ?? null;
  if (!enough || method === "none" || !bands) return out;

  let band = null;
  if (method === "competency") {
    const minOf = (code) => bands.find((b) => b.grade === code)?.min ?? -1;
    const [top] = Object.entries(counts).sort((a, b) => b[1] - a[1] || minOf(b[0]) - minOf(a[0]));
    if (top) band = bands.find((b) => b.grade === top[0]) || { grade: top[0] };
  } else if (out.value !== null) {
    band = gradeFor(out.value, bands);
  }
  out.grade = band?.grade ?? null;
  out.descriptor = band?.descriptor ?? null;
  out.remark = band?.description ?? null;
  return out;
}

/** most frequent level per subject and overall, without percentages */
export function competencySummary(results) {
  const top = (ratings) => {
    const map = new Map();
    for (const r of ratings) {
      const row = map.get(r.code) || { code: r.code, label: r.label, points: r.points, count: 0 };
      row.count++;
      map.set(r.code, row);
    }
    return [...map.values()].sort((a, b) => b.count - a.count || (b.points ?? 0) - (a.points ?? 0))[0] || null;
  };
  const all = results.flatMap((r) =>
    r.ratings.map((x) => ({ criterion: x.criterion, code: x.code, label: x.label, points: x.points, subject: r.subject?.name }))
  );
  const scored = all.filter((r) => typeof r.points === "number");
  const high = Math.max(...scored.map((r) => r.points));
  const low = Math.min(...scored.map((r) => r.points));
  return {
    overall: top(all),
    subjects: results.map((r) => ({ subject: r.subject?.name, level: top(r.ratings), comment: r.comment })),
    strengths: high > low ? scored.filter((r) => r.points === high) : [],
    improvements: high > low ? scored.filter((r) => r.points === low) : [],
  };
}
