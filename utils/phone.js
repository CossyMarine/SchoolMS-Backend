// utils/phone.js — one phone rule for the whole backend
const KENYAN_MOBILE = /^(?:\+?254|0)?([17]\d{8})$/;
const INTERNATIONAL = /^\+[1-9]\d{6,14}$/;

const strip = (raw) =>
  String(raw ?? "").trim().replace(/[()\-\s.]/g, "").replace(/^00/, "+");

// { value, ok } — blank input is ok and gives ""
export function normalizePhone(raw) {
  const s = strip(raw);
  if (!s) return { value: "", ok: true };

  const ke = s.match(KENYAN_MOBILE);
  if (ke) return { value: `+254${ke[1]}`, ok: true };

  if (INTERNATIONAL.test(s)) return { value: s, ok: true };

  return { value: String(raw).trim(), ok: false };
}

// every way the same number may already be stored
export function phoneVariants(raw) {
  const original = String(raw ?? "").trim();
  if (!original) return [];

  const { value } = normalizePhone(original);
  const set = new Set([original, value]);

  if (value.startsWith("+254")) {
    const local = value.slice(4);
    [`254${local}`, `0${local}`, local].forEach((v) => set.add(v));
  }
  return [...set];
}
