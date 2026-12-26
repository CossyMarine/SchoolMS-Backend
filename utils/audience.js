// utils/audience.js — who a fee bills: everyone, everyone except…, or only…
const ids = (a) => (Array.isArray(a) ? a.map(String).filter((x) => /^[a-f\d]{24}$/i.test(x)) : []);

export const cleanAudience = (a) => ({
  mode: ["except", "only"].includes(a?.mode) ? a.mode : "all",
  classes: ids(a?.classes),
  students: ids(a?.students),
  boarding: ["boarder", "day"].includes(a?.boarding) ? a.boarding : "",
  sponsorship: (Array.isArray(a?.sponsorship) ? a.sponsorship : []).filter((x) => ["internal", "external"].includes(x)),
});

// A student "matches" if ANY chosen filter fits
export function inAudience(audience, student, sponsorType) {
  if (!audience?.mode || audience.mode === "all") return true;
  const match =
    (audience.classes || []).map(String).includes(String(student.class)) ||
    (audience.students || []).map(String).includes(String(student._id)) ||
    (audience.boarding === "boarder" && (student.boardingStatus ? student.boardingStatus === "boarder" : !!student.dorm)) ||
    (audience.boarding === "day" && (student.boardingStatus ? student.boardingStatus === "day" : !student.dorm)) ||
    (audience.sponsorship || []).includes(sponsorType);
  return audience.mode === "only" ? match : !match;
}

export const describeAudience = (a) => {
  if (!a?.mode || a.mode === "all") return "Everyone";
  const parts = [
    a.classes?.length && `${a.classes.length} class(es)`,
    a.students?.length && `${a.students.length} student(s)`,
    a.boarding && `${a.boarding}s`,
    a.sponsorship?.length && `${a.sponsorship.join(" & ")} sponsored`,
  ].filter(Boolean);
  return `${a.mode === "only" ? "Only" : "Everyone except"}: ${parts.join(", ") || "nobody chosen"}`;
};
