// routes/studentRoutes.js
import express from "express";
import multer from "multer";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import {
  admitStudent, listStudents, getStudent, getStudentProfile, getStudentStats,
  updateStudent, updateGuardians, changeStudentClass, archiveStudent,
  getMyStudentRecords, previewNextAdmissionNumber,
} from "../controllers/studentController.js";
import { getStudentLogin, saveStudentLogin, setStudentLoginStatus } from "../controllers/studentAccountController.js";
import { importStudents, importTeachers } from "../controllers/importController.js";
import { getStudentSubjects, addStudentElective, removeStudentElective } from "../controllers/subjectAssignmentController.js";
import { getClassRoster } from "../controllers/rosterController.js";

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });
const admissions = checkPermission("admissions");

router.use(protect);

router.get("/next-admission-number", admissions, previewNextAdmissionNumber);
router.get("/me", getMyStudentRecords);
router.get("/stats", admissions, getStudentStats);
router.get("/roster", authorize("admin", "teacher"), getClassRoster); // keep above /:id

router.get("/", admissions, listStudents);
router.get("/:id/profile", admissions, getStudentProfile);
router.get("/:id/login", admissions, getStudentLogin);
router.post("/:id/login", admissions, saveStudentLogin);
router.patch("/:id/login", admissions, setStudentLoginStatus);
router.get("/:id", admissions, getStudent);
router.post("/", admissions, admitStudent);
router.patch("/:id", admissions, updateStudent);
router.patch("/:id/guardians", admissions, updateGuardians);
router.post("/:id/class-change", admissions, changeStudentClass);
router.patch("/:id/archive", admissions, archiveStudent);

router.get("/:id/subjects", admissions, getStudentSubjects);
router.post("/:id/electives", admissions, addStudentElective);
router.delete("/:id/electives/:subjectId", admissions, removeStudentElective);

router.post("/import", authorize("admin", "moderator"), admissions, upload.single("file"), importStudents);
router.post("/import/teachers", authorize("admin"), upload.single("file"), importTeachers);

export default router;
