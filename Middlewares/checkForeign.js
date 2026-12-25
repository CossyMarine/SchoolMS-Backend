// Stops a bad or duplicate foreign record before an admission number is used up
import { StudentForeign } from "../models/LearnerExtras.js";

const text = (v) => String(v ?? "").trim();
const FORMATS = {
  passport: /^[A-Z0-9]{6,15}$/,
  alienId: /^[A-Z0-9]{5,15}$/,
  other: /^[A-Z0-9/-]{3,40}$/,
};

export const checkForeign = async (req, res, next) => {
  try {
    const f = req.body.records?.foreign;
    if (!f?.isForeign) return next();
    const fail = (message, status = 400) => res.status(status).json({ message });

    const countryOfOrigin = text(f.countryOfOrigin).slice(0, 60);
    const documentNumber = text(f.documentNumber).replace(/\s+/g, "").toUpperCase();

    if (!countryOfOrigin || !text(f.nationality) || !f.documentType || !documentNumber) {
      return fail("Foreign student: country, nationality, document type and number are required");
    }
    if (/^kenyan?$/i.test(text(f.nationality))) return fail("A Kenyan citizen should not be marked as foreign");
    if (!FORMATS[f.documentType]?.test(documentNumber)) return fail("Check the document type and number");
    if (f.permitExpiry && Number.isNaN(Date.parse(f.permitExpiry))) return fail("Permit expiry is not a valid date");

    if (await StudentForeign.exists({ countryOfOrigin, documentType: f.documentType, documentNumber })) {
      return fail("That document number belongs to another learner", 409);
    }
    next();
  } catch {
    res.status(500).json({ message: "Could not check the foreign student details" });
  }
};
