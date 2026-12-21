// controllers/studentAccountController.js
import crypto from "crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import User from "../models/User.js";
import Student from "../models/Student.js";
import { logAction } from "../models/AuditLog.js";

const findStudent = (id) => (mongoose.isValidObjectId(id) ? Student.findById(id) : null);
const linkedUser = (student) =>
  student.user ? User.findOne({ _id: student.user, role: "student" }) : null;
const fail = (res, message, status = 400) => res.status(status).json({ message });

// GET /api/students/:id/login
export const getStudentLogin = async (req, res) => {
  const student = await findStudent(req.params.id);
  if (!student) return fail(res, "Student not found", 404);
  const user = await linkedUser(student);
  res.json({ exists: !!user, isActive: !!user?.isActive, lastLoginAt: user?.lastLoginAt || null });
};

// POST /api/students/:id/login — creates the login, or resets its password
export const saveStudentLogin = async (req, res) => {
  const student = await findStudent(req.params.id);
  if (!student) return fail(res, "Student not found", 404);
  if (student.status !== "active") return fail(res, "Only active students can have a login");

  const password = crypto.randomBytes(6).toString("base64url");
  const hash = await bcrypt.hash(password, 10);
  let user = await linkedUser(student);

  if (user) {
    user.password = hash;
    await user.save();
  } else {
    user = await User.create({
      fullName: `${student.firstName} ${student.lastName}`,
      password: hash,
      role: "student",
    });
    // only link if nobody linked one in the meantime
    const linked = await Student.updateOne({ _id: student._id, user: student.user ?? null }, { user: user._id });
    if (!linked.modifiedCount) {
      await user.deleteOne();
      return fail(res, "A login was just created for this student", 409);
    }
  }

  await logAction({ actor: req.user, action: "STUDENT_LOGIN_SET", targetType: "Student", targetId: student._id, req });
  res.json({ admissionNumber: student.admissionNumber, password });
};

// PATCH /api/students/:id/login  { isActive }
export const setStudentLoginStatus = async (req, res) => {
  const student = await findStudent(req.params.id);
  const user = student && (await linkedUser(student));
  if (!user) return fail(res, "This student has no login", 404);

  user.isActive = req.body.isActive === true;
  await user.save();
  await logAction({ actor: req.user, action: "STUDENT_LOGIN_STATUS", targetType: "Student", targetId: student._id, details: { isActive: user.isActive }, req });
  res.json({ isActive: user.isActive });
};
