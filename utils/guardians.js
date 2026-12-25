// utils/guardians.js — shared guardian validation and parent-account linking
import crypto from "crypto";
import bcrypt from "bcryptjs";
import User from "../models/User.js";
import { normalizePhone, phoneVariants } from "./phone.js";

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const text = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const bad = (message) => ({ status: 400, message });

// `existing` = guardians already on the student (empty for a new admission)
export function cleanGuardians(input, existing = []) {
  if (input !== undefined && !Array.isArray(input)) throw bad("Guardians must be a list");

  const knownUsers = new Set(existing.filter((g) => g.user).map((g) => String(g.user)));
  const knownPhones = new Set(existing.map((g) => text(g.phone)).filter(Boolean));
  const knownEmails = new Set(existing.map((g) => text(g.email).toLowerCase()).filter(Boolean));

  const list = [];
  for (const g of input || []) {
    const name = text(g?.name);
    const rawPhone = text(g?.phone);
    const email = text(g?.email).toLowerCase();
    if (!name && !rawPhone && !email) continue; // empty row

    const phone = normalizePhone(rawPhone);
    // old records may hold odd numbers; only new or changed ones are rejected
    if (!phone.ok && !knownPhones.has(rawPhone)) {
      throw bad(`"${rawPhone}" is not a valid phone number. Use 07…, 01… or +countrycode…`);
    }
    if (email && !EMAIL_RX.test(email) && !knownEmails.has(email)) {
      throw bad(`"${email}" is not a valid email address`);
    }
    if (g.createLogin && !name) throw bad("A guardian needs a name before a login can be created");

    list.push({
      // never trust a user id the student didn't already have
      user: g.user && knownUsers.has(String(g.user)) ? g.user : undefined,
      name,
      relationship: text(g.relationship),
      phone: phone.value || undefined,
      email: email || undefined,
      isPrimaryContact: !!g.isPrimaryContact,
      createLogin: !!g.createLogin,
    });
  }

  if (list.length) {
    const primary = Math.max(0, list.findIndex((g) => g.isPrimaryContact));
    list.forEach((g, i) => (g.isPrimaryContact = i === primary));
  }
  return list;
}

const findAccounts = ({ phone, email }) => {
  const or = [];
  if (phone) or.push({ phone: { $in: phoneVariants(phone) } });
  if (email) or.push({ email });
  return or.length ? User.find({ $or: or }) : Promise.resolve([]);
};

// Reuses an existing parent account (siblings), otherwise creates one
async function findOrCreateParent(g) {
  let matches = await findAccounts(g);

  if (!matches.length) {
    try {
      const password = crypto.randomBytes(32).toString("hex");
      const user = await User.create({
        fullName: g.name,
        ...(g.phone && { phone: g.phone }),
        ...(g.email && { email: g.email }),
        password: await bcrypt.hash(password, 10),
        role: "parent",
      });
      return { userId: user._id };
    } catch (err) {
      if (err.code !== 11000) throw err;
      matches = await findAccounts(g); // created a moment ago by someone else
    }
  }

  if (matches.length === 1 && matches[0].role === "parent") return { userId: matches[0]._id };

  return {
    warning: `No parent login linked for ${g.name}: the phone or email belongs to another account`,
  };
}

// Returns guardians ready to save. A login problem never blocks the admission.
export async function linkParentAccounts(guardians) {
  const docs = [];
  const warnings = [];

  for (const { createLogin, ...g } of guardians) {
    if (!g.user && createLogin && (g.phone || g.email)) {
      try {
        const { userId, warning } = await findOrCreateParent(g);
        if (userId) g.user = userId;
        if (warning) warnings.push(warning);
      } catch (err) {
        console.error("Parent account failed:", err.message);
        warnings.push(`No parent login created for ${g.name}`);
      }
    }
    docs.push(g);
  }
  return { docs, warnings };
}
