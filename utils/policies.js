const idOf = (v) => String(v?._id ?? v);

/** Grading entries to freeze on an exam for one class; [] if the class has no subject or general policy */
export function freezePolicies(configs, classId) {
  const grading = configs.filter((c) => c.kind === "grading" && c.purpose !== "overall");
  const pick = (subject) => {
    const pool = grading.filter((c) =>
      subject ? c.subject && idOf(c.subject) === subject : !c.subject
    );
    return (
      pool.find((c) => c.classes.some((id) => idOf(id) === idOf(classId))) ||
      pool.find((c) => !c.classes.length)
    );
  };
  const entry = (p, subject) => ({
    class: idOf(classId),
    ...(subject && { subject }),
    name: p.name,
    version: p.version,
    family: idOf(p.family),
    scale: p.scale || "percentage",
    bands: p.usePoints === false ? p.bands.map(({ points, ...band }) => band) : p.bands,
    passMark: p.passMark,
  });

  const general = pick(null);
  const subjects = new Set(grading.filter((c) => c.subject).map((c) => idOf(c.subject)));
  return [
    ...(general ? [entry(general)] : []),
    ...[...subjects].flatMap((s) => (pick(s) ? [entry(pick(s), s)] : [])),
  ];
}
