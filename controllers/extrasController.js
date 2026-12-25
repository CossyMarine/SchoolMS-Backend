// controllers/extrasController.js — foreign details, medical records, documents
import mongoose from "mongoose";
import multer from "multer";
import Student from "../models/Student.js";
import { StudentMedical, StudentForeign, StudentDocument } from "../models/LearnerExtras.js";
import { cloudinary } from "../Config/cloudinary.js";
import { normalizePhone } from "../utils/phone.js";
import { logAction } from "../models/AuditLog.js";

const text = (v, max = 500) => String(v ?? "").trim().slice(0, max) || undefined;
const bad = (message) => ({ status: 400, message });
const MEDICAL = ["conditions", "allergies", "emergencyInstructions", "medication", "restrictions", "emergencyContactName"];
const STATUSES = ["received", "pending", "verified", "rejected"];

const log = (req, action, details) =>
  logAction({ actor: req.user, action, targetType: "Student", targetId: req.params.id, details, req });

// wraps a handler: checks the learner exists and reports errors consistently
const handle = (fn) => async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id) || !(await Student.exists({ _id: id }))) {
      return res.status(404).json({ message: "Student not found" });
    }
    await fn(req, res);
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "That document number belongs to another learner" });
    res.status(err.status || 500).json({ message: err.status ? err.message : "Request failed" });
  }
};

/* ---------- medical ---------- */
export const getMedical = handle(async (req, res) => {
  const medical = await StudentMedical.findOne({ student: req.params.id }).lean();
  await log(req, "STUDENT_MEDICAL_VIEWED");
  res.json({ medical: medical || {} });
});

export const saveMedical = handle(async (req, res) => {
  const data = Object.fromEntries(MEDICAL.map((k) => [k, text(req.body[k]) ?? ""]));
  const phone = normalizePhone(req.body.emergencyContactPhone);
  if (!phone.ok) throw bad("Emergency contact phone is not valid");
  data.emergencyContactPhone = phone.value;

  await StudentMedical.updateOne({ student: req.params.id }, data, { upsert: true });
  await log(req, "STUDENT_MEDICAL_UPDATED");
  res.json({ message: "Saved" });
});

/* ---------- foreign student ---------- */
export const getForeign = handle(async (req, res) => {
  const foreign = await StudentForeign.findOne({ student: req.params.id }).select("-history").lean();
  res.json({ foreign: foreign || { isForeign: false } });
});

export const saveForeign = handle(async (req, res) => {
  const b = req.body;
  const record =
    (await StudentForeign.findOne({ student: req.params.id })) ||
    new StudentForeign({ student: req.params.id });
  const { history, ...previous } = record.toObject();

  record.isForeign = !!b.isForeign;
  // switching the toggle off keeps the details for the record
  if (record.isForeign) {
    record.countryOfOrigin = text(b.countryOfOrigin, 60);
    record.nationality = text(b.nationality, 60);
    record.documentType = b.documentType || undefined;
    record.documentNumber = text(b.documentNumber, 40)?.replace(/\s+/g, "").toUpperCase();
    record.permitType = text(b.permitType, 60);
    record.permitNumber = text(b.permitNumber, 40);
    record.permitExpiry = b.permitExpiry || undefined;
    record.embassyContact = text(b.embassyContact, 200);

    if (!record.countryOfOrigin || !record.nationality || !record.documentType || !record.documentNumber) {
      throw bad("Country, nationality, document type and number are required");
    }
    if (/^kenyan?$/i.test(record.nationality)) throw bad("A Kenyan citizen should not be marked as foreign");
  }

  const changed = record.modifiedPaths().filter((p) => p !== "student");
  if (!record.isNew && changed.length) {
    record.history.push({ changedAt: new Date(), changedBy: req.user._id, previous });
  }
  await record.save();
  if (changed.length) await log(req, "STUDENT_FOREIGN_UPDATED", { changed });
  res.json({ message: "Saved" });
});

/* ---------- documents ---------- */
const picker = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, ["application/pdf", "image/jpeg", "image/png"].includes(file.mimetype)),
});

export const pickDocument = (req, res, next) =>
  picker.single("file")(req, res, (err) => {
    if (!err) return next();
    res.status(400).json({ message: err.code === "LIMIT_FILE_SIZE" ? "File is larger than 5 MB" : err.message });
  });

const store = (buffer, folder) =>
  new Promise((resolve, reject) => {
    cloudinary.uploader
      .upload_stream({ folder, type: "authenticated", resource_type: "image" }, (err, out) =>
        err ? reject(err) : resolve(out)
      )
      .end(buffer);
  });

export const listDocuments = handle(async (req, res) => {
  const documents = await StudentDocument.find({ student: req.params.id })
    .select("kind fileName status createdAt")
    .sort({ createdAt: -1 })
    .lean();
  res.json({ documents });
});

export const uploadDocument = handle(async (req, res) => {
  if (!req.file) throw bad("Choose a PDF, JPG or PNG file");
  if (!StudentDocument.schema.path("kind").enumValues.includes(req.body.kind)) throw bad("Choose a document type");

  const out = await store(req.file.buffer, `schoolms/students/${req.params.id}`);
  const doc = await StudentDocument.create({
    student: req.params.id,
    kind: req.body.kind,
    fileName: req.file.originalname,
    publicId: out.public_id,
    format: out.format,
    uploadedBy: req.user._id,
  });
  await log(req, "STUDENT_DOCUMENT_UPLOADED", { kind: doc.kind, document: doc._id });
  res.status(201).json({ message: "Uploaded" });
});

const findDoc = async (req) => {
  const { docId, id } = req.params;
  const doc = mongoose.isValidObjectId(docId) && (await StudentDocument.findOne({ _id: docId, student: id }));
  if (!doc) throw { status: 404, message: "Document not found" };
  return doc;
};

// a link that stops working after five minutes
export const openDocument = handle(async (req, res) => {
  const doc = await findDoc(req);
  const url = cloudinary.utils.private_download_url(doc.publicId, doc.format, {
    type: "authenticated",
    resource_type: "image",
    expires_at: Math.floor(Date.now() / 1000) + 300,
  });
  await log(req, "STUDENT_DOCUMENT_VIEWED", { document: doc._id });
  res.json({ url });
});

export const reviewDocument = handle(async (req, res) => {
  if (!STATUSES.includes(req.body.status)) throw bad("Invalid status");
  const doc = await findDoc(req);
  doc.status = req.body.status;
  doc.reviewedBy = req.user._id;
  doc.reviewedAt = new Date();
  await doc.save();
  await log(req, "STUDENT_DOCUMENT_REVIEWED", { document: doc._id, status: doc.status });
  res.json({ message: "Saved" });
});
