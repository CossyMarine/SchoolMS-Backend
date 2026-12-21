const key = (y, t) => `${y}|${t}`;
export function applyCover(inv, sp) {
  const early = sp?.startsAt?.academicYear &&
    key(inv.academicYear, inv.term).localeCompare(key(sp.startsAt.academicYear, sp.startsAt.term), undefined, { numeric: true }) < 0;
  const extras = new Set((sp?.includeExtras || []).map(String));
  let fixedLeft = sp?.cover === "fixed" ? sp.value : 0;
  for (const li of inv.lineItems) {
    const gross = li.amountExpected + (li.sponsored || 0);
    const covered = sp && (early || li.kind === "arrears"
      ? sp.includeArrears
      : li.kind === "fee" || extras.has(String(li.feeTypeId)));
    let want = 0;
    if (covered) {
      if (sp.cover === "full") want = gross;
      else if (sp.cover === "percent") want = Math.round((gross * sp.value) / 100);
      else want = Math.min(gross, fixedLeft);
    }
    want = Math.max(0, Math.min(want, gross - li.amountPaid));
    if (sp?.cover === "fixed") fixedLeft -= want;
    li.sponsored = want;
    li.amountExpected = gross - want;
  }
}
