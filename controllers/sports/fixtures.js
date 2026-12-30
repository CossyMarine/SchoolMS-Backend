// Fixtures, events and budgets
import Event from "../../models/Event.js";
import { SportFixture } from "../../models/SportsRecords.js";
import { fail, handle, tx, log, checkId, money, need } from "./shared.js";

async function publish(f, s) {
  if (!f.postToEvents || f.event || f.status === "cancelled") return;
  const [event] = await Event.create([{
    title: `${f.sport}: ${f.opponent}`.slice(0, 120), date: f.date,
    details: f.venue ? `Venue: ${f.venue}`.slice(0, 500) : undefined,
  }], { session: s });
  f.event = event._id;
}

async function withFixture(id, change) {
  checkId(id);
  return tx(async (s) => {
    const f = await SportFixture.findById(id).session(s);
    if (!f) fail("Fixture not found", 404);
    await change(f, s);
    await f.save({ session: s });
    return f;
  });
}

export const listFixtures = handle(async (req, res) =>
  res.json({ fixtures: await SportFixture.find().sort({ date: -1 }).limit(300).lean() }));

export const addFixture = handle(async (req, res) => {
  const { sport, opponent, date, venue, requestBudget, note } = req.body;
  const fixture = await tx(async (s) => {
    const f = new SportFixture({
      sport, opponent, date, venue, postToEvents: req.body.postToEvents === true, createdBy: req.user._id,
    });
    if (requestBudget === true) {
      f.budget = { status: "pending", estimate: money(req.body.estimate), note, requestedBy: req.user._id };
    } else {
      await publish(f, s);
    }
    await f.save({ session: s });
    return f;
  });
  await log(req, "FIXTURE_ADDED", "SportFixture", fixture._id, { sport, opponent, budget: fixture.budget.status });
  res.status(201).json({ fixture });
});

export const updateFixture = handle(async (req, res) => {
  const { outcome, status } = req.body;
  let before;
  const fixture = await withFixture(req.params.id, async (f, s) => {
    before = { outcome: f.outcome, status: f.status };
    if (outcome !== undefined) f.outcome = String(outcome).trim();
    if (status === "cancelled") {
      f.status = status;
      if (f.event) await Event.deleteOne({ _id: f.event }, { session: s });
      f.event = undefined;
    }
  });
  await log(req, "FIXTURE_UPDATED", "SportFixture", fixture._id, { before, outcome, status });
  res.json({ fixture });
});

// sports staff send (or re-send) a request, or withdraw it
export const requestBudget = handle(async (req, res) => {
  const fixture = await withFixture(req.params.id, async (f, s) => {
    if (f.status === "cancelled") fail("Fixture is cancelled");
    if (f.budget.status === "approved") fail("Already approved. Ask admin to revise it");
    if (req.body.withdraw === true) {
      f.budget.status = "none";
      await publish(f, s);
    } else {
      Object.assign(f.budget, { status: "pending", estimate: money(req.body.estimate),
        note: req.body.note, reason: undefined, requestedBy: req.user._id });
    }
  });
  await log(req, "BUDGET_REQUEST", "SportFixture", fixture._id,
    { status: fixture.budget.status, estimate: fixture.budget.estimate });
  res.json({ fixture });
});

// admin sets, approves, revises or rejects
export const decideBudget = handle(async (req, res) => {
  const { decision, reason } = req.body;
  if (!["approve", "reject"].includes(decision)) fail("Invalid decision");
  let previous;
  const fixture = await withFixture(req.params.id, async (f, s) => {
    if (f.status === "cancelled") fail("Fixture is cancelled");
    previous = f.budget.approved;
    if (decision === "approve") {
      const amount = money(req.body.amount);
      if (!amount) fail("Set the approved amount");
      Object.assign(f.budget, { status: "approved", approved: amount, reason });
      await publish(f, s);
    } else {
      if (f.budget.status !== "pending") fail("Only pending requests can be rejected");
      Object.assign(f.budget, { status: "rejected", reason: need(reason, "Give a reason") });
    }
    f.budget.decidedBy = req.user._id;
    f.budget.decidedAt = new Date();
  });
  await log(req, `BUDGET_${fixture.budget.status.toUpperCase()}`, "SportFixture", fixture._id,
    { previous, approved: fixture.budget.approved, reason });
  res.json({ fixture });
});

export const addSpend = handle(async (req, res) => {
  const amount = money(req.body.amount);
  if (!amount) fail("Enter the amount spent");
  const description = need(req.body.description, "Describe the spend");
  const fixture = await withFixture(req.params.id, (f) => {
    if (f.budget.status !== "approved") fail("Budget is not approved");
    f.budget.spent.push({ amount, description, reference: req.body.reference, by: req.user._id, at: new Date() });
  });
  await log(req, "SPEND_ADDED", "SportFixture", fixture._id, { amount, description });
  res.status(201).json({ fixture });
});
