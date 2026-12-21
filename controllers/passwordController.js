// controllers/passwordController.js
import crypto from "crypto";
import bcrypt from "bcryptjs";
import User from "../models/User.js";
import { findUserByIdentifier } from "./authController.js";
import { logAction } from "../models/AuditLog.js";

const TEN_MIN = 10 * 60 * 1000;
const COOLDOWN = 60 * 1000;
const MAX_ATTEMPTS = 5;
const HIDDEN = "+resetCode +resetCodeExpires +resetCodeAttempts +resetCodeLastSentAt";

const sha = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
const toMsisdn = (p) => p.replace(/[^\d]/g, "").replace(/^0/, "254");

const mask = (v) =>
  v.includes("@") ? v.replace(/^(.{2}).*(@.*)$/, "$1***$2") : `***${v.slice(-3)}`;

async function deliver(user, channel) {
  const code = String(crypto.randomInt(100000, 1000000));
  user.resetCode = sha(code);
  user.resetCodeExpires = new Date(Date.now() + TEN_MIN);
  user.resetCodeAttempts = 0;
  user.resetCodeChannel = channel;
  user.resetCodeLastSentAt = new Date();
  await user.save();

  // imported on demand so a missing API key can't crash server start-up
  if (channel === "email") {
    const { default: sendEmail } = await import("../utils/sendResetEmail.js");
    const result = await sendEmail({ to: user.email, code, fullName: user.fullName });
    if (result?.error) throw new Error(result.error.message);
  } else {
    const { default: sendSms } = await import("../utils/sendResetSms.js");
    await sendSms({ to: toMsisdn(user.phone), code, channel });
  }
}

const reply = (res, method, contact) =>
  res.json({
    message: "If that account exists, a code has been sent",
    method,
    channel: method === "email" ? "email" : "sms",
    maskedContact: contact ? mask(contact) : "your registered contact",
  });

// POST /api/auth/forgot-password  { identifier }
export const forgotPassword = async (req, res) => {
  try {
    const identifier = String(req.body.identifier || "").trim();
    if (!identifier) return res.status(400).json({ message: "Enter your email, phone or ID" });

    const guess = identifier.includes("@") ? "email" : "phone";
    const user = await findUserByIdentifier(identifier, HIDDEN);
    if (!user?.isActive || (!user.email && !user.phone)) return reply(res, guess);

    const method = user.email && identifier !== user.phone ? "email" : "phone";
    const recent = Date.now() - (user.resetCodeLastSentAt?.getTime() || 0) < COOLDOWN;
    if (!recent) await deliver(user, method === "email" ? "email" : "sms");

    reply(res, method, method === "email" ? user.email : user.phone);
  } catch (err) {
    console.error("Reset code failed:", err.message);
    res.status(500).json({ message: "Couldn't send the code, try again shortly" });
  }
};

// POST /api/auth/resend-reset-code  { identifier, channel }
export const resendResetCode = async (req, res) => {
  try {
    const { identifier, channel } = req.body;
    if (!["email", "sms", "whatsapp"].includes(channel)) {
      return res.status(400).json({ message: "Invalid channel" });
    }
    const user = await findUserByIdentifier(identifier, HIDDEN);
    const canReach = channel === "email" ? user?.email : user?.phone;
    const recent = Date.now() - (user?.resetCodeLastSentAt?.getTime() || 0) < COOLDOWN;
    if (user?.isActive && canReach && !recent) await deliver(user, channel);
    res.json({ message: "If that account exists, a new code has been sent" });
  } catch (err) {
    console.error("Resend failed:", err.message);
    res.status(500).json({ message: "Couldn't resend the code" });
  }
};

// POST /api/auth/verify-reset-code  { identifier, code }
export const verifyResetCode = async (req, res) => {
  try {
    const { identifier, code } = req.body;
    const invalid = () => res.status(400).json({ message: "Invalid or expired code" });

    const found = await findUserByIdentifier(identifier);
    if (!found) return invalid();

    // counts the attempt atomically, so parallel guesses can't skip the limit
    const user = await User.findOneAndUpdate(
      { _id: found._id, resetCodeExpires: { $gt: new Date() }, resetCodeAttempts: { $lt: MAX_ATTEMPTS } },
      { $inc: { resetCodeAttempts: 1 } },
      { new: true }
    ).select("+resetCode");
    if (!user || user.resetCode !== sha(code)) return invalid();

    const resetToken = crypto.randomBytes(32).toString("hex");
    await User.updateOne(
      { _id: user._id },
      {
        resetToken: sha(resetToken),
        resetTokenExpires: new Date(Date.now() + TEN_MIN),
        $unset: { resetCode: 1, resetCodeExpires: 1 },
      }
    );
    res.json({ resetToken });
  } catch (err) {
    res.status(500).json({ message: "Verification failed", error: err.message });
  }
};

// POST /api/auth/reset-password  { resetToken, newPassword }
export const resetPassword = async (req, res) => {
  try {
    const { resetToken, newPassword } = req.body;
    if (!resetToken || String(newPassword || "").length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }
    const user = await User.findOneAndUpdate(
      { resetToken: sha(resetToken), resetTokenExpires: { $gt: new Date() } },
      {
        password: await bcrypt.hash(String(newPassword), 10),
        $unset: { resetToken: 1, resetTokenExpires: 1 },
      },
      { new: true }
    );
    if (!user) return res.status(400).json({ message: "Reset session expired, start again" });

    await logAction({ actor: user, action: "PASSWORD_RESET", targetType: "User", targetId: user._id, req });
    res.json({ message: "Password updated" });
  } catch (err) {
    res.status(500).json({ message: "Failed to reset password", error: err.message });
  }
};
