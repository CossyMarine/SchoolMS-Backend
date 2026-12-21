// utils/studentImportRules.js
// Pure helpers for the student Excel/CSV import — no database or file access in here,
// so the same rules run for the preview and again (authoritatively) at commit time.

export const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
export const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Column header aliases — matched after norm(), so "Admission No.", "admission_no" and "ADM NO" all work.
export const FIELDS = {
  admissionNumber: { label: "Admission No", aliases: ["admissionnumber", "admissionno", "admno", "adm", "admission", "regno", "registrationnumber"] },
  firstName: { label: "First Name", aliases: ["firstname", "first", "givenname", "forename"] },
  lastName: { label: "Last Name", aliases: ["lastname", "last", "surname", "familyname"] },
  fullName: { label: "Full Name", aliases: ["fullname", "name", "studentname"] },
  gender: { label: "Gender", aliases: ["gender", "sex"] },
  dateOfBirth: { label: "Date of Birth", aliases: ["dateofbirth", "dob", "birthdate", "birthday"] },
  className: { label: "Class", aliases: ["class", "classname", "grade", "form", "gradeform"] },
  stream: { label: "Stream", aliases: ["stream", "streamname"] },
  dorm: { label: "Dorm", aliases: ["dorm", "dormitory", "house", "boardinghouse"] },
  guardianName: { label: "Guardian Name", aliases: ["guardianname", "parentname", "guardian", "parent", "guardian1name"] },
  guardianRelationship: { label: "Guardian Relationship", aliases: ["guardianrelationship", "relationship", "relation", "guardian1relationship"] },
  guardianPhone: { label: "Guardian Phone", aliases: ["guardianphone", "parentphone", "phone", "phonenumber", "contact", "guardiancontact", "guardian1phone"] },
  guardianEmail: { label: "Guardian Email", aliases: ["guardianemail", "parentemail", "email", "guardian1email"] },
  guardian2Name: { label: "Guardian 2 Name", aliases: ["guardian2name", "secondguardian", "parent2name"] },
  guardian2Relationship: { label: "Guardian 2 Relationship", aliases: ["guardian2relationship"] },
  guardian2Phone: { label: "Guardian 2 Phone", aliases: ["guardian2phone", "parent2phone"] },
};

export const FIELD_KEYS = Object.keys(FIELDS);

const ALIAS_TO_FIELD = new Map();
FIELD_KEYS.forEach((k) => FIELDS[k].aliases.forEach((a) => ALIAS_TO_FIELD.set(a, k)));
export const fieldForHeader = (header) => ALIAS_TO_FIELD.get(norm(header)) || null;

/* ------------------------------ dates ------------------------------ */

const pad = (n) => String(n).padStart(2, "0");
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const validYMD = (y, m, d) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

// Turns whatever came out of the cell into "YYYY-MM-DD", or hands back the original text if it can't.
// Kenyan convention: 05/03/2012 is 5 March (day first).
export function dobFromCell(v) {
  if (v == null || v === "") return "";
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10);
  if (typeof v === "number") {
    if (v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10); // Excel serial
    return String(v);
  }
  const s = clean(typeof v === "object" ? v.text ?? v.result ?? "" : v);
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/))) {
    return validYMD(+m[1], +m[2], +m[3]) ? `${m[1]}-${pad(m[2])}-${pad(m[3])}` : s;
  }
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/))) {
    let y = +m[3];
    if (y < 100) y += y > 30 ? 1900 : 2000;
    return validYMD(y, +m[2], +m[1]) ? `${y}-${pad(m[2])}-${pad(m[1])}` : s;
  }
  if ((m = s.match(/^(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})$/i))) {
    const mi = MONTHS.indexOf(m[2].toLowerCase());
    if (mi > -1 && validYMD(+m[3], mi + 1, +m[1])) return `${m[3]}-${pad(mi + 1)}-${pad(m[1])}`;
  }
  return s;
}

/* ------------------------- phones / names / gender ------------------------- */

// Kenyan mobiles: 0712345678, 712345678, 254712345678, +254 712 345 678 -> +254712345678
export function normPhone(raw) {
  const original = clean(raw);
  if (!original) return { value: "", ok: true };
  const s = original.replace(/[()\-\s.]/g, "");
  const m = s.match(/^(?:\+?254|0)?([17]\d{8})$/);
  return m ? { value: `+254${m[1]}`, ok: true } : { value: original, ok: false };
}

// "JOHN MWANGI" / "john mwangi" -> "John Mwangi"; mixed case is left alone (McDonald, O'Neil)
export function tidyName(s) {
  const v = clean(s);
  if (!v) return "";
  if (v !== v.toUpperCase() && v !== v.toLowerCase()) return v;
  return v.toLowerCase().replace(/(^|[\s'’-])([a-z])/g, (_, a, b) => a + b.toUpperCase());
}

export function normGender(raw) {
  const g = clean(raw).toLowerCase();
  if (!g) return { value: "", ok: true };
  if (["m", "male", "boy", "man"].includes(g)) return { value: "male", ok: true };
  if (["f", "female", "girl", "woman"].includes(g)) return { value: "female", ok: true };
  return { value: g, ok: false };
}

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* ------------------------------ validation ------------------------------ */

const streamNames = (c) => (c.streams || []).map((s) => (typeof s === "string" ? s : s.name));
const streamCapacity = (c, stream) => {
  const s = (c.streams || []).find((x) => (typeof x === "string" ? x : x.name) === stream);
  return s && typeof s === "object" ? s.capacity ?? null : null;
};

/**
 * ctx = {
 *   classes:   [{ _id, name, streams:[{name,capacity}], capacity }],
 *   dorms:     [{ _id, name, genderRestriction }]   (active only),
 *   admissions: Map(lowerAdm -> "Student Name"),
 *   people:    Map("first|last|dob" or "first|last||classId" -> admissionNumber),
 *   counts:    Map("classId|stream" -> activeStudents),
 *   settings:  { genderMode, dormMode },
 *   year:      current academic year or null,
 * }
 * Returns { rows, summary }. Each row keeps its editable text fields (normalised) plus
 * { status, issues[], resolved{} }.
 */
export function validateStudentRows(input, ctx) {
  const { genderMode = "askEachTime", dormMode = "none" } = ctx.settings || {};
  const classByName = new Map(ctx.classes.map((c) => [clean(c.name).toLowerCase(), c]));
  const dormByName = new Map(ctx.dorms.map((d) => [clean(d.name).toLowerCase(), d]));
  const seenAdm = new Map();
  const seenPeople = new Map();
  const today = new Date();

  const rows = input.map((src, i) => {
    const rowNo = Number(src.row) || i + 2;
    const issues = [];
    const err = (field, message) => issues.push({ level: "error", field, message });
    const warn = (field, message) => issues.push({ level: "warning", field, message });

    const r = { row: rowNo };
    FIELD_KEYS.forEach((k) => (r[k] = clean(src[k])));

    // ---- names ----
    if (r.fullName && (!r.firstName || !r.lastName)) {
      const parts = r.fullName.split(" ");
      if (!r.firstName) r.firstName = parts.shift();
      if (!r.lastName) r.lastName = parts.join(" ");
    }
    r.fullName = "";
    r.firstName = tidyName(r.firstName);
    r.lastName = tidyName(r.lastName);
    if (!r.firstName) err("firstName", "First name is missing");
    if (!r.lastName) err("lastName", "Last name is missing");

    // ---- admission number ----
    let autoAdmission = false;
    if (r.admissionNumber) {
      const key = r.admissionNumber.toLowerCase();
      if (ctx.admissions.has(key)) err("admissionNumber", `Already used by ${ctx.admissions.get(key)}`);
      else if (seenAdm.has(key)) err("admissionNumber", `Repeated — first used on row ${seenAdm.get(key)}`);
      else seenAdm.set(key, rowNo);
    } else {
      autoAdmission = true;
      if (!ctx.year) err("admissionNumber", "No current academic year is set, so a number can't be generated");
    }

    // ---- gender ----
    const g = normGender(r.gender);
    let gender = "";
    if (genderMode === "allMale") gender = "male";
    else if (genderMode === "allFemale") gender = "female";
    else if (!g.value) err("gender", "Gender is required for this school");
    else if (!g.ok) err("gender", `"${r.gender}" is not male or female`);
    else gender = g.value;
    r.gender = gender;

    // ---- date of birth ----
    r.dateOfBirth = dobFromCell(r.dateOfBirth);
    if (r.dateOfBirth) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.dateOfBirth)) {
        warn("dateOfBirth", `Date "${r.dateOfBirth}" not understood — will be left blank`);
        r.dateOfBirth = "";
      } else {
        const age = (today - new Date(`${r.dateOfBirth}T00:00:00Z`)) / (365.25 * 864e5);
        if (age < 2 || age > 25) warn("dateOfBirth", `Age ${Math.floor(age)} looks unusual`);
      }
    }

    // ---- class & stream ----
    let cls = classByName.get(r.className.toLowerCase());
    let stream = r.stream;
    if (!cls && r.className) {
      // "Grade 7 East" / "Grade 7-East" typed into the class column
      const want = r.className.toLowerCase().replace(/[-_]/g, " ").replace(/\s+/g, " ");
      for (const c of ctx.classes) {
        const hit = streamNames(c).find((s) => `${clean(c.name)} ${s}`.toLowerCase() === want);
        if (hit) {
          cls = c;
          stream = stream || hit;
          break;
        }
      }
    }
    if (!r.className) err("className", "Class is missing");
    else if (!cls) err("className", `Class "${r.className}" doesn't exist — create it first`);
    if (cls) {
      r.className = cls.name;
      const names = streamNames(cls);
      if (names.length) {
        const canon = names.find((s) => s.toLowerCase() === stream.toLowerCase());
        if (!stream) err("stream", `${cls.name} has streams (${names.join(", ")}) — pick one`);
        else if (!canon) err("stream", `Stream "${stream}" isn't on ${cls.name} (${names.join(", ")})`);
        else stream = canon;
      } else if (stream) {
        warn("stream", `${cls.name} has no streams — "${stream}" will be ignored`);
        stream = "";
      }
    }
    r.stream = stream;

    // ---- dorm ----
    let dorm = null;
    if (dormMode === "multiple" && r.dorm) {
      dorm = dormByName.get(r.dorm.toLowerCase()) || null;
      if (!dorm) err("dorm", `Dorm "${r.dorm}" doesn't exist or is inactive`);
      else if (dorm.genderRestriction !== "any" && gender && dorm.genderRestriction !== gender) {
        err("dorm", `${dorm.name} doesn't accept ${gender} students`);
      } else r.dorm = dorm.name;
    } else if (dormMode === "single") {
      dorm = ctx.dorms[0] || null;
      if (!dorm) err("dorm", "The school's dorm hasn't been set up yet");
      r.dorm = dorm ? dorm.name : "";
    } else {
      if (r.dorm && dormMode === "none") warn("dorm", "This school has no boarding — dorm ignored");
      r.dorm = dormMode === "multiple" ? r.dorm : "";
    }

    // ---- guardians ----
    const gp = normPhone(r.guardianPhone);
    const gp2 = normPhone(r.guardian2Phone);
    r.guardianPhone = gp.value;
    r.guardian2Phone = gp2.value;
    if (!gp.ok) warn("guardianPhone", `"${gp.value}" doesn't look like a Kenyan number — kept as typed`);
    if (!gp2.ok) warn("guardian2Phone", `"${gp2.value}" doesn't look like a Kenyan number — kept as typed`);
    r.guardianName = tidyName(r.guardianName);
    r.guardian2Name = tidyName(r.guardian2Name);
    if (r.guardianEmail && !EMAIL_RX.test(r.guardianEmail)) {
      warn("guardianEmail", "Email looks invalid — will be left blank");
      r.guardianEmail = "";
    }
    if (!r.guardianName && !r.guardianPhone) warn("guardianName", "No guardian contact — parents can't be reached by SMS");
    else if (r.guardianPhone && !r.guardianName) warn("guardianName", "Guardian name missing — saved as \"Guardian\"");

    // ---- possible duplicate of an existing / earlier student ----
    if (r.firstName && r.lastName && !issues.some((x) => x.field === "admissionNumber" && x.level === "error")) {
      const base = `${r.firstName}|${r.lastName}`.toLowerCase();
      const key = r.dateOfBirth ? `${base}|${r.dateOfBirth}` : cls ? `${base}||${cls._id}` : null;
      if (key) {
        if (ctx.people.has(key)) warn("firstName", `Looks like ${ctx.people.get(key)} who is already enrolled`);
        else if (seenPeople.has(key)) warn("firstName", `Looks like the student on row ${seenPeople.get(key)}`);
        else seenPeople.set(key, rowNo);
      }
    }

    const status = issues.some((x) => x.level === "error") ? "error" : issues.length ? "warning" : "ok";
    return {
      ...r,
      status,
      issues,
      autoAdmission,
      resolved: { classId: cls ? String(cls._id) : null, stream, dormId: dorm ? String(dorm._id) : null },
    };
  });

  /* ---------------- summary ---------------- */
  const usable = rows.filter((r) => r.status !== "error");
  const incoming = new Map();
  usable.forEach((r) => {
    const k = `${r.resolved.classId}|${r.resolved.stream}`;
    incoming.set(k, (incoming.get(k) || 0) + 1);
  });

  const capacityWarnings = [];
  incoming.forEach((n, k) => {
    const [classId, stream] = k.split("|");
    const c = ctx.classes.find((x) => String(x._id) === classId);
    if (!c) return;
    const cap = stream ? streamCapacity(c, stream) : c.capacity ?? null;
    const have = ctx.counts.get(k) || 0;
    if (cap && have + n > cap) {
      capacityWarnings.push({ name: `${c.name}${stream ? ` ${stream}` : ""}`, capacity: cap, current: have, incoming: n });
    }
  });

  const byClass = {};
  usable.forEach((r) => {
    const k = `${r.className}${r.stream ? ` ${r.stream}` : ""}`;
    byClass[k] = (byClass[k] || 0) + 1;
  });

  const unknownClasses = [
    ...new Set(rows.filter((r) => r.issues.some((x) => x.field === "className" && x.message.includes("doesn't exist"))).map((r) => r.className)),
  ];

  const summary = {
    total: rows.length,
    ok: rows.filter((r) => r.status === "ok").length,
    warnings: rows.filter((r) => r.status === "warning").length,
    errors: rows.length - usable.length,
    autoAdmission: usable.filter((r) => r.autoAdmission).length,
    male: usable.filter((r) => r.gender === "male").length,
    female: usable.filter((r) => r.gender === "female").length,
    byClass: Object.entries(byClass).map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name)),
    capacityWarnings,
    unknownClasses,
  };

  return { rows, summary };
}
