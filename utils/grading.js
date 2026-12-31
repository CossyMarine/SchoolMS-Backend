// utils/grading.js
// Grades come only from configured policies. No policy = no grade.
import AssessmentConfig from "../models/AssessmentConfig.js";
import { gradeFor } from "./assessment.js";
import { freezePolicies } from "./policies.js";

const idOf = (v) => String(v?._id ?? v);

/** Entries are already frozen per class (see freezePolicies): subject policy, then general */
export function resolvePolicy(gradings = [], classId, subjectId) {
  const mine = gradings.filter((g) => g.class === idOf(classId));
  return (
    (subjectId && mine.find((g) => g.subject === idOf(subjectId))) ||
    mine.find((g) => !g.subject) ||
    null
  );
}

export function gradeWith(gradings, { classId, subjectId, value }) {
  if (value === null || value === undefined) return { grade: null };
  const policy = resolvePolicy(gradings, classId, subjectId);
  if (!policy) return { grade: null, missing: true };
  return gradeFor(value, policy.bands) || { grade: null, missing: true };
}

/** Active policies for some classes; `missing` lists classes with no general policy */
export async function loadGradings(academicYear, classIds) {
  const configs = await AssessmentConfig.find({ kind: "grading", status: "active", academicYear }).lean();
  const gradings = [];
  const missing = [];
  for (const classId of classIds) {
    const frozen = freezePolicies(configs, classId);
    if (frozen.length) gradings.push(...frozen);
    else missing.push(idOf(classId));
  }
  return { gradings, missing };
}

/** Admin overview chart only: fixed buckets so the chart is comparable. Never used for results. */
export function computeGrade(percentage) {
  if (percentage >= 80) return "A";
  if (percentage >= 70) return "B";
  if (percentage >= 60) return "C";
  if (percentage >= 50) return "D";
  return "E";
}
