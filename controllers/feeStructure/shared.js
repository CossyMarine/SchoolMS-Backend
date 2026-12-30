import mongoose from "mongoose";
import School from "../../models/School.js";
import { listPeriods, currentPeriod } from "../../utils/feePlanner.js";

export const MAX = 10_000_000;

export const fail = (message, status = 400) => Object.assign(new Error(message), { status });
export const send = (res, err, fallback) => {
  if (err?.code === 11000) return res.status(409).json({ message: "That already exists (same fee name, or a record created a moment ago)" });
  const status = err?.status || 500;
  res.status(status).json(status === 500 ? { message: fallback, error: err.message } : { message: err.message });
};
export async function inTx(work) {
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => {
      out = await work(session);
    });
    return out;
  } finally {
    session.endSession();
  }
}
export const yes = (v) => v === true || /^(y|yes|true|1)$/i.test(String(v ?? "").trim());
export const fmtN = (n) => Number(n || 0).toLocaleString("en-KE");

export async function loadPlan() {
  const school = await School.getConfig();
  const periods = listPeriods(school);
  return { school, periods, cur: currentPeriod(periods) };
}

// `from` and every later term of the same academic year
export const yearFrom = (periods, from) => periods.filter((p) => p.year === from.year && p.ordinal >= from.ordinal);
