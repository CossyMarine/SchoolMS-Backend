const blank = (v) => v === undefined || v === null || v === "";
const HELD = ["absent", "exempt", "incomplete", "retake"];
const round2 = (n) => Math.round(n * 100) / 100;

export const activePapers = (papers = []) => papers.filter((p) => p.active !== false);

function validateGrading(c) {
  const top = c.purpose === "overall" ? c.scaleMax || 100 : 100;
  const bands = c.bands || [];
  if (!bands.length || bands.some((b) => !b.grade || blank(b.min) || !(b.min >= 0 && b.min <= top))) {
    return `Each band needs a grade and a minimum from 0 to ${top}`;
  }
  if (new Set(bands.map((b) => b.min)).size !== bands.length) return "Two bands start at the same mark";
  if (new Set(bands.map((b) => b.grade.trim().toLowerCase())).size !== bands.length) return "Grade codes must be different";
  const sorted = [...bands].sort((a, b) => a.min - b.min);
  if (sorted[0].min !== 0) return "One band must start at 0";
  for (const [i, b] of sorted.entries()) {
    if (blank(b.max)) continue;
    const next = sorted[i + 1];
    if (b.max < b.min || b.max > top) return `Check the maximum for ${b.grade}`;
    if (next && b.max >= next.min) return `${b.grade} overlaps ${next.grade}`;
    if (next && next.min - b.max > 1) return `There is a gap between ${b.grade} and ${next.grade}`;
    if (!next && b.max !== top) return `The highest band must end at ${top}`;
  }
  const optionalPass = c.purpose === "overall" || ["competency", "rubric", "descriptive"].includes(c.scale);
  if (optionalPass && blank(c.passMark)) return null;
  return !blank(c.passMark) && c.passMark >= 0 && c.passMark <= top ? null : `Enter a pass mark from 0 to ${top}`;
}

export function validateConfig(c) {
  if (!c.name?.trim()) return "Enter a name";
  if (!c.academicYear) return "Enter the academic year";
  if (c.kind === "grading") return validateGrading(c);

  if (!c.subject) return "Choose a subject";
  if (!c.classes?.length) return "Choose at least one class";
  const papers = activePapers(c.papers);
  if (!papers.length) return "Add at least one active paper";
  if (papers.some((p) => !p.name?.trim() || !(p.maxScore > 0))) return "Each paper needs a name and maximum marks";
  if (new Set(papers.map((p) => p.name.trim().toLowerCase())).size !== papers.length) return "Paper names must be different";
  if (!blank(c.outOf) && !(c.outOf > 0)) return "The subject total must be above 0";
  if (c.method === "weighted") {
    const sum = papers.reduce((t, p) => t + (p.weight || 0), 0);
    if (papers.some((p) => !(p.weight > 0)) || Math.abs(sum - 100) > 0.001) return `Weights must add up to 100% (now ${sum}%)`;
  }
  if (c.method === "bestOf" && !(Number.isInteger(c.bestOf) && c.bestOf >= 1 && c.bestOf <= papers.length)) {
    return "Choose how many of the best papers count";
  }
  return null;
}

/** one row per paper with its state; `previous` keeps the retake history */
export function paperRows(papers, sent = [], previous = []) {
  return papers.map((p) => {
    const m = sent.find((x) => String(x.paperId) === String(p._id));
    const old = previous.find((x) => String(x.paperId) === String(p._id));
    const state = HELD.includes(m?.state) ? m.state : blank(m?.score) ? "missing" : "entered";
    return {
      paperId: p._id, name: p.name, type: p.type, maxScore: p.maxScore, state,
      score: state === "entered" ? Number(m.score) : undefined,
      retaken: !!(m?.retaken || old?.retaken || old?.state === "retake"),
    };
  });
}

/** why something without a mark needs no more entry: "absent", "exempt" or "" */
export function excuseFor(states) {
  if (!states.length || states.some((s) => !["absent", "exempt"].includes(s))) return "";
  return states.includes("absent") ? "absent" : "exempt";
}

/** marks = { paperIndexOrId: score }. A blank optional paper is left out and the rest rescaled. */
export function calculate(config, marks) {
  const rows = activePapers(config.papers).map((p, i) => ({ p, score: marks[p._id] ?? marks[i] }));
  const invalid = rows.find((r) => !blank(r.score) && !(Number(r.score) >= 0 && Number(r.score) <= r.p.maxScore));
  if (invalid) return { error: `${invalid.p.name} must be between 0 and ${invalid.p.maxScore}` };

  const missing = rows.filter((r) => r.p.required !== false && blank(r.score)).map((r) => r.p.name);
  const taken = rows.filter((r) => !blank(r.score));
  // exempt papers were already removed, so "best of" can't ask for more papers than remain
  const needed = config.method === "bestOf" ? Math.min(config.bestOf, rows.length) : 1;
  if (missing.length || !taken.length || taken.length < needed) {
    return { complete: false, missing, percentage: null, marks: null };
  }

  const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);
  const pct = (r) => (Number(r.score) / r.p.maxScore) * 100;
  let value;
  if (config.method === "total") {
    value = (sum(taken, (r) => Number(r.score)) / sum(taken, (r) => r.p.maxScore)) * 100;
  } else if (config.method === "weighted") {
    value = sum(taken, (r) => pct(r) * r.p.weight) / sum(taken, (r) => r.p.weight);
  } else if (config.method === "average") {
    value = sum(taken, pct) / taken.length;
  } else {
    const best = taken.map(pct).sort((a, b) => b - a).slice(0, config.bestOf);
    value = sum(best, (x) => x) / best.length;
  }
  const percentage = round2(value);
  return { complete: true, missing: [], percentage, marks: round2((percentage * (config.outOf || 100)) / 100) };
}

export const gradeFor = (value, bands) =>
  [...bands].sort((a, b) => b.min - a.min).find((b) => value >= b.min) || null;
