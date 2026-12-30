// controllers/feeStructureController.js
// Fee setup, billing runs, per-student exceptions, arrears-aware roster and Excel imports.
// Every money-affecting write runs in ONE transaction together with its ledger-chain block.
// The code lives in ./feeStructure/; this file keeps the public imports unchanged.

export { previewBilling, runBillingNow, billNewStudents } from "./feeStructure/billing.js";
export {
  createStructure, updateStructure, setStructureStatus, deleteStructure, listStructures, getStructure,
} from "./feeStructure/structures.js";
export { setStudentOverride, listFeeStudents } from "./feeStructure/overrides.js";
export { getRoster } from "./feeStructure/roster.js";
export { importFees, importOverrides, importOpeningBalances } from "./feeStructure/imports.js";
