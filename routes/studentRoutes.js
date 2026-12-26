import express from "express";
import multer from "multer";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import { checkForeign } from "../Middlewares/checkForeign.js";
import {
  listStudents, getStudent, getStudentStats,
  updateStudent, updateGuardians, changeStudentClass, archiveStudent,
  getMyStudentRecords, previewNextAdmissionNumber,
} from "../controllers/studentController.js";
import { admitStudent, updateAdmission } from "../controllers/admissionController.js";
import { checkRecords, getRecords, updateRecords } from "../controllers/recordsController.js";
import {
  getMedical, saveMedical, getForeign, saveForeign,
  listDocuments, pickDocument, uploadDocument, openDocument, reviewDocument,
} from "../controllers/extrasController.js";
import {
  medicalStaff, searchForMedical, listMedicalStaff, setMedicalAccess,
} from "../controllers/medicalAccessController.js";
import { listDrafts, saveDraft, deleteDraft, getFollowUp } from "../controllers/followUpController.js";
import { getStudentProfile } from "../controllers/studentProfileController.js";
import { getStudentInsights } from "../controllers/insightsController.js";
import { getStudentStanding } from "../controllers/standingController.js";
import {
  validateStudentImport, commitStudentImport, downloadStudentTemplate, importTeachers,
} from "../controllers/importController.js";
import { listExtraFields, detailsTemplate, importDetails } from "../controllers/studentDetailsController.js";
import { exportStudents } from "../controllers/studentExportController.js";
import { getStudentSubjects, addStudentElective, removeStudentElective } from "../controllers/subjectAssignmentController.js";
import { getClassRoster } from "../controllers/rosterController.js";
import { exportGuardians } from "../controllers/guardianController.js";
import { closeExpired, suspend, reinstate, transferOut, getHistory } from "../controllers/studentRecordController.js";
import { importGuardians, guardianSummary } from "../controllers/guardianImportController.js";

const router = express.Router();
const admissions = checkPermission("admissions");
const staff = [authorize("admin", "moderator"), admissions];
const adminOnly = authorize("admin");

// 5 MB cap, spreadsheets only, with a readable error instead of a raw multer crash
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, /\.(xlsx|csv)$/i.test(file.originalname)),
});
const uploadFile = (req, res, next) =>
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    res.status(400).json({ message: err.code === "LIMIT_FILE_SIZE" ? "File is larger than 5 MB" : err.message });
  });

router.use(protect);

router.get("/next-admission-number", admissions, previewNextAdmissionNumber);
router.get("/me", getMyStudentRecords);
router.get("/stats", admissions, getStudentStats);
router.get("/roster", authorize("admin", "teacher"), getClassRoster); // keep above /:id

// medical access (keep above /:id)
router.get("/medical/search", medicalStaff, searchForMedical);
router.get("/medical/staff", adminOnly, listMedicalStaff);
router.put("/medical/staff/:userId", adminOnly, setMedicalAccess);

// follow-up and drafts (keep above /:id)
router.get("/follow-up", ...staff, getFollowUp);
router.get("/drafts", ...staff, listDrafts);
router.post("/drafts", ...staff, saveDraft);
router.delete("/drafts/:draftId", ...staff, deleteDraft);

// import / export (keep above /:id)
router.get("/export", ...staff, exportStudents);
router.get("/import/template", ...staff, downloadStudentTemplate);
router.post("/import/validate", ...staff, uploadFile, validateStudentImport);
router.post("/import/commit", ...staff, commitStudentImport);
router.get("/import/fields", ...staff, listExtraFields);
router.get("/import/details/template", ...staff, detailsTemplate);
router.post("/import/details", ...staff, uploadFile, importDetails);
router.post("/import/teachers", adminOnly, upload.single("file"), importTeachers);

router.get("/", admissions, closeExpired, listStudents);
router.get("/:id/insights", getStudentInsights); // ownership checked in the controller
router.get("/:id/standing", getStudentStanding); // ownership checked in the controller
router.get("/:id/profile", admissions, getStudentProfile);
router.get("/:id/records", admissions, getRecords);
router.get("/:id", admissions, getStudent);
router.post("/", admissions, checkRecords, checkForeign, admitStudent);
router.patch("/:id", admissions, updateStudent);
router.patch("/:id/records", admissions, updateRecords);
router.patch("/:id/admission", admissions, updateAdmission);
router.patch("/:id/guardians", admissions, updateGuardians);
router.post("/:id/class-change", admissions, changeStudentClass);
router.patch("/:id/archive", admissions, archiveStudent);

router.get("/:id/medical", medicalStaff, getMedical);
router.put("/:id/medical", medicalStaff, saveMedical);
router.get("/:id/foreign", admissions, getForeign);
router.put("/:id/foreign", admissions, saveForeign);
router.get("/:id/documents", admissions, listDocuments);
router.post("/:id/documents", admissions, pickDocument, uploadDocument);
router.get("/:id/documents/:docId", admissions, openDocument);
router.patch("/:id/documents/:docId", admissions, reviewDocument);

router.get("/:id/subjects", admissions, getStudentSubjects);
router.post("/:id/electives", admissions, addStudentElective);
router.delete("/:id/electives/:subjectId", admissions, removeStudentElective);

router.get("/guardians/summary", admissions, closeExpired, guardianSummary);
router.post("/guardians/import", ...staff, uploadFile, importGuardians);
router.get("/:id/history", admissions, closeExpired, getHistory);
router.post("/:id/suspend", ...staff, suspend);
router.post("/:id/reinstate", ...staff, reinstate);
router.post("/:id/transfer-out", ...staff, transferOut);

router.get("/guardians/export", ...staff, exportGuardians);

export default router;
