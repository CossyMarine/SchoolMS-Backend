import sanitizeHtml from "sanitize-html";
import School from "../models/School.js";
import Student from "../models/Student.js";
import "../models/Class.js";
import User from "../models/User.js";
import Counter from "../models/Counter.js";
import AuditLog from "../models/AuditLog.js";
import { StudioDocument, StudioTemplate, StudioProfile } from "../models/DeskRecords.js";
import { dayOf, isDesk, fail, handle, clean, checkId, escapeRx, audit } from "../utils/deskKit.js";

// to plug the Studio into another module, add one entry here
const AREAS = {
  desk: { code: "OFF", allow: isDesk },
  teacher: { code: "TCH", own: true, allow: (u) => ["admin", "teacher"].includes(u.role) },
  library: {
    code: "LIB",
    allow: (u) => ["admin", "librarian"].includes(u.role) ||
      (u.role === "teacher" && u.extraRoles?.includes("librarian")) ||
      (u.role === "moderator" && !!u.permissions?.library),
  },
};

export const useArea = (req, res, next) => {
  const { area } = req.params;
  const spec = Object.hasOwn(AREAS, area) ? AREAS[area] : null;
  if (!spec) return res.status(404).json({ message: "Unknown studio" });
  if (!spec.allow(req.user)) return res.status(403).json({ message: "You don't have access to this studio" });
  req.area = area;
  req.spec = spec;
  next();
};

const safe = (html) => sanitizeHtml(String(html ?? ""), {
  allowedTags: [...sanitizeHtml.defaults.allowedTags, "img", "h1", "h2", "u", "font", "span"],
  allowedAttributes: {
    "*": ["style", "align"], div: ["class"], td: ["colspan", "rowspan"],
    font: ["color", "face", "size"], img: ["src", "width", "height"], a: ["href"],
  },
  allowedSchemes: ["https", "mailto", "tel"],
  allowedSchemesByTag: { img: ["https", "data"] },
});

const mine = (req) => (req.spec.own && req.user.role !== "admin" ? { by: req.user._id } : {});
const load = async (req) =>
  (await StudioDocument.findOne({ _id: checkId(req.params.id), area: req.area, ...mine(req) })) ||
  fail("Document not found", 404);
const log = (req, action, d, why = "", changes = []) =>
  audit(req, { area: req.area, cat: "document", action, who: d.title || d.name, why, changes });
const snapshot = (d, byName) => {
  if (d.versions.at(-1)?.html !== d.html) d.versions.push({ at: new Date(), byName, html: d.html });
  if (d.versions.length > 10) d.versions.splice(0, d.versions.length - 10);
};
const SETUP = ["paper", "orient", "margin"];

export const overview = handle(async (req, res) => {
  const { status, q } = req.query;
  const page = Math.max(1, Number(req.query.page) || 1);
  const filter = { area: req.area, ...mine(req) };
  if (["Draft", "Final", "Archived"].includes(status)) filter.status = status;
  if (q) {
    const rx = new RegExp(escapeRx(q), "i");
    filter.$or = [{ title: rx }, { refNo: rx }, { category: rx }];
  }
  const [school, profile, documents, total, templates] = await Promise.all([
    School.findOne().select("name logoUrl motto address phone email").lean(),
    StudioProfile.findOne({ area: req.area }).lean(),
    StudioDocument.find(filter).select("-html -versions").sort({ updatedAt: -1 }).skip((page - 1) * 30).limit(30).lean(),
    StudioDocument.countDocuments(filter),
    StudioTemplate.find({ area: req.area }).sort({ category: 1, name: 1 }).lean(),
  ]);
  res.json({ school, profile, documents, total, page, templates });
});

export const getDocument = handle(async (req, res) => res.json({ document: await load(req) }));

export const createDocument = handle(async (req, res) => {
  const b = req.body;
  const d = await StudioDocument.create({
    area: req.area,
    title: clean(b.title) || "Untitled document",
    category: clean(b.category, 60),
    html: safe(b.html),
    by: req.user._id, byName: req.user.fullName,
  });
  await log(req, "Document created", d);
  res.status(201).json({ document: d });
});

export const updateDocument = handle(async (req, res) => {
  const b = req.body;
  const d = await load(req);
  if (d.status !== "Draft") fail("Reopen the document before editing", 409);
  if (b.rev !== d.__v) fail("Someone else changed this document. Reload it first.", 409);
  const changes = [];
  if (b.title !== undefined) {
    const title = clean(b.title) || fail("Enter a title");
    if (title !== d.title) changes.push(["title", d.title, title]);
    d.title = title;
  }
  for (const k of SETUP) {
    if (b[k] !== undefined && b[k] !== d[k]) { changes.push([k, d[k], b[k]]); d[k] = b[k]; }
  }
  if (b.html !== undefined) {
    const html = safe(b.html);
    if (html !== d.html) { changes.push(["content", "previous", "updated"]); d.html = html; }
  }
  if (b.saveVersion) snapshot(d, req.user.fullName);
  await d.save();
  // autosaves are not logged; explicit saves are
  if (b.saveVersion) await log(req, "Version saved", d, "", changes);
  res.json({ document: d });
});

const MOVES = { Draft: ["Final", "Archived"], Final: ["Draft", "Archived"], Archived: ["Draft"] };

export const setStatus = handle(async (req, res) => {
  const d = await load(req);
  const { status } = req.body;
  const reason = clean(req.body.reason);
  const from = d.status;
  if (!MOVES[from].includes(status)) fail("That change is not allowed");
  if (from !== "Draft" && status === "Draft" && !reason) fail("Choose why you are reopening it");
  if (status === "Final") {
    if (/\{\{(?!ref|principal)|\[[^\]]+\]/.test(d.html)) fail("Complete the {{ }} and [ ] blanks first");
    if (!d.refNo) {
      const year = dayOf().slice(0, 4);
      const n = await Counter.nextSequence(`ref-${req.area}-${year}`);
      d.refNo = `${req.spec.code}/${year}/${String(n).padStart(4, "0")}`;
    }
    const profile = await StudioProfile.findOne({ area: req.area }).lean();
    d.html = d.html
      .replaceAll("{{ref}}", d.refNo)
      .replaceAll("{{principal}}", safe(profile?.signatory || "Principal"));
    snapshot(d, req.user.fullName);
  }
  d.status = status;
  await d.save();
  await log(req, `${from} → ${status}`, d, reason);
  res.json({ document: d });
});

export const restoreVersion = handle(async (req, res) => {
  const d = await load(req);
  if (d.status !== "Draft") fail("Reopen the document first", 409);
  const old = d.versions[Number(req.body.version)] || fail("Version not found", 404);
  const html = old.html;
  snapshot(d, req.user.fullName);
  d.html = html;
  await d.save();
  await log(req, "Version restored", d);
  res.json({ document: d });
});

export const logOutput = handle(async (req, res) => {
  const label = { print: "Print opened", word: "Word exported", email: "Email draft opened" }[req.body.action];
  if (!label) fail("Unknown action");
  await log(req, label, await load(req));
  res.json({ ok: true });
});

export const saveTemplate = handle(async (req, res) => {
  const name = clean(req.body.name, 80), category = clean(req.body.category, 60);
  if (!name || !category) fail("Enter a name and category");
  const old = await StudioTemplate.findOne({ area: req.area, name });
  if (old && req.user.role !== "admin" && String(old.by) !== String(req.user._id)) {
    fail("Someone else owns a template with that name", 403);
  }
  const t = old || new StudioTemplate({ area: req.area, name, by: req.user._id });
  t.set({ category, html: safe(req.body.html) });
  await t.save();
  await log(req, "Template saved", t);
  res.json({ template: t });
});

export const deleteTemplate = handle(async (req, res) => {
  const owner = req.user.role === "admin" ? {} : { by: req.user._id };
  const t = await StudioTemplate.findOneAndDelete({ _id: checkId(req.params.id), area: req.area, ...owner });
  if (!t) fail("Template not found, or it belongs to someone else", 404);
  await log(req, "Template deleted", t);
  res.json({ ok: true });
});

export const saveProfile = handle(async (req, res) => {
  if (req.user.role !== "admin" && req.area !== "desk") fail("Only an admin can change this", 403);
  const set = {
    footer: clean(req.body.footer, 300),
    signatory: clean(req.body.signatory, 80),
    signatoryTitle: clean(req.body.signatoryTitle, 80),
  };
  const profile = await StudioProfile.findOneAndUpdate({ area: req.area }, set, { upsert: true, new: true });
  await audit(req, { area: req.area, cat: "settings", action: "Letterhead updated" });
  res.json({ profile });
});

export const people = handle(async (req, res) => {
  const rx = new RegExp(escapeRx(req.query.q), "i");
  if (req.query.type === "staff") {
    const staff = await User.find({ role: { $nin: ["student", "parent"] }, isActive: true, fullName: rx })
      .select("fullName role moderatorTitle").sort({ fullName: 1 }).limit(20).lean();
    return res.json({ people: staff.map((u) => ({ id: u._id, name: u.fullName, role: u.moderatorTitle || u.role })) });
  }
  const rows = await Student.find({ status: "active", $or: [{ firstName: rx }, { lastName: rx }, { admissionNumber: rx }] })
    .select("admissionNumber firstName lastName class stream guardians")
    .populate("class", "name").limit(20).lean();
  res.json({
    people: rows.map((s) => ({
      id: s._id,
      name: `${s.firstName} ${s.lastName}`,
      adm: s.admissionNumber,
      className: [s.class?.name, s.stream].filter(Boolean).join(" "),
      guardian: (s.guardians?.find((g) => g.isPrimaryContact) || s.guardians?.[0])?.name || "",
    })),
  });
});

export const history = handle(async (req, res) => {
  const filter = { action: /^DESK_/, "details.area": req.area };
  if (req.spec.own && req.user.role !== "admin") filter.actor = req.user._id;
  if (req.query.title) filter["details.who"] = clean(req.query.title);
  const rows = await AuditLog.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ entries: rows.map((l) => ({ id: l._id, at: l.createdAt, by: l.actorName, ...l.details })) });
});
