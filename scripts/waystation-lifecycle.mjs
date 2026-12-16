import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lchownSync, linkSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, relative } from "node:path";
import { ArtifactError, inventoryArtifact } from "./waystation-artifact.mjs";
import {
  activationApproval, cleanAbsolute, fileState, fingerprint, hostSettings, inspectMagazineSocket, inspectPath, inspectPlan, linkState,
  permittedPreviousBackup, PlanError, receiptMatchesHerdr, receiptMatchesUpgrade, retainedApplication, retainedBackup,
  serviceUpgradeLock,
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

function assertRuntime(runtime, magazineSocket) {
  if (managedRuntime(runtime)) {
    if (["inspectUserUnit", "activateUserUnit", "verifyUserUnit"].some((key) => typeof runtime[key] !== "function")) {
      fail("runtime_required", null, "Expected the complete user-service runtime adapter.");
    }
  } else if (magazineSocket !== undefined) {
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

function authorizeHerdr(host, herdr) {
  if (!receiptMatchesHerdr(host, herdr)) return false;
  for (const { path, before, after } of herdr?.changes ?? []) {
    ownedBinary(path, after);
    if (before !== null) {
      ownedBinary(path, before);
      if (before.mode !== after.mode || before.uid !== after.uid || before.gid !== after.gid) return false;
    }
  }
  return true;
}

async function authorizeFresh(host, transaction, config, receipt) {
  const { freshCoreChangesMatch } = await import("./waystation-fresh.mjs");
  const { artifact, changes, previousApp, readiness, registration, herdr } = transaction;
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
      fingerprint(readiness ?? null) === fingerprint(expected) && authorizeHerdr(host, herdr);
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
      authorizeHerdr(host, transaction.herdr);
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

function readHerdr({ path }) {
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
  return imageStates(transaction.herdr?.changes ?? [], required, readHerdr);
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
  if (change[to] !== null) {
    // Herdr images must have exactly one link even if the publisher dies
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
  let actual;
  try {
    actual = inventoryArtifact(directory, { exactRoot: true }).digest;
  } catch (error) {
    if (!(error instanceof ArtifactError)) throw error;
    fail(drift, directory, "Cannot verify the approved staged artifact.");
  }
  if (actual !== digest) fail(drift, directory, "The staged artifact changed since it was approved.");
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

function terminalState(transaction, journal, required, herdrRequired = required) {
  states(transaction, required);
  herdrStates(transaction, herdrRequired);
  expectState(journal.path, fileState(journal.path, invalidReceipt), journal.state);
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
  for (const change of transaction.herdr.changes) swapTarget(transaction, journal, change, "before", "after", readHerdr);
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

async function restart(runtime, unitName, target, verify, { legacyReadiness = false } = {}) {
  verify();
  if (managedRuntime(runtime)) {
    await runtime.activateUserUnit({ ...target });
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

async function undo(transaction, journal, runtime, unitName, required) {
  verifyPreviousApplication(transaction.previousApp);
  const existing = states(transaction, required);
  const herdrExisting = herdrStates(transaction, required);
  mark(journal, "rolling_back");
  for (let index = herdrExisting.length - 1; index >= 0; index--) {
    if (herdrExisting[index] === "after") {
      swapTarget(transaction, journal, transaction.herdr.changes[index], "after", "before", readHerdr);
    }
  }
  for (let index = existing.length - 1; index >= 0; index--) {
    if (existing[index] === "after") swapTarget(transaction, journal, transaction.changes[index], "after", "before");
  }
  await restart(runtime, unitName, transaction.readiness.before, () => {
    terminalState(transaction, journal, "before");
    verifyPreviousApplication(transaction.previousApp);
  });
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
  const [source, registration, wants] = existing.slice(-3);
  const registered = registration === "after";
  if ((registered && source !== "after") || (wants === "after" && !registered)) {
    fail(drift, transaction.unit, "The fresh service files do not represent a safe recovery boundary.");
  }
  const needsReload = registered || journal.record.phase === "fresh_removing";
  const exactImages = () => {
    expectState(transaction.unit, states(transaction, "known"), existing);
    expectState(transaction.herdr?.home ?? transaction.unit, herdrStates(transaction, "known"), herdrExisting);
    expectState(journal.path, fileState(journal.path, invalidReceipt), journal.state);
  };
  const target = registrationFor(transaction);
  exactImages();
  if (registered) {
    // Require both the approved registration and, if running, the approved
    // process identity before the adapter stops the unit.
    await runtime.stopFreshUserUnit({ ...transaction.readiness.after });
    exactImages();
  } else if (!needsReload) {
    requireAbsentSockets(transaction);
    await runtime.inspectAbsentUserUnit(source === "after" ? { ...target, allowExistingSource: true } : target);
    exactImages();
  }
  requireAbsentSockets(transaction);

  mark(journal, needsReload ? "fresh_removing" : "rolling_back");
  for (let index = herdrExisting.length - 1; index >= 0; index--) {
    if (herdrExisting[index] === "after") {
      swapTarget(transaction, journal, transaction.herdr.changes[index], "after", "before", readHerdr);
    }
  }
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

async function repeatUpgrade(artifact, config, receipt, approve) {
  const journal = await appliedJournal(config, receipt, approve);
  const { transaction } = journal.record;
  if (artifact !== transaction.artifact?.directory) {
    fail("approval_drift", receipt, "The receipt does not match the requested artifact and approval.");
  }
  return underLock(transaction.readiness.after.unitSource, () => {
    verifyArtifact(transaction.artifact);
    terminalState(transaction, journal, "after");
    inspectTransactionMagazine(transaction, "after");
    return { status: "unchanged", receipt };
  }, { create: false });
}

export async function applyUpgrade({ artifact, config, receipt, approve }, runtime) {
  if (![artifact, config, receipt].every(cleanAbsolute)) {
    fail(invalidReceipt, null, "Expected absolute artifact, config and receipt paths.");
  }
  if (typeof approve !== "string" || !digestPattern.test(approve)) {
    fail("approval_drift", config, "Approve the digest from the current activation preview.");
  }
  if (inspectPath(receipt, "file", { code: invalidReceipt, optional: true })) {
    return repeatUpgrade(artifact, config, receipt, approve);
  }
  const { transaction } = await inspectPlan(artifact, config);
  if (!transaction) fail("activation_unsupported", config, "Only explicitly linked activations can be applied.");
  const fresh = isFresh(transaction);
  if (fresh) assertFreshRuntime(runtime);
  else assertRuntime(runtime, transaction.readiness.after.magazineSocket);
  requireApproval(transaction, approve, config);
  const unitName = await authorize(transaction, config, receipt);
  if (transaction.herdr && typeof runtime.verifyUserUnit !== "function") {
    fail("runtime_required", config, "Herdr cutover requires an explicit service readiness adapter.");
  }
  states(transaction, "before");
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
    herdrStates(transaction, "before");
  };
  // Before even creating the stable lock inode, establish the manager's
  // effective absence or the exact old process/socket using read-only probes.
  if (fresh) await inspectFreshAbsence(runtime, transaction, beforeUpgrade);
  else await inspectEffectiveUnit(runtime, transaction.readiness.before, beforeUpgrade, { running: true });
  return underLock(transaction.readiness.after.unitSource, async () => {
    beforeUpgrade();
    if (fresh) await inspectFreshAbsence(runtime, transaction, beforeUpgrade);
    const journal = newJournal(receipt, transaction);
    try {
      for (const change of transaction.changes) swapTarget(transaction, journal, change, "before", "after");
      const beforeHerdr = () => {
        terminalState(transaction, journal, "after", "before");
        verifyArtifact(transaction.artifact);
        inspectTransactionMagazine(transaction, "after");
      };
      if (fresh) {
        beforeHerdr();
        requireAbsentSockets(transaction);
        await runtime.startFreshUserUnit({ ...transaction.readiness.after });
        beforeHerdr();
      } else {
        await restart(runtime, unitName, transaction.readiness.after, beforeHerdr, {
          legacyReadiness: transaction.herdr !== undefined,
        });
      }
      if (transaction.herdr) {
        publishHerdr(transaction, journal);
        terminalState(transaction, journal, "after");
      }
      mark(journal, "applied");
      return { status: "applied", receipt };
    } catch (error) {
      const cause = failureDetail("Activation", error);
      try {
        await undoInstall(transaction, journal, runtime, unitName, "known");
      } catch (recoveryError) {
        markRecovery(journal);
        fail("activation_failed", receipt, "Activation failed and recovery is still required." +
          cause + failureDetail("Recovery", recoveryError));
      }
      fail("activation_failed", transaction.unit, "Activation failed and the previous state was restored." + cause);
    }
  });
}

export async function rollbackUpgrade({ config, receipt, approve }, runtime) {
  if (![config, receipt].every(cleanAbsolute)) fail(invalidReceipt, null, "Expected absolute config and receipt paths.");
  const journal = readJournal(receipt);
  const { transaction, phase } = journal.record;
  const fresh = isFresh(transaction);
  if (fresh) assertFreshRuntime(runtime);
  else assertRuntime(runtime, transaction.readiness?.after?.magazineSocket);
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

export async function verifyUpgrade({ config, receipt, approve }, runtime) {
  if (![config, receipt].every(cleanAbsolute)) fail(invalidReceipt, null, "Expected absolute config and receipt paths.");
  if (typeof runtime?.verifyUserUnit !== "function") {
    fail("runtime_required", null, "An explicit service readiness adapter is required.");
  }
  const journal = await appliedJournal(config, receipt, approve);
  const { transaction } = journal.record;
  return underLock(transaction.readiness.after.unitSource, async () => {
    const validate = () => {
      terminalState(transaction, journal, "after");
      verifyArtifact(transaction.artifact);
      inspectTransactionMagazine(transaction, "after");
    };
    validate();
    await runtime.verifyUserUnit({ ...transaction.readiness.after });
    validate();
    return { status: "verified", receipt, artifact: transaction.artifact };
  }, { create: false });
}
