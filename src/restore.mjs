import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { debuglog } from "node:util";
import { openVerifiedHistory, readManagedImage, readVerifiedCheckpoint } from "./backup.mjs";
import { validateIssueImage } from "./issue-store.mjs";
import { parseWorkerRoster } from "./knowledge-authority.mjs";
import { readKnowledgeLocked, runKnowledgeOperationLocked } from "./knowledge-store.mjs";
import {
  assertRestoreIdle, makeRestoreGuard, parseRestoreGuard, readRestoreGuard, restoreMarkerPath, restoreReadOnlyPath,
  restoreTransactionDirectory,
} from "./restore-control.mjs";
import { issueIdPattern, parseIssuedIds, withOfflineRestoreLock } from "./store-init.mjs";
import { storePath } from "./work-query.mjs";

const ref = "refs/projman/backup";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const controlPaths = new Set(["epoch", "issued-ids.md", "workers.md"]);
const proposalFormat = "projman-proposal-v1";
const auditFormat = "projman-proposal-audit-v1";
const log = debuglog("projman");

function fail(message) { throw new Error(message); }

function stat(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function sync(path, type = 0) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | type);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncDir(path) { sync(path, constants.O_DIRECTORY); }

function writeNew(path, bytes) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); }
  finally { closeSync(fd); }
}

function verifyNoJournals(store) {
  const sibling = join(dirname(store), `.${basename(store)}.projman`);
  for (const path of [`${sibling}-journal`, `${sibling}-knowledge-journal`]) {
    if (stat(path)) fail(`Unfinished store transaction at ${path}; recover it before offline restore`);
  }
}

function directories(root) {
  const result = [];
  function walk(path) {
    for (const name of readdirSync(join(root, path)).sort()) {
      const child = path ? `${path}/${name}` : name;
      if (lstatSync(join(root, child)).isDirectory()) {
        result.push(child);
        walk(child);
      }
    }
  }
  walk("");
  return result.sort();
}

function imageDigest({ files, dirs }) {
  return sha(JSON.stringify([dirs, [...files.keys()].sort().map((path) => [path, sha(files.get(path))])]));
}

function readImage(path) {
  const present = stat(path);
  if (!present) return null;
  if (!present.isDirectory()) fail(`Expected a store directory, not a link or file: ${path}`);
  const image = { files: readManagedImage(path), dirs: directories(path) };
  return { ...image, digest: imageDigest(image) };
}

function epoch(bytes) {
  const match = /^# Store epoch\n\n([^\n]+)\n$/.exec(bytes?.toString("utf8") ?? "");
  if (!match || !uuid.test(match[1])) fail("Invalid checkpoint epoch");
  return match[1];
}

function readLedger(bytes) {
  return parseIssuedIds(bytes?.toString("utf8") ?? "");
}

function unavailableIds(files) {
  return readLedger(files.get("issued-ids.md")).filter((id) => !files.has(`issues/${id}.md`));
}

function same(a, b) { return a === b || (a !== undefined && b !== undefined && a.equals(b)); }

function selectFiles(live, tip, preserveLocalChanges, conflicts) {
  if (live === null) return new Map(tip);
  const result = new Map();
  const paths = new Set([...live.keys(), ...tip.keys()]);
  for (const path of [...paths].sort()) {
    if (controlPaths.has(path)) continue;
    const local = live.get(path);
    const incoming = tip.get(path);
    if (!preserveLocalChanges && !same(local, incoming)) {
      conflicts.push({ path, reason: "Live and backup differ without a verified live baseline" });
      continue;
    }
    // Keep an absent live path absent; the checkpoint does not override it.
    if (local !== undefined) result.set(path, local);
  }
  return result;
}

function envelope(bytes, path) {
  const end = bytes.indexOf("\n---\n", 4);
  if (end < 0 || bytes.subarray(0, 4).toString() !== "---\n") fail(`Invalid managed record: ${path}`);
  let fields;
  try { fields = JSON.parse(bytes.subarray(4, end).toString("utf8")); }
  catch { fail(`Invalid managed metadata: ${path}`); }
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) fail(`Invalid managed metadata: ${path}`);
  return { fields, body: bytes.subarray(end + 5) };
}

function fenceRecords(files) {
  for (const [path, bytes] of files) {
    if (!path.startsWith("issues/") && !path.startsWith("proposals/")) continue;
    const { fields, body } = envelope(bytes, path);
    if (path.startsWith("issues/")) {
      if (fields.claim === null) continue;
      const claim = fields.claim;
      if (fields.status !== "in-progress" || !claim || typeof claim.session !== "string" || !claim.session.trim() ||
          !Number.isSafeInteger(claim.generation) || claim.generation < 1 || claim.generation !== fields.claim_generation ||
          typeof claim.epoch !== "string" || !uuid.test(claim.epoch)) fail(`Invalid issue claim: ${path}`);
      fields.claim = null;
    } else {
      if (fields.format === auditFormat) continue;
      if (fields.format !== proposalFormat || !fields.assignments || typeof fields.assignments !== "object" ||
          !Object.hasOwn(fields.assignments, "curator") || !Object.hasOwn(fields.assignments, "reviewer")) {
        fail(`Invalid live proposal assignments: ${path}`);
      }
      if (fields.assignments.curator === null && fields.assignments.reviewer === null) continue;
      fields.assignments = { curator: null, reviewer: null };
    }
    files.set(path, Buffer.concat([Buffer.from(`---\n${JSON.stringify(fields)}\n---\n`), body]));
  }
}

function candidateDirs(files, liveDirs, conflicts) {
  const dirs = new Set(["projects"]);
  for (const path of files.keys()) {
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) dirs.add(parent);
  }
  for (const path of dirs) {
    if (files.has(path)) conflicts.push({ path, reason: "Reconciled file overlaps a directory" });
  }
  // An empty directory is not backed up. Keep it unless the reconciled image
  // actually chose a file at that path (or one of its ancestors).
  for (const path of liveDirs) {
    let overlapsFile = false;
    for (let parent = path; parent !== "."; parent = dirname(parent)) {
      if (files.has(parent)) { overlapsFile = true; break; }
    }
    if (!overlapsFile) dirs.add(path);
  }
  return [...dirs].sort();
}

function reconcile(store) {
  verifyNoJournals(store);
  const live = readImage(store);
  const guard = readRestoreGuard(store);
  const history = openVerifiedHistory(store);
  const [tipOid, ...prior] = history.oids;
  if (!tipOid) fail("No verified backup checkpoint exists");
  const liveEpoch = live && epoch(live.files.get("epoch"));
  const tip = readVerifiedCheckpoint(store, tipOid).files;
  const tipEpoch = epoch(tip.get("epoch"));
  const reservations = new Set(history.issueIds);
  const workers = new Set();
  const collectControls = (ledger, roster) => {
    for (const id of readLedger(ledger)) reservations.add(id);
    for (const worker of parseWorkerRoster(roster)) workers.add(worker);
  };
  const collect = (files) => {
    collectControls(files.get("issued-ids.md"), files.get("workers.md"));
    for (const path of files.keys()) {
      if (!path.startsWith("issues/")) continue;
      const id = path.slice("issues/".length, -3);
      if (!issueIdPattern.test(id)) fail(`Invalid issue reservation path: ${path}`);
      reservations.add(id);
    }
  };
  collect(tip);
  for (const oid of prior) {
    collectControls(history.readFile(oid, "issued-ids.md"), history.readFile(oid, "workers.md"));
  }
  if (live) collect(live.files);
  // An epoch identifies authority, not where live data diverged from backup.
  // With one matching-epoch checkpoint, preserve live data without importing
  // differences. With history, guessing a parent can resurrect a deletion
  // made after the tip, so stop on differing paths without local provenance.
  const preserveLocalChanges = prior.length === 0 && tipEpoch === liveEpoch;
  const conflicts = [];
  const files = selectFiles(live?.files ?? null, tip, preserveLocalChanges, conflicts);
  files.set("epoch", (live?.files ?? tip).get("epoch"));
  files.set("issued-ids.md", Buffer.from(`# Issued IDs\n${[...reservations].sort().map((id) => `- ${id}\n`).join("")}`));
  files.set("workers.md", Buffer.from(`# Workers\n${[...workers].sort().map((id) => `- ${JSON.stringify(id)}\n`).join("")}`));
  const dirs = candidateDirs(files, live?.dirs ?? [], conflicts);
  const summary = { ref, commit: tipOid, baseline: null, conflicts, readOnly: true };
  return { live, guard, files, dirs, summary };
}

function materialize(path, { files, dirs }) {
  mkdirSync(path, { mode: 0o700 });
  for (const dir of dirs) mkdirSync(join(path, dir), { mode: 0o700 });
  for (const [name, bytes] of files) writeNew(join(path, name), bytes);
  for (const dir of dirs.toReversed()) syncDir(join(path, dir));
  syncDir(path);
}

function verifyCandidate(path, image) {
  if (readImage(path)?.digest !== imageDigest(image)) fail("Reconciled data does not match its manifest");
  validateIssueImage(path, { reservedWithoutRecords: unavailableIds(image.files) });
  for (const file of image.files.keys()) {
    if (file.startsWith("proposals/")) {
      const id = file.slice("proposals/".length, -3);
      const { fields, body } = envelope(image.files.get(file), file);
      if (fields.format === auditFormat) {
        if (!uuid.test(id) || fields.id !== id || typeof fields.proposal !== "string" ||
            !uuid.test(fields.proposal) || fields.proposal === id || fields.revision !== sha(body)) {
          fail(`Invalid proposal audit snapshot: ${file}`);
        }
        continue;
      }
      runKnowledgeOperationLocked(path, "proposal-get", { proposal: id },
        { sessionID: "offline-restore-verification" });
    } else if (file.startsWith("knowledge/")) {
      const [, scope, ...parts] = file.split("/");
      readKnowledgeLocked(path, { scope, path: parts.join("/") });
    }
  }
}

function stagePath(store, requested) {
  if (!isAbsolute(requested)) fail("--stage must be an absolute directory outside the store checkout");
  const path = resolve(requested);
  const stage = join(realpathSync(dirname(path)), basename(path));
  const checkout = dirname(store);
  const within = (parent, child) => {
    const rest = relative(parent, child);
    return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
  };
  if (within(checkout, stage) || within(stage, checkout)) fail("--stage must be outside the store checkout");
  return stage;
}

function previewManifest(plan) {
  return JSON.stringify({
    version: 1,
    ...plan.summary,
    live: plan.live?.digest ?? null,
    guard: plan.guard,
    data: imageDigest(plan),
  });
}

function preview(store, stage) {
  assertRestoreIdle(store);
  const plan = reconcile(store);
  if (plan.summary.conflicts.length) {
    console.log(JSON.stringify(plan.summary));
    fail("Restore reconciliation conflicts; nothing staged");
  }
  fenceRecords(plan.files);
  mkdirSync(stage, { mode: 0o700 });
  const data = join(stage, "data");
  materialize(data, plan);
  verifyCandidate(data, plan);
  writeNew(join(stage, "preview.json"), previewManifest(plan));
  syncDir(stage);
  syncDir(dirname(stage));
  console.log(JSON.stringify(plan.summary));
}

function readControl(path) {
  const found = stat(path);
  if (!found?.isFile() || found.nlink !== 1 || found.size > 4096) fail(`Missing or invalid restore control file: ${path}`);
  return readFileSync(path, "utf8");
}

function verifyStage(stage, plan) {
  if (!stat(stage)?.isDirectory() || readdirSync(stage).sort().join("\0") !== "data\0preview.json" ||
      readControl(join(stage, "preview.json")) !== previewManifest(plan) ||
      readImage(join(stage, "data"))?.digest !== imageDigest(plan)) {
    fail("Restore stage is stale, tampered with, or incomplete; create a new preview");
  }
}

function transaction(store, id) {
  const marker = restoreMarkerPath(store);
  const directory = restoreTransactionDirectory(store, id);
  return {
    marker, directory, next: join(directory, "next"), previous: join(directory, "previous"),
    verifiedGuard: join(directory, "verified-guard"),
  };
}

function loadTransaction(store) {
  const marker = restoreMarkerPath(store);
  let record;
  try { record = JSON.parse(readControl(marker)); }
  catch (error) { fail(`Cannot read restore transaction: ${error.message}`); }
  if (!record || record.version !== 1 || typeof record.id !== "string" || !uuid.test(record.id) ||
      typeof record.commit !== "string" || !objectId.test(record.commit) ||
      !(record.before === null || (typeof record.before === "string" && digestPattern.test(record.before))) ||
      typeof record.after !== "string" || !digestPattern.test(record.after) || record.before === record.after ||
      !(record.beforeGuard === null || typeof record.beforeGuard === "string") ||
      typeof record.afterGuard !== "string" || record.beforeGuard === record.afterGuard) {
    fail("Invalid restore transaction record");
  }
  if (record.beforeGuard !== null) parseRestoreGuard(record.beforeGuard);
  if (parseRestoreGuard(record.afterGuard).transaction !== record.id) fail("Invalid activation receipt identity");
  const paths = transaction(store, record.id);
  if (!stat(paths.directory)?.isDirectory()) fail("Missing restore transaction directory");
  return { ...record, ...paths };
}

function move(from, to) {
  renameSync(from, to);
  syncDir(dirname(to));
  syncDir(dirname(from));
}

function pauseAt(point) {
  if (process.env.PROJMAN_TEST_PAUSE_AT !== point) return;
  process.stderr.write(`PROJMAN_TEST_PAUSED ${point}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function verifyRecoveryState(store, tx) {
  const activeImage = readImage(store);
  const nextImage = readImage(tx.next);
  const current = activeImage?.digest ?? null;
  const next = nextImage?.digest ?? null;
  const previous = readImage(tx.previous)?.digest ?? null;
  const guard = readRestoreGuard(store);
  if (guard !== tx.beforeGuard && guard !== tx.afterGuard) {
    fail("Restore read-only guard matches neither verified state; inspect the transaction offline");
  }
  const verified = next === tx.after ? nextImage : current === tx.after ? activeImage : null;
  const files = verified?.files;
  if (!files || readControl(tx.verifiedGuard) !== tx.afterGuard ||
      makeRestoreGuard(epoch(files.get("epoch")), tx.id, unavailableIds(files)) !== tx.afterGuard) {
    fail("Restore reservation receipt does not match the verified image; inspect the transaction offline");
  }
  if (current === tx.before && next === tx.after && previous === null) return "initial";
  if (current === null && next === tx.after && previous === tx.before) return "parked";
  if (current === tx.after && next === null && previous === tx.before) return "installed";
  fail("Restore transaction data does not match either verified image; inspect the transaction offline");
}

function installGuard(store, tx, desired) {
  const path = restoreReadOnlyPath(store);
  if (readRestoreGuard(store) !== desired) {
    if (desired === null) unlinkSync(path);
    else {
      const temporary = join(tx.directory, `guard-${randomUUID()}.tmp`);
      writeNew(temporary, desired);
      syncDir(tx.directory);
      move(temporary, path);
    }
  }
  if (desired !== null) sync(path);
  syncDir(dirname(store));
}

function finish(store, tx, direction) {
  verifyNoJournals(store);
  let state = verifyRecoveryState(store, tx);
  const desiredGuard = direction === "resume" ? tx.afterGuard : tx.beforeGuard;
  if (direction === "resume") {
    if (state === "initial" && tx.before !== null) {
      move(store, tx.previous);
      state = "parked";
      pauseAt("restore-after-park-old");
    }
    if (state !== "installed") {
      move(tx.next, store);
      pauseAt("restore-after-install");
    }
  } else {
    if (state === "installed") {
      move(store, tx.next);
      state = "parked";
    }
    if (state === "parked" && tx.before !== null) move(tx.previous, store);
  }
  installGuard(store, tx, desiredGuard);
  const expected = direction === "resume" ? "installed" : "initial";
  if (verifyRecoveryState(store, tx) !== expected || readRestoreGuard(store) !== desiredGuard) {
    fail("Restore final verification failed; the offline fence remains");
  }
  // Re-sync even when a previous process reached the terminal state before
  // completing the directory fsyncs of its final rename.
  syncDir(tx.directory);
  syncDir(dirname(store));
  pauseAt("restore-before-clear");
  verifyNoJournals(store);
  unlinkSync(tx.marker);
  syncDir(dirname(store));
  log("restore %s completed commit=%s transaction=%s", direction, tx.commit, tx.id);
  console.log(JSON.stringify({
    commit: tx.commit, outcome: direction === "resume" ? "activated" : "aborted",
    readOnly: desiredGuard !== null, previous: direction === "resume" && tx.before ? tx.previous : null,
  }));
}

function activate(store, stage) {
  assertRestoreIdle(store);
  const plan = reconcile(store);
  if (plan.summary.conflicts.length) {
    console.log(JSON.stringify(plan.summary));
    fail("Live data no longer reconciles with the verified backup; create a new preview");
  }
  fenceRecords(plan.files);
  verifyStage(stage, plan);
  // Neither mutable staging files nor staging metadata authorize these
  // writes: use only the freshly reconciled in-memory bytes.
  const newEpoch = randomUUID();
  const id = randomUUID();
  plan.files.set("epoch", Buffer.from(`# Store epoch\n\n${newEpoch}\n`));
  const record = {
    version: 1, id, commit: plan.summary.commit,
    before: plan.live?.digest ?? null, after: imageDigest(plan),
    beforeGuard: plan.guard, afterGuard: makeRestoreGuard(newEpoch, id, unavailableIds(plan.files)),
  };
  const tx = { ...record, ...transaction(store, record.id) };
  mkdirSync(tx.directory, { mode: 0o700 });
  materialize(tx.next, plan);
  verifyCandidate(tx.next, plan);
  writeNew(tx.verifiedGuard, tx.afterGuard);
  if (plan.live) {
    for (const path of plan.live.files.keys()) sync(join(store, path));
    for (const dir of plan.live.dirs.toReversed()) syncDir(join(store, dir));
    syncDir(store);
  }
  if (verifyRecoveryState(store, tx) !== "initial") fail("Live store changed during preparation; create a new preview");
  const temporary = join(tx.directory, "marker");
  writeNew(temporary, JSON.stringify(record));
  syncDir(tx.directory);
  syncDir(dirname(store));
  move(temporary, tx.marker);
  log("restore fenced commit=%s transaction=%s", tx.commit, tx.id);
  pauseAt("restore-after-marker");
  finish(store, tx, "resume");
}

export function run(args) {
  const [command, ...options] = args;
  const store = storePath(process.env.PROJMAN_STORE);
  if (command === "preview" && options.length === 4 && options[0] === "--ref" &&
      options[1] === ref && options[2] === "--stage") {
    return withOfflineRestoreLock(store, () => preview(store, stagePath(store, options[3])));
  }
  if (command === "activate" && options.length === 2 && options[0] === "--stage") {
    return withOfflineRestoreLock(store, () => activate(store, stagePath(store, options[1])));
  }
  if ((command === "resume" || command === "abort") && !options.length) {
    return withOfflineRestoreLock(store, () => finish(store, loadTransaction(store), command));
  }
  fail(`Usage (offline): projman-restore preview --ref ${ref} --stage <absolute-path> | activate --stage <absolute-path> | resume | abort`);
}
