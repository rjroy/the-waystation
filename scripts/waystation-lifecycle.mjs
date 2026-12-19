import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lchownSync, linkSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import jsonc from "jsonc-parser";
import { ArtifactError, inventoryArtifact } from "./waystation-artifact.mjs";
import { checkWickSurroundings, receiptMatchesWickDaily } from "./waystation-wick-daily.mjs";
import {
  activationApproval, cleanAbsolute, fileState, fingerprint, hostSettings, inspectMagazineSocket, inspectPath, inspectPlan, linkState,
  permittedPreviousBackup, PlanError, receiptMatchesHerdr, receiptMatchesUpgrade, retainedApplication, retainedBackup,
  serviceUpgradeLock, wickReaderPaths, wickScheduleOff,
} from "./waystation-install.mjs";

const drift = "target_drift";
const invalidReceipt = "receipt_invalid";
const digestPattern = /^[a-f0-9]{64}$/;
const recoverablePhases = ["applying", "rolling_back", "recovery_required", "fresh_removing"];
const safeFailureCodes = new Set([
  drift, invalidReceipt, "runtime_manager_failed", "runtime_unit_unsupported",
  "runtime_unit_drift", "runtime_service_unverified", "runtime_socket_unverified",
]);

function isFresh(transaction) {
  return transaction.kind === "fresh";
}

function fail(code, path, message) {
  throw new PlanError(code, path, message);
}

function failureDetail(operation, error) {
  if (!(error instanceof PlanError)) return "";
  const { code } = error;
  return safeFailureCodes.has(code) ? ` ${operation} cause: ${code}.` : "";
}

function assertRuntime(runtime, { readiness, wickDaily }) {
  if (managedRuntime(runtime)) {
    if (["inspectUserUnit", "activateUserUnit", "verifyUserUnit"].some((key) => typeof runtime[key] !== "function")) {
      fail("runtime_required", null, "Expected the complete user-service runtime adapter.");
    }
  } else if (wickDaily) {
    fail("runtime_required", null, "Wick Daily activation and rollback require managed daemon dependency checks.");
  } else if (readiness?.after?.magazineSocket !== undefined) {
    fail("runtime_required", null, "Magazine activation and rollback require the managed service readiness adapter.");
  } else if (typeof runtime?.reloadUserManager !== "function" || typeof runtime?.restartUserUnit !== "function") {
    fail("runtime_required", null, "An explicit user-service runtime adapter is required.");
  }
}

function managedRuntime(runtime) {
  return runtime?.inspectUserUnit !== undefined || runtime?.activateUserUnit !== undefined;
}

function assertFreshRuntime(runtime) {
  if (["inspectAbsentUserUnit", "startFreshUserUnit", "stopFreshUserUnit", "reloadAfterFreshRemoval", "verifyUserUnit"]
    .some((key) => typeof runtime?.[key] !== "function")) {
    fail("runtime_required", null, "An explicit fresh user-service runtime adapter is required.");
  }
}

function ownedParent(path, code, privateOnly = false) {
  const parent = dirname(path);
  const { uid, mode } = inspectPath(parent, "directory", { code });
  if (uid !== process.geteuid() || (mode & (privateOnly ? 0o077 : 0o022)) !== 0) {
    fail(code, parent, "Expected an owner-controlled directory.");
  }
}

function overlaps(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function authorizeTargets(host, transaction, config, receipt) {
  const { service, appDir, herdrHome, openCodeConfig } = host;
  const paths = transaction.changes.map(({ path }) => path);
  const scope = [config, appDir, herdrHome, openCodeConfig, service.store, service.socket, service.magazineSocket,
    service.runtimeDir, service.unit, service.unitSource,
    transaction.artifact?.directory, transaction.previousBackup?.directory, ...paths].filter((path) => typeof path === "string");
  if (!cleanAbsolute(transaction.artifact?.directory) || !cleanAbsolute(receipt) ||
      scope.some((path) => overlaps(path, receipt))) {
    fail(invalidReceipt, receipt, "The receipt must be a separate absolute path outside deployment inputs and targets.");
  }
  ownedParent(receipt, invalidReceipt, true);
  for (const path of paths) ownedParent(path, drift);
}

function authorizeClients(host, transaction, receipt) {
  const { herdr, wickDaily } = transaction;
  if (!receiptMatchesHerdr(host, herdr)) return false;
  for (const { path, before, after } of herdr?.changes ?? []) {
    ownedBinary(path, after);
    if (before !== null) {
      ownedBinary(path, before);
      if (before.mode !== after.mode || before.uid !== after.uid || before.gid !== after.gid) return false;
    }
  }
  if (!receiptMatchesWickDaily(host, transaction)) return false;
  for (const { path } of wickDaily?.changes ?? []) {
    if (overlaps(path, receipt)) return false;
    ownedParent(path, drift);
  }
  return true;
}

async function authorizeFresh(host, transaction, config, receipt) {
  const { freshCoreChangesMatch } = await import("./waystation-fresh.mjs");
  const { artifact, changes, previousApp, readiness, registration } = transaction;
  const { service } = host;
  if (!cleanAbsolute(artifact?.directory) || previousApp !== null || registration !== null ||
      transaction.previousBackup !== undefined) {
    fail(invalidReceipt, receipt, "Expected an explicitly absent previous application and unit registration.");
  }
  const expected = { before: null, after: {
    unit: service.unit, unitSource: service.unitSource, node: service.node,
    entrypoint: join(artifact.directory, "app/bin/waystation-service.mjs"), socket: service.socket,
    ...(service.magazineSocket === undefined ? {} : { magazineSocket: service.magazineSocket }),
  } };
  let matches;
  try {
    matches = freshCoreChangesMatch({ host, config, directory: artifact.directory, changes }) &&
      fingerprint(readiness ?? null) === fingerprint(expected) && authorizeClients(host, transaction, receipt);
  } catch (error) {
    if (!(error instanceof PlanError)) throw error;
  }
  if (!matches) fail(invalidReceipt, receipt, "Receipt images do not describe the permitted fresh install.");
  authorizeTargets(host, transaction, config, receipt);
  return basename(service.unit);
}

async function authorize(transaction, config, receipt) {
  const { host, state } = hostSettings(config);
  const { service, activation, appDir, openCodeConfig, waystationService } = host;
  const unitName = basename(service.unit);
  if (!service.unitSource || !activation || !/^[A-Za-z0-9][A-Za-z0-9_.@-]*\.service$/.test(unitName)) {
    fail("activation_unsupported", config, "Upgrade requires an explicitly linked user service and managed CLI.");
  }
  if (transaction.config !== config || transaction.configHash !== fingerprint(state) ||
      transaction.unit !== service.unit || isFresh(transaction) !== (appDir === null)) {
    fail(drift, config, "Deployment settings no longer authorize the transaction targets.");
  }
  if (isFresh(transaction)) return authorizeFresh(host, transaction, config, receipt);

  const { changes, registration, artifact, previousApp, previousBackup } = transaction;
  const allowed = [[service.unitSource, "file"], ...(waystationService ? [[openCodeConfig, "file"]] : []),
    [activation.cli, "link"], ...(previousBackup ? [[activation.backupCli, "link"]] : [])];
  if (registration?.target !== service.unitSource ||
      !Array.isArray(changes) || changes.length !== allowed.length ||
      allowed.some(([path, kind], index) => changes[index]?.path !== path || changes[index].kind !== kind)) {
    fail(drift, config, "Deployment settings no longer authorize the transaction targets.");
  }
  if (previousApp?.directory !== appDir || !digestPattern.test(previousApp.digest)) {
    fail(invalidReceipt, receipt, "Receipt does not identify the authorized previous application.");
  }
  if (previousBackup !== undefined && (!activation.backupCli || !digestPattern.test(previousBackup?.digest) ||
      !permittedPreviousBackup(previousBackup.directory, host, config, artifact?.directory))) {
    fail(invalidReceipt, receipt, "Receipt does not identify the authorized previous backup application.");
  }
  authorizeTargets(host, transaction, config, receipt);
  const oldCli = join(appDir, "bin/waystation.mjs");
  const nextCli = join(artifact.directory, "app/bin/waystation.mjs");
  const cli = changes.at(previousBackup ? -2 : -1);
  if (![oldCli, relative(dirname(cli.path), oldCli)].includes(cli.before?.target) ||
      cli.after?.target !== nextCli) {
    fail(invalidReceipt, receipt, "Receipt CLI targets do not match the authorized upgrade.");
  }
  let matches;
  try {
    for (const { path, kind, before, after } of changes) {
      ownedState(path, kind, before);
      if (after !== null) ownedState(path, kind, after);
    }
    matches = await receiptMatchesUpgrade(host, artifact.directory, changes, transaction.readiness, previousBackup) &&
      authorizeClients(host, transaction, receipt);
  } catch (error) {
    if (!(error instanceof PlanError)) throw error;
  }
  if (!matches) fail(invalidReceipt, receipt, "Receipt images do not describe the permitted upgrade.");
  return unitName;
}

function assertContext({ config, configHash, unit, registration, kind }) {
  if (fingerprint(fileState(config, drift)) !== configHash) fail(drift, config, "Host settings changed.");
  if (kind !== "fresh") expectState(unit, linkState(unit, drift), registration);
}

function expectState(path, actual, expected) {
  if (fingerprint(actual) !== fingerprint(expected)) fail(drift, path, "Target changed since it was approved.");
}

function ownedState(path, kind, state) {
  if (state?.uid !== process.geteuid() || !Number.isInteger(state.gid) ||
      (kind === "file" && (typeof state.text !== "string" || !Number.isInteger(state.mode) ||
        state.mode < 0 || state.mode > 0o777)) ||
      (kind === "link" && typeof state.target !== "string")) {
    fail(drift, path, "Expected an owner-controlled managed target.");
  }
  return state;
}

function readTarget(change) {
  const { path, kind, before, after } = change;
  if ((before === null || after === null) &&
      !inspectPath(path, kind === "file" ? "file" : "symlink", { code: drift, optional: true })) {
    return null;
  }
  return ownedState(path, kind, kind === "file" ? fileState(path, drift) : linkState(path, drift));
}

function ownedBinary(path, state) {
  if (typeof state?.bytes !== "string" || Buffer.from(state.bytes, "base64").toString("base64") !== state.bytes ||
      !Number.isInteger(state.mode) || state.mode < 0 || state.mode > 0o777 || (state.mode & 0o022) !== 0 ||
      state.uid !== process.geteuid() || !Number.isInteger(state.gid)) {
    fail(drift, path, "Expected a safe managed Herdr file image.");
  }
}

function readBinary({ path }) {
  return fileState(path, drift, { binary: true, optional: true });
}

function imageStates(changes, required, read) {
  return changes.map((change) => {
    const { path, before, after } = change;
    const actual = fingerprint(read(change));
    // In recovery either verified image is safe, but an unrelated edit never is.
    if (required === "known") {
      if (actual === fingerprint(before)) return "before";
      if (actual === fingerprint(after)) return "after";
    } else if (actual === fingerprint(change[required])) {
      return required;
    }
    fail(drift, path, "Target does not match the expected transaction image.");
  });
}

function states(transaction, required) {
  assertContext(transaction);
  const existing = imageStates(transaction.changes, required, readTarget);
  verifyPreviousBackup(transaction);
  return existing;
}

function verifyPreviousBackup({ previousBackup, changes }) {
  if (!previousBackup) return;
  const { path, before } = changes.at(-1);
  expectState(path, retainedBackup(path, before, (directory) => directory === previousBackup.directory), previousBackup);
}

function herdrStates(transaction, required) {
  return imageStates(transaction.herdr?.changes ?? [], required, readBinary);
}

function wickStates(transaction, required, options) {
  if (!transaction.wickDaily) return { images: [], enabled: false };
  const enabled = checkWickSurroundings(transaction, options);
  return { images: imageStates(transaction.wickDaily.changes, required, readBinary), enabled };
}

function wickRuntimeTarget(runtime, transaction) {
  if (typeof runtime?.inspectWickDaily !== "function") {
    fail("runtime_required", transaction.unit, "Wick Daily requires user-manager inspection.");
  }
  const [servicePath, timerPath] = transaction.wickDaily.changes.map(({ path }) => path);
  // The runtime unit search root is host authority, not a receipt-supplied path.
  const { host, state } = hostSettings(transaction.config);
  if (fingerprint(state) !== transaction.configHash) fail(drift, transaction.config, "Host settings changed.");
  return { target: { servicePath, timerPath }, runtimeDir: host.service.runtimeDir };
}

async function inspectWick(runtime, transaction, validate, allowPendingReload = false) {
  if (!transaction.wickDaily) return;
  validate();
  const { target, runtimeDir } = wickRuntimeTarget(runtime, transaction);
  const options = { runtimeDir };
  // Only recovery may observe the manager between publication and daemon-reload.
  // The files still have to match one of the two approved images at every path.
  if (allowPendingReload) options.allowPendingReload = true;
  await runtime.inspectWickDaily(target, options);
  validate();
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function prepareFile(path, { text, bytes, mode, uid, gid }) {
  const fd = openSync(path, "wx", 0o600);
  try {
    if (fstatSync(fd).gid !== gid) fchownSync(fd, uid, gid);
    writeFileSync(fd, bytes === undefined ? text : Buffer.from(bytes, "base64"));
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function atomicEntry(path, kind, state, check, noReplace = false) {
  ownedParent(path, drift);
  const directory = mkdtempSync(join(dirname(path), ".waystation-swap-"));
  const replacement = join(directory, "entry");
  try {
    if (kind === "file") prepareFile(replacement, state);
    else {
      symlinkSync(state.target, replacement);
      if (lstatSync(replacement).gid !== state.gid) lchownSync(replacement, state.uid, state.gid);
      syncDirectory(directory);
    }
    check();
    if (noReplace) linkSync(replacement, path);
    else renameSync(replacement, path);
    syncDirectory(dirname(path));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function swapTarget(transaction, journal, change, from, to, read = readTarget) {
  const check = () => {
    assertContext(transaction);
    expectState(journal.path, fileState(journal.path, invalidReceipt), journal.state);
    expectState(change.path, read(change), change[from]);
    if (transaction.previousBackup && change === transaction.changes.at(-1)) verifyPreviousBackup(transaction);
  };
  if (change.before?.bytes !== undefined && change.before.bytes === change.after?.bytes) return check();
  if (change[to] !== null) {
    // Binary images must have exactly one link even if the publisher dies
    // between publication and staging cleanup. Rename after the checked
    // absence, under the managed unit lock and exclusive-editing contract.
    const noReplace = change[from] === null && change[to].bytes === undefined;
    atomicEntry(change.path, change.kind, change[to], check, noReplace);
  } else {
    ownedParent(change.path, drift);
    check();
    unlinkSync(change.path);
    syncDirectory(dirname(change.path));
  }
}

function receiptData(transaction, phase) {
  const data = {
    format: 2, phase, transaction,
    images: transaction.changes.map(({ before, after }) => [fingerprint(before), fingerprint(after)]),
  };
  return { ...data, checksum: fingerprint(data) };
}

function newJournal(path, transaction) {
  if (inspectPath(path, "file", { code: invalidReceipt, optional: true })) {
    fail(invalidReceipt, path, "Apply needs a new receipt path.");
  }
  const parent = inspectPath(dirname(path), "directory", { code: invalidReceipt });
  const record = receiptData(transaction, "applying");
  const state = { text: JSON.stringify(record), mode: 0o600, uid: parent.uid, gid: parent.gid };
  atomicEntry(path, "file", state, () => {
    if (inspectPath(path, "file", { code: invalidReceipt, optional: true })) {
      fail(invalidReceipt, path, "Apply needs a new receipt path.");
    }
  }, true);
  return { path, state, record };
}

function readJournal(path) {
  ownedParent(path, invalidReceipt, true);
  const state = fileState(path, invalidReceipt);
  if (state.uid !== process.geteuid() || state.mode !== 0o600) {
    fail(invalidReceipt, path, "Expected a private owner-controlled receipt.");
  }
  let record;
  try { record = JSON.parse(state.text); } catch {
    fail(invalidReceipt, path, "Expected a valid upgrade receipt.");
  }
  if (record?.format !== 2 || !["applied", ...recoverablePhases].includes(record.phase) ||
      !Array.isArray(record.transaction?.changes) || !digestPattern.test(record.transaction.digest ?? "") ||
      record.transaction.changes.some((change) => change?.before === undefined || change.after === undefined) ||
      (record.phase === "fresh_removing" && !isFresh(record.transaction))) {
    fail(invalidReceipt, path, "Receipt does not contain a recoverable upgrade.");
  }
  const expected = receiptData(record.transaction, record.phase);
  if (expected.checksum !== record.checksum || fingerprint(expected.images) !== fingerprint(record.images ?? null)) {
    fail(invalidReceipt, path, "Receipt does not contain a recoverable upgrade.");
  }
  return { path, state, record };
}

function mark(journal, phase) {
  const record = receiptData(journal.record.transaction, phase);
  const state = { ...journal.state, text: JSON.stringify(record) };
  atomicEntry(journal.path, "file", state, () => {
    ownedParent(journal.path, invalidReceipt, true);
    expectState(journal.path, fileState(journal.path, invalidReceipt), journal.state);
  });
  journal.state = state;
  journal.record = record;
}

function markRecovery(journal) {
  if (journal.record.phase === "fresh_removing") return;
  try { mark(journal, "recovery_required"); } catch {
    // The previous durable intent remains usable if the phase update fails.
  }
}

async function underLock(unitSource, operation, { create = true } = {}) {
  const lock = serviceUpgradeLock(unitSource);
  const errorCode = "activation_lock_failed";
  const busy = 73;
  ownedParent(unitSource, drift);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_CREAT : 0);
  let fd;
  try {
    fd = openSync(lock, flags, 0o600);
  } catch {
    fail(errorCode, unitSource, "Cannot open the managed unit upgrade lock.");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0) {
      fail(errorCode, unitSource, "The managed unit upgrade lock is not a private regular file.");
    }
    // The helper locks the inherited open file description. Keep our descriptor
    // open across asynchronous runtime calls and never unlink the lock inode.
    const result = spawnSync("flock", ["-x", "-n", "-E", String(busy), "3"], {
      stdio: ["ignore", "ignore", "ignore", fd], timeout: 1000,
    });
    if (result.status === busy) fail("activation_busy", unitSource, "Another process is changing this deployment.");
    if (result.error || result.signal || result.status !== 0) {
      fail(errorCode, unitSource, "Cannot lock the managed unit with util-linux flock.");
    }
    const current = inspectPath(lock, "file", { code: errorCode });
    if (current.dev !== stat.dev || current.ino !== stat.ino) {
      fail(errorCode, unitSource, "The managed unit upgrade lock changed during acquisition.");
    }
    return await operation();
  } finally {
    closeSync(fd);
  }
}

function verifyArtifact({ directory, digest }) {
  inspectPath(directory, "directory", { code: drift });
  let inventory;
  try {
    inventory = inventoryArtifact(directory, { exactRoot: true });
  } catch (error) {
    if (!(error instanceof ArtifactError)) throw error;
    fail(drift, directory, "Cannot verify the approved staged artifact.");
  }
  if (inventory.digest !== digest) fail(drift, directory, "The staged artifact changed since it was approved.");
  return inventory.entries;
}

function verifyPreviousApplication({ directory, digest }) {
  if (retainedApplication(directory).digest !== digest) {
    fail(drift, directory, "The retained Waystation application changed since it was approved.");
  }
}

function requireApproval(transaction, approve, path) {
  if (typeof approve !== "string" || !digestPattern.test(approve) ||
      transaction.digest !== approve || activationApproval(transaction) !== approve) {
    fail("approval_drift", path, "Expected the original digest for this upgrade proposal.");
  }
}

function terminalState(transaction, journal, required, { herdrRequired = required, allowScheduled = false } = {}) {
  states(transaction, required);
  const { enabled } = wickStates(transaction, required, { allowScheduled });
  herdrStates(transaction, herdrRequired);
  expectState(journal.path, fileState(journal.path, invalidReceipt), journal.state);
  return enabled;
}

function publishHerdr(transaction, journal) {
  for (const path of transaction.herdr.parents) {
    ownedParent(path, drift);
    if (inspectPath(path, "directory", { code: drift, optional: true })) {
      fail(drift, path, "A planned Herdr directory appeared during activation.");
    }
    mkdirSync(path, { mode: 0o700 });
    syncDirectory(dirname(path));
  }
  // The layout is last in the validated manifest, after every managed mod and asset.
  for (const change of transaction.herdr.changes) swapTarget(transaction, journal, change, "before", "after", readBinary);
}

async function inspectEffectiveUnit(runtime, target, verify, { running = false } = {}) {
  if (!managedRuntime(runtime)) return;
  verify();
  const { unit, unitSource } = target;
  await runtime.inspectUserUnit({ unit, unitSource });
  verify();
  if (running) {
    await runtime.verifyUserUnit({ ...target });
    verify();
  }
}

async function restart(runtime, unitName, target, verify, { legacyReadiness = false, wickDaily = false } = {}) {
  verify();
  if (managedRuntime(runtime)) {
    if (wickDaily) await runtime.activateUserUnit({ ...target }, { wickDaily: true });
    else await runtime.activateUserUnit({ ...target });
    verify();
    return;
  }
  // Retain the narrow split protocol for callers exercising the transaction
  // with an injected test runtime. Public commands use the managed adapter.
  await runtime.reloadUserManager();
  verify();
  await runtime.restartUserUnit(unitName);
  verify();
  if (legacyReadiness) {
    await runtime.verifyUserUnit({ ...target });
    verify();
  }
}

function restoreClients(transaction, journal, herdrExisting, wickExisting) {
  for (const [images, component] of [[herdrExisting, transaction.herdr], [wickExisting, transaction.wickDaily]]) {
    for (let index = images.length - 1; index >= 0; index--) {
      if (images[index] === "after") swapTarget(transaction, journal, component.changes[index], "after", "before", readBinary);
    }
  }
}

async function undo(transaction, journal, runtime, unitName, required) {
  verifyPreviousApplication(transaction.previousApp);
  const existing = states(transaction, required);
  const herdrExisting = herdrStates(transaction, required);
  const { images: wickExisting } = wickStates(transaction, required);
  mark(journal, "rolling_back");
  restoreClients(transaction, journal, herdrExisting, wickExisting);
  for (let index = existing.length - 1; index >= 0; index--) {
    if (existing[index] === "after") swapTarget(transaction, journal, transaction.changes[index], "after", "before");
  }
  const restored = () => {
    terminalState(transaction, journal, "before");
    verifyPreviousApplication(transaction.previousApp);
  };
  await restart(runtime, unitName, transaction.readiness.before, restored, { wickDaily: Boolean(transaction.wickDaily) });
  await inspectWick(runtime, transaction, restored);
  inspectTransactionMagazine(transaction, "before");
  mark(journal, "rolled_back");
}

function inspectTransactionMagazine(transaction, phase) {
  const { before, after } = transaction.readiness;
  if (after.magazineSocket !== undefined) {
    inspectMagazineSocket(after.magazineSocket, { requireAbsent: phase === "before" && before?.magazineSocket === undefined });
  }
}

function requireAbsentSockets(transaction) {
  const { socket } = transaction.readiness.after;
  if (inspectPath(socket, "socket", { code: drift, optional: true })) {
    fail(drift, socket, "Fresh install requires the configured service socket to be absent.");
  }
  inspectTransactionMagazine(transaction, "before");
}

function registrationFor(transaction) {
  const { unit, unitSource } = transaction.readiness.after;
  return { unit, unitSource };
}

async function inspectFreshAbsence(runtime, transaction, verify) {
  verify();
  await runtime.inspectAbsentUserUnit(registrationFor(transaction));
  verify();
}

async function undoFresh(transaction, journal, runtime, required) {
  const existing = states(transaction, required);
  const herdrExisting = herdrStates(transaction, required);
  const { images: wickExisting } = wickStates(transaction, required);
  const [source, registration, wants] = existing.slice(-3);
  const registered = registration === "after";
  if ((registered && source !== "after") || (wants === "after" && !registered) ||
      (wickExisting.includes("after") && wants !== "after")) {
    fail(drift, transaction.unit, "The fresh service files do not represent a safe recovery boundary.");
  }
  const needsReload = registered || journal.record.phase === "fresh_removing";
  const exactImages = () => {
    expectState(transaction.unit, states(transaction, "known"), existing);
    expectState(transaction.herdr?.home ?? transaction.unit, herdrStates(transaction, "known"), herdrExisting);
    expectState(transaction.unit, wickStates(transaction, "known").images, wickExisting);
    expectState(journal.path, fileState(journal.path, invalidReceipt), journal.state);
  };
  const target = registrationFor(transaction);
  exactImages();
  if (registered) {
    // Require both the approved registration and, if running, the approved
    // process identity before the adapter stops the unit.
    await runtime.stopFreshUserUnit({ ...transaction.readiness.after });
    exactImages();
    await inspectWick(runtime, transaction, exactImages, required === "known");
  } else if (!needsReload) {
    requireAbsentSockets(transaction);
    await runtime.inspectAbsentUserUnit(source === "after" ? { ...target, allowExistingSource: true } : target);
    exactImages();
  }
  requireAbsentSockets(transaction);

  mark(journal, needsReload ? "fresh_removing" : "rolling_back");
  restoreClients(transaction, journal, herdrExisting, wickExisting);
  // The ordered fresh plan puts wants, registration and source last, so undo
  // removes the enablement and link before it removes the source.
  for (let index = existing.length - 1; index >= 0; index--) {
    if (existing[index] === "after") swapTarget(transaction, journal, transaction.changes[index], "after", "before");
  }
  const removed = () => {
    terminalState(transaction, journal, "before");
    requireAbsentSockets(transaction);
  };
  removed();
  if (needsReload) await runtime.reloadAfterFreshRemoval(target);
  else await runtime.inspectAbsentUserUnit(target);
  removed();
  await inspectWick(runtime, transaction, removed);
  mark(journal, "rolled_back");
}

function undoInstall(transaction, journal, runtime, unitName, required) {
  return isFresh(transaction) ? undoFresh(transaction, journal, runtime, required)
    : undo(transaction, journal, runtime, unitName, required);
}

async function appliedJournal(config, receipt, approve) {
  const journal = readJournal(receipt);
  const { phase, transaction } = journal.record;
  if (phase !== "applied") fail(invalidReceipt, receipt, "Expected a completed upgrade receipt.");
  requireApproval(transaction, approve, receipt);
  await authorize(transaction, config, receipt);
  return journal;
}

// Only completed deployments can have an independent schedule. Neither the
// enable link nor the manager's next trigger belongs in the activation receipt.
function appliedState(journal) {
  const { transaction } = journal.record;
  const enabled = terminalState(transaction, journal, "after", { allowScheduled: true });
  verifyArtifact(transaction.artifact);
  inspectTransactionMagazine(transaction, "after");
  return enabled;
}

function checkedSchedule(timerPath, enabled, state) {
  if (!enabled && state?.scheduled === false) return wickScheduleOff;
  if (!enabled || state?.scheduled !== true || typeof state.nextRun !== "string" ||
      !(Date.parse(state.nextRun) > Date.now())) {
    fail("runtime_unit_drift", timerPath, "Cannot verify Wick Daily enablement and the next scheduled run.");
  }
  return { scheduled: true, nextRun: state.nextRun };
}

async function checkApplied(journal, runtime, { verifyDaemon }) {
  const { transaction } = journal.record;
  const enabled = appliedState(journal);
  if (verifyDaemon) {
    await runtime.verifyUserUnit({ ...transaction.readiness.after });
    expectState(transaction.unit, appliedState(journal), enabled);
  }
  if (!transaction.wickDaily) return {};
  const { target, runtimeDir } = wickRuntimeTarget(runtime, transaction);
  const state = await runtime.inspectWickDaily(target, { runtimeDir, allowScheduled: true });
  expectState(target.timerPath, appliedState(journal), enabled);
  return { wickDaily: checkedSchedule(target.timerPath, enabled, state) };
}

async function repeatUpgrade(artifact, config, receipt, approve, runtime) {
  const journal = await appliedJournal(config, receipt, approve);
  const { transaction } = journal.record;
  if (artifact !== transaction.artifact?.directory) {
    fail("approval_drift", receipt, "The receipt does not match the requested artifact and approval.");
  }
  return underLock(transaction.readiness.after.unitSource, async () => {
    const status = await checkApplied(journal, runtime, { verifyDaemon: false });
    return { status: "unchanged", receipt, ...status };
  }, { create: false });
}

const transactionName = /^(ws-[a-z0-9]+|[a-f0-9]{7})-transaction\.([a-zA-Z0-9]{8})$/;
const releaseName = /^(?:[a-f0-9]{7})-\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.]+)*-([a-f0-9]{12})$/;
const transactionFiles = new Set([
  "host.json", "receipt.json", "activation.digest", "plan.json", "preapply-plan.json",
  "apply.json", "verify.json", "build.json", "smoke.json", "stage.json",
  "checksum.log", "source-verification.log", "commands.log", "acceptance.log", "daily-cli.stderr",
  "opencode-live-plugin-list.log", "opencode-managed-plugin-list.log", "opencode-managed-status.log",
  "opencode-plugin-list.log", "opencode-standalone-plugin-list.log",
]);

function releaseId(root, path) {
  if (dirname(path) !== root) return null;
  const name = basename(path);
  const issue = /^(ws-[a-z0-9]+)-([a-zA-Z0-9]{8})$/.exec(name);
  if (issue) return { prefix: issue[1], suffix: issue[2] };
  const commit = releaseName.exec(name);
  return commit?.[1].startsWith(name.slice(0, 7)) ? { prefix: name.slice(0, 7) } : null;
}

function paired(id, directory) {
  const name = transactionName.exec(basename(directory));
  return name?.[1] === id.prefix && (id.suffix === undefined || name[2] === id.suffix);
}

function retentionCheck(ok, message) {
  if (!ok) fail("retention_blocked", null, message);
}

function privateDirectory(path) {
  const stat = inspectPath(path, "directory", { code: invalidReceipt });
  retentionCheck(stat.uid === process.geteuid() && (stat.mode & 0o7077) === 0,
    "Expected private release and transaction directories.");
  return stat;
}

function ownedRetirementEntry(path, dev) {
  const stat = lstatSync(path);
  retentionCheck(stat.dev === dev && stat.uid === process.geteuid() &&
    (stat.isSymbolicLink() || (stat.mode & 0o7022) === 0) && (!stat.isFile() || stat.nlink === 1),
    "Retirement tree contains an unsafe filesystem entry.");
  return stat;
}

function verifyTransactionArchive(directory, archive, artifact) {
  const name = basename(archive);
  const checksum = `${archive}.sha256`;
  const line = /^([a-f0-9]{64}) [ *]([^\n]+)\n$/.exec(fileState(checksum, invalidReceipt).text);
  retentionCheck(line?.[2] === name && name === `the-waystation-${artifact.version}.tar.gz`,
    "Transaction archive checksum or version does not match its release.");
  const [, sha256] = line;
  // Historical build and smoke records bind the compressed bytes to the logical
  // payload digest. Their paths can predate copying the archive into this transaction.
  for (const [filename, status] of [["build.json", "built"], ["smoke.json", "smoked"]]) {
    const record = JSON.parse(fileState(join(directory, filename), invalidReceipt).text);
    retentionCheck(record?.status === status && record.sha256 === sha256 &&
      typeof record.archive === "string" && basename(record.archive) === name &&
      typeof record.checksum === "string" && basename(record.checksum) === basename(checksum) &&
      record.artifact?.digest === artifact.digest && record.artifact?.version === artifact.version,
      "Transaction archive is not tied to the applied artifact by its build and smoke records.");
  }
  const fd = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    const limit = 512 * 1024 * 1024;
    retentionCheck(before.isFile() && before.size <= limit, "Transaction archive cannot be safely checked.");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let size = 0;
    for (let count; (count = readSync(fd, buffer, 0, buffer.length, null)) !== 0;) {
      size += count;
      retentionCheck(size <= limit, "Transaction archive exceeds the release size limit.");
      hash.update(buffer.subarray(0, count));
    }
    const after = fstatSync(fd);
    retentionCheck(size === before.size && before.ctimeMs === after.ctimeMs && hash.digest("hex") === sha256,
      "Transaction archive bytes do not match the recorded release checksum.");
  } finally { closeSync(fd); }
}

function dedicatedTransaction(directory, dev, artifact) {
  const archiveName = /^the-waystation-\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.]+)*\.tar\.gz$/;
  function checkFiles(folder, names, allowMetadata) {
    const archiveFiles = [];
    for (const name of names) {
      const entry = ownedRetirementEntry(join(folder, name), dev);
      retentionCheck(entry.isFile(), "Transaction contains an unrecognized backup or entry type.");
      if (allowMetadata && transactionFiles.has(name)) continue;
      retentionCheck(archiveName.test(name.replace(/\.sha256$/, "")),
        "Transaction contains an unrecognized backup file.");
      archiveFiles.push(name);
    }
    if (!allowMetadata || archiveFiles.length) {
      archiveFiles.sort();
      retentionCheck(archiveFiles.length === 2 && archiveFiles[1] === `${archiveFiles[0]}.sha256`,
        "Transaction archive and checksum are not a complete pair.");
      verifyTransactionArchive(directory, join(folder, archiveFiles[0]), artifact);
    }
    return archiveFiles.length !== 0;
  }
  const names = readdirSync(directory);
  const inlineArchive = checkFiles(directory, names.filter((name) => name !== "artifact"), true);
  if (names.includes("artifact")) {
    const folder = join(directory, "artifact");
    retentionCheck(!inlineArchive && ownedRetirementEntry(folder, dev).isDirectory(),
      "Transaction contains an unrecognized artifact directory.");
    checkFiles(folder, readdirSync(folder), false);
  }
}

function readRotationReceipts(root) {
  const receipts = [];
  for (const name of readdirSync(root).sort()) {
    const match = transactionName.exec(name);
    if (!match) continue;
    const directory = join(root, name);
    let journal;
    try { journal = readJournal(join(directory, "receipt.json")); } catch {
      // Only an unreadable receipt in the expected family can shadow this chain.
    }
    receipts.push({ directory, prefix: match[1], journal });
  }
  return receipts;
}

async function priorRotationReceipt(root, receipts, newer) {
  const app = newer.previousApp.directory;
  const release = dirname(app);
  const id = releaseId(root, release);
  retentionCheck(basename(app) === "app" && id, "Predecessor is outside the recognized release layout.");
  const candidates = receipts.filter(({ journal }) => journal?.record.transaction.artifact?.directory === release);
  retentionCheck(candidates.length === 1 && !receipts.some(({ prefix, journal }) => prefix === id.prefix && !journal),
    "Predecessor receipt is missing, invalid or ambiguous.");
  const [{ directory, journal }] = candidates;
  const { phase, transaction } = journal.record;
  retentionCheck(paired(id, directory) && phase === "applied" && !isFresh(transaction) &&
    transaction.config === join(directory, "host.json") &&
    transaction.unit === newer.unit && fingerprint(transaction.registration) === fingerprint(newer.registration) &&
    fingerprint(transaction.readiness.after) === fingerprint(newer.readiness.before),
    "Predecessor receipt is not an applied upgrade of the same service.");
  const { text, uid, mode } = fileState(join(directory, "activation.digest"), invalidReceipt);
  retentionCheck(uid === process.geteuid() && (mode & 0o022) === 0 && text.trim() === transaction.digest,
    "Predecessor approval file is missing or changed.");
  requireApproval(transaction, transaction.digest, journal.path);
  await authorize(transaction, transaction.config, journal.path);
  return { directory, journal };
}

function referencesRetirement(text, paths) {
  // Also catch serialized absolute paths and file URLs, without parsing or logging their contents.
  return paths.some((path) => [path, JSON.stringify(path).slice(1, -1), path.split("/").map(encodeURIComponent).join("/")]
    .some((name) => text.includes(name)));
}

function transactionReferencesRetirement(transaction, paths) {
  return referencesRetirement(JSON.stringify(transaction), paths) ||
    [...(transaction.herdr?.changes ?? []), ...(transaction.wickDaily?.changes ?? [])]
      .some(({ before, after }) => [before, after].some((image) =>
      typeof image?.bytes === "string" && referencesRetirement(Buffer.from(image.bytes, "base64").toString("utf8"), paths)));
}

function liveRetirementReferences(host, home, root, paths, predecessors) {
  const segments = paths.map((path) => {
    const name = basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[/\\s"'\\x60])${name}(?=$|[/\\s"'\\x60:;,])`);
  });
  const mentionsRetirement = (text) => referencesRetirement(text, paths) ||
    segments.some((segment) => segment.test(text));

  function locatorPinsRetirement(locator, config) {
    let local = locator.trim().replace(/^(?:\$HOME|\$\{HOME\}|~)(?=\/)/, () => home);
    if (local.startsWith("file:")) {
      try { local = fileURLToPath(new URL(local, pathToFileURL(config))); } catch { return false; }
    }
    if (!isAbsolute(local) && !local.startsWith("./") && !local.startsWith("../")) return false;
    const path = resolve(dirname(config), local);
    if (mentionsRetirement(path)) return true;
    try { return referencesRetirement(realpathSync(path), paths); } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    }
  }

  function openCodePinsRetirement(text, config, resolvedConfig = config) {
    if (mentionsRetirement(text)) return true;
    let pinned = false;
    jsonc.visit(text, {
      onLiteralValue(locator) {
        if (!pinned && typeof locator === "string") {
          pinned = mentionsRetirement(locator) || locatorPinsRetirement(locator, config) ||
            (resolvedConfig !== config && locatorPinsRetirement(locator, resolvedConfig));
        }
      },
    });
    return pinned;
  }

  for (const relativePath of [".local/lib/wick-daily/app", ".local/share/waystation/wick-package"]) {
    const daily = join(home, relativePath);
    const dailyEntry = lstatSync(daily, { throwIfNoEntry: false });
    if (!dailyEntry) continue;
    retentionCheck(dailyEntry.isSymbolicLink() && !mentionsRetirement(resolve(dirname(daily), readlinkSync(daily))) &&
      !referencesRetirement(realpathSync(daily), paths),
      "The Wick daily app link pins this release or cannot be identified.");
  }

  function checkFile(path, kind) {
    const configuredPath = path;
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return;
    if (entry.isSymbolicLink()) {
      const raw = readlinkSync(path);
      retentionCheck(!mentionsRetirement(resolve(dirname(path), raw)),
        "A local launcher or client link pins the retirement pair.");
      let target;
      try { target = realpathSync(path); } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      retentionCheck(!referencesRetirement(target, paths), "A local launcher or client link pins the retirement pair.");
      if (!kind) return;
      path = target;
    }
    if (kind === "launcher") {
      const entry = inspectPath(path, "file", { code: drift });
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        retentionCheck(stat.isFile() && stat.dev === entry.dev && stat.ino === entry.ino,
          "A local launcher changed during inspection.");
        const header = Buffer.alloc(4);
        if (readSync(fd, header, 0, header.length, 0) === 4 && header.equals(Buffer.from("\x7fELF"))) return;
        retentionCheck(stat.size <= 1024 * 1024, "A local launcher is too large to inspect as a wrapper.");
      } finally { closeSync(fd); }
    }
    const { text } = fileState(path, drift);
    retentionCheck(!(kind === "opencode" ? openCodePinsRetirement(text, configuredPath, path) : mentionsRetirement(text)),
      "A local launcher or client file references the retirement pair.");
  }
  function directoryEntries(path) {
    return inspectPath(path, "directory", { code: drift, optional: true }) ? readdirSync(path) : [];
  }
  for (const name of ["wick-daily.service", "wick-daily.timer"]) {
    const unit = join(dirname(host.service.unit), name);
    checkFile(unit, "client");
    for (const dropIn of directoryEntries(`${unit}.d`)) checkFile(join(`${unit}.d`, dropIn), "client");
  }
  const bin = dirname(host.activation.cli);
  for (const name of directoryEntries(bin)) {
    const path = join(bin, name);
    if (/^(?:waystation|wick)(?:-|$)/.test(name)) checkFile(path, "launcher");
    else if (lstatSync(path).isSymbolicLink()) checkFile(path);
  }
  checkFile(host.activation.cli, "launcher");
  if (host.activation.backupCli) checkFile(host.activation.backupCli, "launcher");
  for (const name of directoryEntries(root)) {
    if (lstatSync(join(root, name)).isSymbolicLink()) checkFile(join(root, name));
  }
  const configDirs = new Set([dirname(host.openCodeConfig), join(home, ".config/opencode")]);
  if (process.env.XDG_CONFIG_HOME) {
    retentionCheck(cleanAbsolute(process.env.XDG_CONFIG_HOME), "OpenCode configuration root is not absolute.");
    configDirs.add(join(process.env.XDG_CONFIG_HOME, "opencode"));
  }
  if (process.env.OPENCODE_CONFIG_DIR) configDirs.add(process.env.OPENCODE_CONFIG_DIR);
  checkFile(host.openCodeConfig, "opencode");
  for (const directory of configDirs) {
    retentionCheck(cleanAbsolute(directory), "OpenCode configuration root is not absolute.");
    for (const file of ["opencode.json", "opencode.jsonc"]) checkFile(join(directory, file), "opencode");
  }
  if (process.env.OPENCODE_CONFIG) {
    retentionCheck(cleanAbsolute(process.env.OPENCODE_CONFIG), "OpenCode configuration override is not absolute.");
    checkFile(process.env.OPENCODE_CONFIG, "opencode");
  }
  retentionCheck(!openCodePinsRetirement(process.env.OPENCODE_CONFIG_CONTENT ?? "", process.env.OPENCODE_CONFIG ?? host.openCodeConfig),
    "The OpenCode configuration override references the retirement pair.");
  const layouts = join(host.herdrHome, "layouts");
  for (const name of directoryEntries(layouts)) {
    if (name.endsWith(".json")) checkFile(join(layouts, name), "client");
  }
  // Unmanaged readers can link either the whole mod or individual files.
  // A previous profile may still be in use even when this upgrade omits Herdr.
  const profiles = new Set([host, ...predecessors].map(({ herdrHome }) => herdrHome));
  for (const profile of profiles) {
    for (const relativePath of ["mods/wick-reader", ...wickReaderPaths]) {
      const path = join(profile, relativePath);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) continue;
      retentionCheck(!(entry.isSymbolicLink() && mentionsRetirement(resolve(dirname(path), readlinkSync(path)))) &&
        !referencesRetirement(realpathSync(path), paths), "A Herdr Wick reader pins the retirement pair.");
    }
  }
}

async function rotatePredecessor(transaction, journal, runtime) {
  const home = homedir();
  const root = join(home, ".local/lib/waystation-service");
  const release = transaction.artifact.directory;
  const directory = dirname(journal.path);
  const id = releaseId(root, release);
  if (!id || dirname(directory) !== root || !paired(id, directory) ||
      journal.path !== join(directory, "receipt.json") || transaction.config !== join(directory, "host.json")) return;
  let retiredNames;
  let removing = false;
  try {
    const { dev } = privateDirectory(root);
    privateDirectory(directory);
    privateDirectory(release);
    const receipts = readRotationReceipts(root);
    retentionCheck(receipts.filter(({ journal }) => journal?.record.transaction.artifact?.directory === release).length === 1 &&
      !receipts.some(({ prefix, journal }) => prefix === id.prefix && !journal),
      "The current release does not have a unique, readable receipt.");
    const b = await priorRotationReceipt(root, receipts, transaction);
    const a = await priorRotationReceipt(root, receipts, b.journal.record.transaction);
    const oldRelease = a.journal.record.transaction.artifact.directory;
    const paths = [oldRelease, a.directory];
    retiredNames = paths.map((path) => basename(path)).join(" and ");
    retentionCheck(new Set([directory, b.directory, a.directory]).size === 3, "The predecessor chain is cyclic.");
    const { host, state } = hostSettings(transaction.config);
    const predecessors = [a, b].map(({ journal }) => hostSettings(journal.record.transaction.config).host);
    retentionCheck(predecessors.every((prior) => prior.openCodeConfig === host.openCodeConfig),
      "A predecessor recorded a different OpenCode profile path.");
    retentionCheck(predecessors.every((prior) => prior.activation.cli === host.activation.cli),
      "A predecessor recorded a different managed CLI path.");
    retentionCheck(!referencesRetirement(state.text, paths) && !transactionReferencesRetirement(transaction, paths) &&
      ![host.herdrHome, host.service.store, host.service.runtimeDir]
        .some((path) => paths.some((old) => overlaps(path, old))),
      "Current deployment or rollback refers to the retirement pair.");
    retentionCheck(!receipts.some(({ journal: other, directory }) => other &&
      ![a.directory, b.directory, dirname(journal.path)].includes(directory) &&
      transactionReferencesRetirement(other.record.transaction, paths)),
    "Another recorded transaction refers to the retirement pair.");
    retentionCheck(typeof runtime.deploymentPins === "function", "Deployment pin discovery is unavailable.");
    let pins;
    try { pins = await runtime.deploymentPins(paths); } catch (error) {
      const detail = error instanceof PlanError && error.code === "runtime_pin_unavailable" &&
        /^\/proc\/<pid>\/(?:cmdline|cwd|exe|environ|maps|fd)$/.test(error.path) ? ` (${error.path})` : "";
      retentionCheck(false, `Could not inspect the effective nightly or Wick Daily units or running processes${detail}.`);
    }
    retentionCheck(Array.isArray(pins) && pins.every(cleanAbsolute), "Deployment pin discovery returned invalid paths.");
    retentionCheck(!pins.some((pin) => referencesRetirement(pin, paths) ||
      referencesRetirement(realpathSync(pin), paths)), "The nightly job, Wick Daily or a running process pins the retirement pair.");
    liveRetirementReferences(host, home, root, paths, predecessors);

    // Recheck the evidence after awaited probes, before crossing the deletion boundary.
    terminalState(transaction, journal, "after");
    const receiptSet = (entries) => fingerprint(entries.map(({ directory, journal }) => [directory, journal?.record.checksum]));
    retentionCheck(receiptSet(receipts) === receiptSet(readRotationReceipts(root)),
      "The deployment receipts changed during pin discovery.");
    for (const predecessor of [b, a]) {
      const record = predecessor.journal.record.transaction;
      assertContext(record);
      expectState(predecessor.journal.path, fileState(predecessor.journal.path, invalidReceipt), predecessor.journal.state);
      privateDirectory(predecessor.directory);
      privateDirectory(record.artifact.directory);
    }
    verifyPreviousApplication(transaction.previousApp);
    verifyArtifact(b.journal.record.transaction.artifact);
    verifyPreviousApplication(b.journal.record.transaction.previousApp);
    const entries = verifyArtifact(a.journal.record.transaction.artifact);
    const mounts = readFileSync("/proc/self/mountinfo", "utf8").trimEnd().split("\n")
      .map((line) => line.split(" ")[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
    retentionCheck(!mounts.some((mount) => paths.some((path) => mount === path || mount.startsWith(`${path}/`))),
      "Retirement pair contains a mount point.");
    for (const path of [...paths, ...[...entries.keys()].map((name) => join(oldRelease, name))]) {
      ownedRetirementEntry(path, dev);
    }
    dedicatedTransaction(a.directory, dev, a.journal.record.transaction.artifact);
    retentionCheck(!lstatSync(join(root, `.${basename(oldRelease)}.stage-lock`), { throwIfNoEntry: false }),
      "The retired release still has a staging lock.");
    removing = true;
    rmSync(oldRelease, { recursive: true });
    rmSync(a.directory, { recursive: true });
    syncDirectory(root);
    console.error(`Waystation rollback rotation: retired ${retiredNames}.`);
  } catch (error) {
    const reason = removing ? "Removal may be incomplete; inspect the named pair before the next upgrade."
      : error instanceof PlanError && error.code === "retention_blocked" ? error.message
        : "Could not verify receipt, release or pin data; inspect the private deployment before the next upgrade.";
    console.error(`Waystation rollback rotation: ${removing ? "incomplete" : "kept prior rollback"}${retiredNames ? ` (${retiredNames})` : ""}. ${reason}`);
  }
}

export async function applyUpgrade({ artifact, config, receipt, approve }, runtime) {
  if (![artifact, config, receipt].every(cleanAbsolute)) {
    fail(invalidReceipt, null, "Expected absolute artifact, config and receipt paths.");
  }
  if (typeof approve !== "string" || !digestPattern.test(approve)) {
    fail("approval_drift", config, "Approve the digest from the current activation preview.");
  }
  if (inspectPath(receipt, "file", { code: invalidReceipt, optional: true })) {
    return repeatUpgrade(artifact, config, receipt, approve, runtime);
  }
  const { transaction } = await inspectPlan(artifact, config);
  if (!transaction) fail("activation_unsupported", config, "Only explicitly linked activations can be applied.");
  const fresh = isFresh(transaction);
  if (fresh) assertFreshRuntime(runtime);
  else assertRuntime(runtime, transaction);
  requireApproval(transaction, approve, config);
  const unitName = await authorize(transaction, config, receipt);
  if (transaction.herdr && typeof runtime.verifyUserUnit !== "function") {
    fail("runtime_required", config, "Herdr cutover requires an explicit service readiness adapter.");
  }
  states(transaction, "before");
  wickStates(transaction, "before");
  herdrStates(transaction, "before");
  if (inspectPath(receipt, "file", { code: invalidReceipt, optional: true })) {
    fail(invalidReceipt, receipt, "Apply needs a new receipt path.");
  }
  const beforeUpgrade = () => {
    verifyArtifact(transaction.artifact);
    if (fresh) requireAbsentSockets(transaction);
    else {
      verifyPreviousApplication(transaction.previousApp);
      inspectTransactionMagazine(transaction, "before");
    }
    states(transaction, "before");
    wickStates(transaction, "before");
    herdrStates(transaction, "before");
  };
  // Before even creating the stable lock inode, establish the manager's
  // effective absence or the exact old process/socket using read-only probes.
  if (fresh) await inspectFreshAbsence(runtime, transaction, beforeUpgrade);
  else await inspectEffectiveUnit(runtime, transaction.readiness.before, beforeUpgrade, { running: true });
  await inspectWick(runtime, transaction, beforeUpgrade);
  return underLock(transaction.readiness.after.unitSource, async () => {
    beforeUpgrade();
    if (fresh) await inspectFreshAbsence(runtime, transaction, beforeUpgrade);
    await inspectWick(runtime, transaction, beforeUpgrade);
    const journal = newJournal(receipt, transaction);
    try {
      for (const change of transaction.changes) swapTarget(transaction, journal, change, "before", "after");
      // Publish after daemon registration, so fresh rollback always knows to
      // reload the manager if either Wick unit has reached disk.
      for (const change of transaction.wickDaily?.changes ?? []) {
        swapTarget(transaction, journal, change, "before", "after", readBinary);
      }
      const beforeHerdr = () => {
        terminalState(transaction, journal, "after", { herdrRequired: "before" });
        verifyArtifact(transaction.artifact);
        inspectTransactionMagazine(transaction, "after");
      };
      if (fresh) {
        beforeHerdr();
        requireAbsentSockets(transaction);
        const target = { ...transaction.readiness.after };
        if (transaction.wickDaily) await runtime.startFreshUserUnit(target, { wickDaily: true });
        else await runtime.startFreshUserUnit(target);
        beforeHerdr();
      } else {
        await restart(runtime, unitName, transaction.readiness.after, beforeHerdr, {
          legacyReadiness: transaction.herdr !== undefined,
          wickDaily: Boolean(transaction.wickDaily),
        });
      }
      await inspectWick(runtime, transaction, beforeHerdr);
      if (transaction.herdr) {
        publishHerdr(transaction, journal);
        terminalState(transaction, journal, "after");
      }
      mark(journal, "applied");
    } catch (error) {
      const cause = failureDetail("Activation", error);
      try {
        await inspectWick(runtime, transaction, () => terminalState(transaction, journal, "known"), true);
        await undoInstall(transaction, journal, runtime, unitName, "known");
      } catch (recoveryError) {
        markRecovery(journal);
        fail("activation_failed", receipt, "Activation failed and recovery is still required." +
          cause + failureDetail("Recovery", recoveryError));
      }
      fail("activation_failed", transaction.unit, "Activation failed and the previous state was restored." + cause);
    }
    if (!fresh && managedRuntime(runtime)) await rotatePredecessor(transaction, journal, runtime);
    return { status: "applied", receipt, ...(transaction.wickDaily ? { wickDaily: wickScheduleOff } : {}) };
  });
}

export async function rollbackUpgrade({ config, receipt, approve }, runtime) {
  if (![config, receipt].every(cleanAbsolute)) fail(invalidReceipt, null, "Expected absolute config and receipt paths.");
  const journal = readJournal(receipt);
  const { transaction, phase } = journal.record;
  const fresh = isFresh(transaction);
  if (fresh) assertFreshRuntime(runtime);
  else assertRuntime(runtime, transaction);
  requireApproval(transaction, approve, receipt);
  const unitName = await authorize(transaction, config, receipt);
  const required = phase === "applied" ? "after" : "known";
  const validate = () => {
    terminalState(transaction, journal, required);
    if (!fresh) {
      verifyPreviousApplication(transaction.previousApp);
      inspectTransactionMagazine(transaction, "after");
    }
  };
  validate();
  if (!fresh) await inspectEffectiveUnit(runtime, transaction.readiness.before, validate);
  return underLock(transaction.readiness.after.unitSource, async () => {
    validate();
    await inspectWick(runtime, transaction, validate, required === "known");
    try {
      await undoInstall(transaction, journal, runtime, unitName, required);
      return { status: "rolled_back", receipt };
    } catch (error) {
      // A fresh manager refusal before recording removal leaves the previous
      // durable receipt intact; it is already sufficient to retry or inspect.
      if (!fresh || journal.record.phase !== phase) markRecovery(journal);
      fail("rollback_failed", receipt, "Rollback did not complete; the receipt remains available for recovery." +
        failureDetail("Rollback", error));
    }
  });
}

async function verifyOrSchedule({ config, receipt, approve }, runtime, scheduling) {
  if (![config, receipt].every(cleanAbsolute)) fail(invalidReceipt, null, "Expected absolute config and receipt paths.");
  if (typeof runtime?.verifyUserUnit !== "function") {
    fail("runtime_required", null, "An explicit service readiness adapter is required.");
  }
  const journal = await appliedJournal(config, receipt, approve);
  const { transaction } = journal.record;
  if (scheduling && !transaction.wickDaily) {
    fail("activation_unsupported", receipt, "Scheduling requires an applied Wick Daily installation.");
  }
  return underLock(transaction.readiness.after.unitSource, async () => {
    const status = await checkApplied(journal, runtime, { verifyDaemon: true });
    if (!scheduling) return { status: "verified", receipt, artifact: transaction.artifact, ...status };
    if (status.wickDaily.scheduled) return { status: "scheduled", receipt, changed: false, ...status };
    if (typeof runtime.scheduleWickDaily !== "function") {
      fail("runtime_required", transaction.unit, "Wick Daily scheduling requires a timer activation adapter.");
    }
    // A persistent timer can trigger immediately. Never retry or compensate by
    // rolling back the verified deployment if the manager cannot confirm it.
    const { target, runtimeDir } = wickRuntimeTarget(runtime, transaction);
    const result = await runtime.scheduleWickDaily(target, { runtimeDir });
    const enabled = appliedState(journal);
    if (!enabled) fail("runtime_unit_drift", target.timerPath, "The Wick Daily timer was not enabled.");
    return { status: "scheduled", receipt, changed: true, wickDaily: checkedSchedule(target.timerPath, enabled, result) };
  }, { create: false });
}

export function verifyUpgrade(options, runtime) {
  return verifyOrSchedule(options, runtime, false);
}

export async function scheduleWickDaily(options, runtime) {
  if (options.consent !== "daily-publication") {
    fail("usage", null, `Expected --consent daily-publication. ${wickScheduleOff.warning}`);
  }
  return verifyOrSchedule(options, runtime, true);
}
