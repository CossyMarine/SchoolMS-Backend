const blank = (v) => v === undefined || v === null || v === "";

export function validateConfig(c) {
  if (!c.name?.trim()) return "Enter a name";
  if (!c.academicYear) return "Enter the academic year";

  if (c.kind === "grading") {
    const mins = (c.bands || []).map((b) => b.min);
    if (!mins.length || c.bands.some((b) => !b.grade || !(b.min >= 0 && b.min <= 100))) return "Each band needs a grade and a minimum from 0 to 100";
    if (new Set(mins).size !== mins.length) return "Two bands start at the same mark";
    if (!mins.includes(0)) return "One band must start at 0";
    return c.passMark >= 0 && c.passMark <= 100 ? null : "Enter a pass mark from 0 to 100";
  }

  if (!c.subject) return "Choose a subject";
  if (!c.classes?.length) return "Choose at least one class";
  const papers = c.papers || [];
  if (!papers.length) return "Add at least one paper";
  if (papers.some((p) => !p.name?.trim() || !(p.maxScore > 0))) return "Each paper needs a name and maximum marks";
  if (new Set(papers.map((p) => p.name.trim().toLowerCase())).size !== papers.length) return "Paper names must be different";
  if (c.method === "weighted") {
    const sum = papers.reduce((t, p) => t + (p.weight || 0), 0);
    if (papers.some((p) => !(p.weight > 0)) || Math.abs(sum - 100) > 0.001) return `Weights must add up to 100% (now ${sum}%)`;
  }
  if (c.method === "bestOf" && !(Number.isInteger(c.bestOf) && c.bestOf >= 1 && c.bestOf <= papers.length)) {
    return "Choose how many of the best papers count";
  }
  return null;
}

/** marks = { paperIndexOrId: score }. A blank optional paper is left out and the rest rescaled. */
export function calculate(config, marks) {
  const rows = config.papers.map((p, i) => ({ p, score: marks[p._id] ?? marks[i] }));
  const invalid = rows.find((r) => !blank(r.score) && !(Number(r.score) >= 0 && Number(r.score) <= r.p.maxScore));
  if (invalid) return { error: `${invalid.p.name} must be between 0 and ${invalid.p.maxScore}` };

  // a paper is compulsory unless it was explicitly marked optional
  const missing = rows.filter((r) => r.p.required !== false && blank(r.score)).map((r) => r.p.name);
  const taken = rows.filter((r) => !blank(r.score));
  if (missing.length || !taken.length || (config.method === "bestOf" && taken.length < config.bestOf)) {
    return { complete: false, missing, percentage: null };
  }

  const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);
  let value;
  if (config.method === "total") {
    value = (sum(taken, (r) => Number(r.score)) / sum(taken, (r) => r.p.maxScore)) * 100;
  } else if (config.method === "weighted") {
    value = (sum(taken, (r) => (r.score / r.p.maxScore) * r.p.weight) / sum(taken, (r) => r.p.weight)) * 100;
  } else {
    const best = taken.map((r) => (r.score / r.p.maxScore) * 100).sort((a, b) => b - a).slice(0, config.bestOf);
    value = sum(best, (x) => x) / best.length;
  }
  return { complete: true, missing: [], percentage: Math.round(value * 100) / 100 };
}

export const gradeFor = (percentage, bands) =>
  [...bands].sort((a, b) => b.min - a.min).find((b) => percentage >= b.min) || null;
