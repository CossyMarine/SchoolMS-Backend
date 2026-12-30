// Issue, return and transfer
import Student from "../../models/Student.js";
import Teacher from "../../models/Teacher.js";
import User from "../../models/User.js";
import { SportItem, SportMove, SportIssue, SportCharge } from "../../models/SportsRecords.js";
import { fail, handle, tx, log, checkId, whole, need } from "./shared.js";
import { stock, move, left } from "./ledger.js";
import { person } from "./person.js";

const escape = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const listBorrowers = handle(async (req, res) => {
  const q = new RegExp(escape(req.query.q || ""), "i");
  if (req.query.type === "teacher") {
    const users = await User.find({ fullName: q }).select("_id").lean();
    const list = await Teacher.find({ $or: [{ staffId: q }, { user: { $in: users.map((u) => u._id) } }] })
      .populate("user", "fullName").limit(20).lean();
    return res.json({ borrowers: list.map((t) => ({ _id: t._id, name: t.user?.fullName, ref: t.staffId })) });
  }
  const list = await Student.find({ status: "active", $or: [{ firstName: q }, { lastName: q }, { admissionNumber: q }] })
    .select("firstName lastName admissionNumber").limit(20).lean();
  res.json({ borrowers: list.map((s) => ({ _id: s._id, name: `${s.firstName} ${s.lastName}`, ref: s.admissionNumber })) });
});

export const listIssues = handle(async (req, res) => {
  const filter = ["open", "closed"].includes(req.query.status) ? { status: req.query.status } : {};
  const issues = await SportIssue.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  res.json({ issues: issues.map((i) => ({ ...i, outstanding: left(i), isOverdue: left(i) > 0 && i.dueDate < new Date() })) });
});

export const issueItem = handle(async (req, res) => {
  const { itemId, borrowerType, borrowerId, note } = req.body;
  checkId(itemId);
  const qty = whole(req.body.qty, 1);
  const dueDate = new Date(`${req.body.dueDate}T23:59:59+03:00`);
  if (Number.isNaN(dueDate.getTime())) fail("Give a return date");
  const borrowerName = await person(borrowerType, borrowerId);
  const issue = await tx(async (s) => {
    const item = await stock(s, itemId, { inStore: -qty, issuedOut: qty }, { inStore: { $gte: qty } });
    const [created] = await SportIssue.create([{
      borrowerType, borrower: borrowerId, borrowerName, item: item._id, itemName: item.name, qty,
      fineAmount: item.fineAmount, replacementQty: item.replacementQty,
      dueDate, note, issuedBy: req.user._id,
    }], { session: s });
    await move(req, s, item, "issued", qty, { issue: created._id, person: borrowerName });
    return created;
  });
  await log(req, "ISSUED", "SportIssue", issue._id, { item: issue.itemName, qty, to: borrowerName });
  res.status(201).json({ issue });
});

export const returnItems = handle(async (req, res) => {
  checkId(req.params.id);
  const good = whole(req.body.good), damaged = whole(req.body.damaged), lost = whole(req.body.lost);
  const total = good + damaged + lost;
  if (!total) fail("Enter what came back or was lost");
  const issue = await tx(async (s) => {
    const i = await SportIssue.findById(req.params.id).session(s);
    if (!i || i.status !== "open") fail("Issue not found or closed", 404);
    if (total > left(i)) fail(`Only ${left(i)} still outstanding`);
    i.returned += good; i.damaged += damaged; i.lost += lost;
    if (!left(i)) i.status = "closed";
    await i.save({ session: s });

    const item = await stock(s, i.item, { issuedOut: -total, inStore: good, damaged });
    const extra = { issue: i._id, person: i.borrowerName, note: req.body.note };
    if (good) await move(req, s, item, "returned", good, extra);

    for (const [reason, units] of [["damaged", damaged], ["lost", lost]]) {
      if (!units) continue;
      const amount = units * i.fineAmount;
      let charge;
      if (amount) {
        [charge] = await SportCharge.create([{
          borrowerType: i.borrowerType, borrower: i.borrower, borrowerName: i.borrowerName,
          issue: i._id, item: i.item, itemName: i.itemName, reason, units, amount,
          balance: amount, replaceQty: units * i.replacementQty, createdBy: req.user._id,
        }], { session: s });
      }
      await move(req, s, item, reason, units, { ...extra, charge: charge?._id });
    }
    return i;
  });
  await log(req, "RETURN_RECORDED", "SportIssue", issue._id, { good, damaged, lost, from: issue.borrowerName });
  res.json({ issue });
});

// admin only: undo a wrong return, damaged or lost entry
export const reverseReturn = handle(async (req, res) => {
  checkId(req.params.id);
  const reason = need(req.body.reason, "Give a reason for the reversal");
  const original = await tx(async (s) => {
    const m = await SportMove.findById(req.params.id).session(s);
    if (!m?.issue || !["returned", "damaged", "lost"].includes(m.type)) fail("This entry can't be reversed");
    if (await SportMove.exists({ reverses: m._id }).session(s)) fail("Already reversed", 409);

    const issue = await SportIssue.findById(m.issue).session(s);
    if (!issue || issue[m.type] < m.qty) fail("The issue record no longer matches", 409);

    if (m.charge) {
      const c = await SportCharge.findById(m.charge).session(s);
      if (c.entries.some((e) => !e.reversedAt && e.kind !== "waiver"))
        fail("Reverse the payments or replacements on this fine first", 409);
      c.status = "void";
      c.balance = 0;
      await c.save({ session: s });
    }

    issue[m.type] -= m.qty;
    issue.status = "open";
    await issue.save({ session: s });

    const source = { returned: "inStore", damaged: "damaged" }[m.type]; // lost items are in neither
    const item = await stock(s, m.item,
      { issuedOut: m.qty, ...(source && { [source]: -m.qty }) },
      source ? { [source]: { $gte: m.qty } } : {},
      "Those items have since been issued, repaired or written off");
    await move(req, s, item, "reversal", m.qty, {
      issue: m.issue, charge: m.charge, reverses: m._id, person: m.person, note: reason,
    });
    return m;
  });
  await log(req, "RETURN_REVERSED", "SportIssue", original.issue,
    { item: original.itemName, type: original.type, qty: original.qty, reason });
  res.json({ ok: true });
});

// coach hands items to a named learner, who then becomes responsible
export const transferIssue = handle(async (req, res) => {
  checkId(req.params.id);
  const qty = whole(req.body.qty, 1);
  const borrowerName = await person("student", req.body.studentId);
  const issue = await tx(async (s) => {
    const i = await SportIssue.findById(req.params.id).session(s);
    if (!i || i.status !== "open" || i.borrowerType !== "teacher") fail("Only open staff issues can be passed on");
    if (qty > left(i)) fail(`Only ${left(i)} still outstanding`);
    i.transferred += qty;
    if (!left(i)) i.status = "closed";
    await i.save({ session: s });
    const [child] = await SportIssue.create([{
      borrowerType: "student", borrower: req.body.studentId, borrowerName,
      item: i.item, itemName: i.itemName, qty, fineAmount: i.fineAmount,
      replacementQty: i.replacementQty, dueDate: i.dueDate, parent: i._id, issuedBy: req.user._id,
    }], { session: s });
    const item = await SportItem.findById(i.item).session(s);
    await move(req, s, item, "transferred", qty, { issue: child._id, person: borrowerName, note: `From ${i.borrowerName}` });
    return child;
  });
  await log(req, "TRANSFERRED", "SportIssue", issue._id, { qty, to: borrowerName });
  res.status(201).json({ issue });
});
