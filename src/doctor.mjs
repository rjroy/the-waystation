import { join } from "node:path";
import { AllocatorHistoryUnavailableError, checkAllocatorContinuity } from "./allocator-continuity.mjs";
import { validateCanonicalIssuedIds, validateIssueReservations } from "./issue-store.mjs";
import { readProjects } from "./project-records.mjs";
import { resolveStore } from "./store-config.mjs";
import {
  assertStoreDirectory, pendingStoreTransactions, readStoreEpoch, readStoreIssuedIds, readStoreWorkerRoster,
} from "./store-init.mjs";
import { readIssues, storePath } from "./work-query.mjs";

export const doctorUsage = "Usage: WAYSTATION_STORE=<absolute-store-path> waystation doctor";

const storeChecks = ["Store directory", "Store metadata", "Worker roster", "Project records", "Issue records",
  "Issue file reservations", "Canonical issued IDs", "Issued-ID continuity"];
const historyGuidance = "Use the store's full Git checkout with committed ledger history, then rerun doctor.";

// The caller is responsible for keeping the store and checkout stable while
// checking. This API neither acquires a write lock nor emits CLI output.
export function checkStoreIntegrity(configuredStore) {
  const checks = [];
  function report(status, name, detail) {
    checks.push({ status, name, detail });
  }
  function check(name, path, guidance, action) {
    try {
      const result = action();
      report("PASS", name);
      return result;
    } catch (error) {
      report("FAIL", name, `${path}: ${error.message}. ${guidance}`);
      return undefined;
    }
  }
  function skip(names, reason) {
    for (const name of names) report("INCOMPLETE", name, reason);
  }

  let store, journals;
  try { store = storePath(configuredStore); }
  catch (error) {
    skip(["Transaction state", ...storeChecks], `${error.message} Verify WAYSTATION_STORE and rerun doctor.`);
    return checks;
  }
  try { journals = pendingStoreTransactions(store); }
  catch (error) {
    report("INCOMPLETE", "Transaction state", `${error.message}. Verify access to the store's parent directory and rerun doctor.`);
  }
  if (journals?.length) {
    report("INCOMPLETE", "Transaction state", `${journals.join(", ")}: interrupted transaction; let the active writer finish or recover the store before rerunning doctor.`);
  }
  if (!journals || journals.length) {
    skip(storeChecks, "Transaction state must be clear before checking the store.");
    return checks;
  }
  report("PASS", "Transaction state");

  if (!check("Store directory", store, "Verify WAYSTATION_STORE or recover the missing directory.", () => {
    assertStoreDirectory(store);
    return true;
  })) {
    skip(storeChecks.slice(1), "Resolve the store directory failure and rerun doctor.");
    return checks;
  }
  const ids = check("Store metadata", store, "Recover epoch or issued-ids.md from a known-good store image.", () => {
    readStoreEpoch(store);
    try { return new Set(readStoreIssuedIds(store)); }
    catch (cause) { throw new Error(`issued-ids.md: ${cause.message}`, { cause }); }
  });
  check("Worker roster", join(store, "workers.md"), "Restore a valid worker roster from the authoritative store.",
    () => readStoreWorkerRoster(store));

  const projectPath = join(store, "projects");
  const projects = check("Project records", projectPath, "Inspect the project records and restore the affected registration.", () => {
    assertStoreDirectory(projectPath);
    return readProjects(projectPath);
  });
  const issuePath = join(store, "issues");
  let records;
  if (projects) {
    // The reader checks the actual owner in each record. An issue transferred
    // to another project keeps its allocation ID and may retain an old prefix.
    records = check("Issue records", issuePath, "Inspect the affected issue fields and restore any missing owner registration.",
      () => readIssues(store, projects));
  } else {
    skip(["Issue records"], "Resolve the project record failures and rerun doctor.");
  }
  if (ids && records) {
    check("Issue file reservations", issuePath, "Reconcile the issue files with issued-ids.md; do not discard issued IDs.",
      () => validateIssueReservations(ids, records));
  } else {
    skip(["Issue file reservations"], "Resolve the store metadata or issue record failures and rerun doctor.");
  }
  if (!ids || !projects) {
    skip(["Canonical issued IDs", "Issued-ID continuity"], "Resolve the store metadata or project record failures and rerun doctor.");
    return checks;
  }
  check("Canonical issued IDs", join(store, "issued-ids.md"), "Reconcile the live ledger with the current project IDs.",
    () => validateCanonicalIssuedIds(ids, projects));
  try {
    const incomplete = checkAllocatorContinuity(store, ids, projects, { requireFullHistory: true });
    if (incomplete) report("INCOMPLETE", "Issued-ID continuity", `${store}: ${incomplete}. ${historyGuidance}`);
    else report("PASS", "Issued-ID continuity");
  } catch (error) {
    if (error instanceof AllocatorHistoryUnavailableError) {
      report("INCOMPLETE", "Issued-ID continuity", `${store}: ${error.message}. ${historyGuidance}`);
    } else {
      report("FAIL", "Issued-ID continuity", `${store}: ${error.message}. Reconcile issued-ids.md with the current branch's Git history before allocating IDs.`);
    }
  }
  return checks;
}

export function runDoctor(args) {
  if (args.length !== 0) throw new Error(doctorUsage);
  const checks = checkStoreIntegrity(resolveStore());
  for (const { status, name, detail } of checks) console.log(`${status} ${name}${detail ? `: ${detail}` : ""}`);
  return checks.every(({ status }) => status === "PASS") ? 0 : 1;
}
