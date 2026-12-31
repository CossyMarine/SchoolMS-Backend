// app.js
import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import cookieParser from "cookie-parser";
import morgan from "morgan";

import publicRoutes from "./routes/publicRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import academicRoutes from "./routes/academicRoutes.js";
import studentRoutes from "./routes/studentRoutes.js";
import feeRoutes from "./routes/feeRoutes.js";
import dormRoutes from "./routes/dormRoutes.js";
import promotionRoutes from "./routes/promotionRoutes.js";
import teacherRoutes from "./routes/teacherRoutes.js";
import messageRoutes from "./routes/messageRoutes.js";
import attendanceRoutes from "./routes/attendanceRoutes.js";
import calendarRoutes from "./routes/calendarRoutes.js";
import examRoutes from "./routes/examRoutes.js";
import libraryRoutes from "./routes/libraryRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import settingsRoutes from "./routes/settingsRoutes.js";
import noticeRoutes from "./routes/noticeRoutes.js";
import timetableRoutes from "./routes/timetableRoutes.js";
import eventRoutes from "./routes/eventRoutes.js";
import resultRuleRoutes from "./routes/resultRuleRoutes.js";
import rubricRoutes from "./routes/rubricRoutes.js";
import reportSettingsRoutes from "./routes/reportSettingsRoutes.js";
import analyticsRoutes from "./routes/analyticsRoutes.js";
import feeReportRoutes from "./routes/feeReportRoutes.js";
import exportRoutes from "./routes/exportRoutes.js";
import sportsRoutes from "./routes/sportsRoutes.js";
import kitchenRoutes from "./routes/kitchenRoutes.js";
import gateRoutes from "./routes/gateRoutes.js";
import secretaryRoutes from "./routes/secretaryRoutes.js";
import studioRoutes from "./routes/studioRoutes.js";

dotenv.config();

const app = express();
app.set("trust proxy", 1);

const ALLOWED_ORIGINS = [
  process.env.FRONTEND_URL || "http://localhost:5173",
  "http://localhost:3000",
];

/* Request logging (first, so CORS and body errors are logged too) */
app.use(morgan("dev"));

app.use(cors({ origin: ALLOWED_ORIGINS, credentials: true }));
// documents can carry images, so the studio gets a bigger limit (must come first)
app.use("/api/studio", express.json({ limit: "2mb" }));
app.use(express.json());
app.use(cookieParser());

/* Print details of every 5xx response */
app.use((req, res, next) => {
  const sendJson = res.json.bind(res);

  res.json = (body) => {
    if (res.statusCode >= 500) {
      console.error(
        `❌ ${req.method} ${req.originalUrl} → ${res.statusCode}:`,
        body?.message,
        body?.error ?? ""
      );
    }
    return sendJson(body);
  };

  next();
});

app.get("/", (req, res) => {
  res.json({ status: `${process.env.SCHOOL_NAME || "School"} MS backend running` });
});

app.use("/api/public", publicRoutes);
app.use("/api/auth", authRoutes);
app.use("/api", academicRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/fees", feeRoutes);
app.use("/api/dorms", dormRoutes);
app.use("/api/promotions", promotionRoutes);
app.use("/api/teachers", teacherRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/attendance", attendanceRoutes);
app.use("/api/calendar", calendarRoutes);
app.use("/api/exams", examRoutes);
app.use("/api/library", libraryRoutes);
app.use("/api/sports", sportsRoutes);
app.use("/api/kitchen", kitchenRoutes);
app.use("/api/gate", gateRoutes);
app.use("/api/secretary", secretaryRoutes);
app.use("/api/studio", studioRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/notices", noticeRoutes);
app.use("/api/timetable", timetableRoutes);
app.use("/api/events", eventRoutes);
app.use("/api/result-rules", resultRuleRoutes);
app.use("/api/rubrics", rubricRoutes);
app.use("/api/report-settings", reportSettingsRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/fee-report", feeReportRoutes);
app.use("/api/export", exportRoutes);

/* Errors that reach Express (thrown or passed to next) */
app.use((err, req, res, next) => {
  console.error(`❌ ${req.method} ${req.originalUrl}:`, err);
  if (res.headersSent) return next(err);

  const status = err.status || 500;
  res.status(status).json({
    message: status < 500 ? err.message : "Internal server error",
  });
});

export default app;
