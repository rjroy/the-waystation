// Sent as a fixed Node stdin program. Keep this worker self-contained and native on Linux and Windows.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { domainToUnicode } = require("node:url");
const { gunzipSync } = require("node:zlib");
const { isDeepStrictEqual } = require("node:util");

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9-]{36}$/;
const windows = process.platform === "win32";
const maxFile = 8 * 1024 * 1024;
const maxPayload = 24 * 1024 * 1024;
const chunkSize = 48 * 1024;
const layoutPath = "layouts/waystation.json";
const preferencePath = "waystation-local-service.json";
const preferenceLimit = 512;
const adapterPath = "app/bin/waystation-herdr.mjs";
const legacyWickIcon = "mods/waystation-creations/icons/wick-dashboard.svg";
const managedPath = /^(?:app\/(?:bin|src)|mods\/[a-z0-9-]+(?:\/(?:fonts|icons))?)\/[\w.-]+\.(?:mjs|js|json|svg|ttf|txt|md)$|^mods\/[a-z0-9-]+\/LICENSE$/;

function insist(condition, message) {
  if (!condition) throw new Error(message);
}

function nativePath(value) {
  insist(typeof value === "string" && path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value) &&
    (!windows || /^[a-z]:[\\/]/i.test(value)), "Expected a native absolute local path.");
  return path.resolve(value);
}

function stat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function sameEntry(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs;
}

function ownerControlled(entry) {
  return windows || (entry.uid === BigInt(process.geteuid()) && (entry.mode & 0o022n) === 0n);
}

function directories(dir, { create = false, owned = dir } = {}) {
  const root = path.parse(dir).root;
  let current = root;
  for (const part of path.relative(root, dir).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let entry = stat(current);
    if (!entry && create) {
      fs.mkdirSync(current, { mode: 0o700 });
      syncDir(path.dirname(current));
      entry = stat(current);
    }
    if (!entry) return false;
    const protectedDir = current === owned || current.startsWith(`${owned}${path.sep}`);
    insist(entry.isDirectory() && !entry.isSymbolicLink() && (!protectedDir || ownerControlled(entry)),
      `Expected a real, owner-controlled directory: ${current}`);
  }
  return true;
}

function fileImage(file, owned, limit = maxFile, keepBytes = false) {
  if (!directories(path.dirname(file), { owned })) return null;
  const entry = stat(file);
  if (!entry) return null;
  insist(entry.isFile() && entry.nlink === 1n && ownerControlled(entry) &&
    (windows || (entry.mode & 0o7000n) === 0n) && entry.size <= BigInt(limit),
    `Expected a bounded, owner-controlled regular file without links: ${file}`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY |
    (windows ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    insist(sameEntry(entry, opened), `File changed while opening: ${file}`);
    const bytes = fs.readFileSync(fd);
    insist(sameEntry(opened, fs.fstatSync(fd, { bigint: true })) && sameEntry(opened, stat(file)) &&
      BigInt(bytes.length) === opened.size, `File changed during inspection: ${file}`);
    return { hash: sha256(bytes), mode: Number(entry.mode & 0o777n), ...(keepBytes ? { bytes } : {}) };
  } finally {
    fs.closeSync(fd);
  }
}

function syncDir(dir) {
  if (windows) return; // Node cannot open a directory handle for fsync on Windows.
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicFile(file, bytes, owned, { mode = 0o600, expected, expectedMode } = {}) {
  const dir = path.dirname(file);
  directories(dir, { create: true, owned });
  const pending = path.join(dir, `.waystation-${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(pending, "wx", mode);
    try {
      fs.writeFileSync(fd, bytes);
      if (!windows) fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (expected !== undefined) {
      const image = fileImage(file, owned);
      insist((image?.hash ?? null) === expected && (!image || windows || expectedMode === undefined ||
        image.mode === expectedMode), `Managed preimage drift: ${file}`);
    }
    fs.renameSync(pending, file);
    syncDir(dir);
  } finally {
    fs.rmSync(pending, { force: true });
  }
}

function fromBase64(text, limit) {
  insist(typeof text === "string" && text.length <= Math.ceil(limit / 3) * 4, "Invalid transfer encoding.");
  const bytes = Buffer.from(text, "base64");
  insist(bytes.length <= limit && bytes.toString("base64") === text, "Incomplete or invalid transfer encoding.");
  return bytes;
}

function context(req) {
  insist(windows || process.platform === "linux", "Supported native Herdr targets are Windows and Linux.");
  const home = nativePath(os.homedir());
  const profile = nativePath(req.profile ?? process.env.HERDR_APP_HOME ?? path.join(home, ".config", "herdr-app"));
  const comparable = value => windows ? value.toLowerCase() : value;
  const privateHome = path.join(home, ".waystation-herdr-remote");
  const watched = comparable(profile);
  const privatePath = comparable(privateHome);
  insist(watched !== privatePath && !watched.startsWith(`${privatePath}${path.sep}`) &&
    !privatePath.startsWith(`${watched}${path.sep}`), "The remote receipt root must be outside the watched profile.");
  insist(directories(profile), `Herdr profile does not exist: ${profile}`);
  const root = path.join(privateHome, sha256(watched));
  const identity = { machine: req.machine, platform: process.platform, arch: process.arch,
    host: os.hostname(), user: os.userInfo().username, node: process.execPath };
  return { profile, privateHome, root, identity };
}

function createPrivate(ctx) {
  directories(ctx.root, { create: true, owned: ctx.privateHome });
  const entry = stat(ctx.privateHome);
  insist(windows || (entry.mode & 0o077n) === 0n, "The remote receipt root must be private.");
}

function releaseDirectory(ctx, key) {
  insist(/^[\w.+-]+-[a-f0-9]{64}$/.test(key), "Invalid remote release key.");
  return path.join(ctx.root, "releases", key);
}

function target(ctx, releaseRoot, relative) {
  insist(typeof relative === "string" && (relative === layoutPath || managedPath.test(relative)),
    `Unexpected managed path: ${relative}`);
  const base = relative.startsWith("app/") ? releaseRoot : ctx.profile;
  const owned = base === releaseRoot ? ctx.privateHome : ctx.profile;
  return { file: path.join(base, relative), owned };
}

function inspect(ctx, releaseRoot, relative, bytes = false) {
  const { file, owned } = target(ctx, releaseRoot, relative);
  return fileImage(file, owned, maxFile, bytes);
}

// Match the Herdr mods' HTTPS origin and [url, revision] wire format.
function validPreference(preference) {
  if (preference === null) return true;
  if (!Array.isArray(preference) || preference.length !== 2) return false;
  const [url, revision] = preference;
  if (typeof url !== "string" ||
      (revision !== null && (typeof revision !== "string" || !/^[0-9a-f-]{36}$/.test(revision)))) return false;
  const match = /^https:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d+))?\/?(?![\s\S])/i.exec(url);
  if (!match || (match[2] && (+match[2] === 0 || +match[2] > 65535))) return false;
  try {
    const { hostname } = new URL(url);
    const host = match[1].toLowerCase();
    if (host.startsWith("[")) return hostname.startsWith("[");
    const labels = host.split(".");
    if (host !== hostname || host.length > 253 ||
        !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
    // URL parsing alone can pass malformed ASCII A-labels through unchanged.
    const unicode = labels.map(label => {
      if (!label.startsWith("xn--")) return label;
      const decoded = domainToUnicode(label);
      return decoded === label ? "" : decoded;
    });
    return unicode.every(Boolean) && new URL(`https://${unicode.join(".")}`).hostname === host;
  } catch {
    return false;
  }
}

function readPreference(ctx) {
  const file = path.join(ctx.profile, preferencePath);
  let image;
  try { image = fileImage(file, ctx.profile, preferenceLimit, true); }
  catch (error) { throw new Error(`Cannot read the Herdr service preference: ${error.message}`); }
  if (!image) return null;
  const raw = image.bytes.toString("utf8");
  let preference;
  try { preference = JSON.parse(raw); } catch { /* Reject malformed text below. */ }
  insist(preference !== null && validPreference(preference) && JSON.stringify(preference) === raw,
    `Invalid Herdr service preference: ${file}`);
  return preference;
}

function checkPreference(ctx, intent) {
  // Legacy receipts authorized the layout default, never a profile override.
  // Treat omission as absence without changing the digest-bound intent.
  insist(isDeepStrictEqual(readPreference(ctx), intent.preference ?? null),
    "Herdr service preference changed since planning; inspect the profile before proceeding.");
}

function snapshot(ctx, { releaseKey, paths }) {
  const releaseRoot = releaseDirectory(ctx, releaseKey);
  insist(Array.isArray(paths) && paths.length < 100, "Invalid remote managed manifest.");
  const files = Object.fromEntries(paths.map(relative => [relative, inspect(ctx, releaseRoot, relative)]));
  const layout = inspect(ctx, releaseRoot, layoutPath, true);
  insist((layout?.hash ?? null) === (files[layoutPath]?.hash ?? null) && layout?.mode === files[layoutPath]?.mode,
    "Managed layout changed during remote inspection.");
  return { identity: ctx.identity, profile: ctx.profile, releaseRoot, files, layout: layout?.bytes.toString("base64"),
    preference: readPreference(ctx) };
}

function transferDirectory(ctx, id) {
  insist(typeof id === "string" && uuid.test(id), "Invalid remote transfer identifier.");
  return path.join(ctx.root, "transfers", id);
}

function uploadChunk(ctx, { transfer, count, index, bytes, digest }) {
  insist(Number.isInteger(count) && count > 0 && count <= Math.ceil(maxPayload / chunkSize) + 1 &&
    Number.isInteger(index) && index >= 0 && index < count, "Invalid transfer chunk index.");
  const decoded = fromBase64(bytes, chunkSize);
  insist(decoded.length && (index === count - 1 || decoded.length === chunkSize) && sha256(decoded) === digest,
    "Incomplete or corrupted transfer chunk.");
  createPrivate(ctx);
  const dir = transferDirectory(ctx, transfer);
  atomicFile(path.join(dir, String(index)), decoded, ctx.privateHome, { expected: null });
  return { chunk: index };
}

function transferBytes(ctx, payload, changes) {
  const dir = transferDirectory(ctx, payload.transfer);
  const pieces = [];
  insist(Number.isInteger(payload.count) && payload.count > 0 &&
    payload.count <= Math.ceil(maxPayload / chunkSize) + 1, "Invalid transfer chunk count.");
  for (let index = 0; index < payload.count; index++) {
    const chunk = fileImage(path.join(dir, String(index)), ctx.privateHome, chunkSize, true);
    insist(chunk, `Missing transfer chunk ${index}.`);
    pieces.push(chunk.bytes);
  }
  const compressed = Buffer.concat(pieces);
  insist(sha256(compressed) === payload.digest, "Incomplete or corrupted transfer.");
  const received = JSON.parse(gunzipSync(compressed, { maxOutputLength: maxPayload }));
  insist(Array.isArray(received) && received.length === changes.length, "Changed payload does not match the plan.");
  const files = new Map();
  for (let index = 0; index < changes.length; index++) {
    const { relative, after } = changes[index];
    const [name, encoded] = received[index];
    const bytes = fromBase64(encoded, maxFile);
    insist(name === relative && sha256(bytes) === after, `Changed payload hash mismatch: ${relative}`);
    files.set(relative, bytes);
  }
  return files;
}

function cleanTransfer(ctx, id) {
  const dir = transferDirectory(ctx, id);
  if (directories(dir, { owned: ctx.privateHome })) fs.rmSync(dir, { recursive: true });
  insist(!stat(dir), `Transfer scratch could not be removed: ${dir}`);
  return {};
}

async function reclaimLock(ctx, lock, receipt, allowIncomplete) {
  const refused = `Another run or interrupted publication holds ${lock}. Inspect its receipt before intervening.`;
  insist(directories(lock, { owned: ctx.privateHome }), refused);
  const entries = fs.readdirSync(lock);
  const owner = entries.length === 1 ? /^([1-9]\d*)-([a-f0-9]{64})-[a-f0-9-]{36}$/.exec(entries[0]) : null;
  insist(owner && directories(path.join(lock, entries[0]), { owned: ctx.privateHome }), refused);
  try {
    process.kill(Number(owner[1]), 0);
    throw new Error(refused);
  } catch (error) {
    if (error.code !== "ESRCH") throw new Error(refused);
  }
  if (!allowIncomplete || owner[2] !== receipt) {
    const prior = readReceipt(ctx, owner[2]);
    if (prior.phase === "rolled-back") {
      await verifyRecovery(ctx, prior);
    } else {
      insist(["publishing", "published", "verified"].includes(prior.phase) &&
        publicationPrefix(ctx, prior).length === prior.changes.length, refused);
      insist(await verifyPublication(ctx, prior), refused);
    }
  }
  // Only the process that removes this unique marker may remove the lock.
  // A competing rollback cannot remove a newer owner's directory.
  fs.rmdirSync(path.join(lock, entries[0]));
  fs.rmdirSync(lock);
}

async function withLock(ctx, receipt, fn, { resumeRollback = false } = {}) {
  createPrivate(ctx);
  const lock = path.join(ctx.root, "publication.lock");
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    await reclaimLock(ctx, lock, receipt, resumeRollback);
    fs.mkdirSync(lock, { mode: 0o700 });
  }
  const owner = path.join(lock, `${process.pid}-${receipt}-${randomUUID()}`);
  try {
    fs.mkdirSync(owner, { mode: 0o700 });
    try { return await fn(); }
    finally { fs.rmdirSync(owner); }
  } finally {
    fs.rmdirSync(lock);
  }
}

function validatePlan(ctx, { digest, intent }, { allowLegacyReceipt = false } = {}) {
  insist(hex.test(digest) && sha256(JSON.stringify(intent)) === digest &&
    isDeepStrictEqual(intent.identity, ctx.identity) && intent.profile === ctx.profile &&
    intent.releaseRoot === releaseDirectory(ctx, intent.releaseKey), "Receipt or plan identity does not match this connection.");
  insist(validPreference(intent.preference) || (allowLegacyReceipt && !Object.hasOwn(intent, "preference")),
    "Invalid Herdr service preference in receipt or plan.");
  insist(intent.priorReceipt === null || hex.test(intent.priorReceipt), "Invalid previous attempt ID.");
  insist(Array.isArray(intent.entries) && intent.entries.length < 100 &&
    intent.entries.at(-1)?.relative === layoutPath &&
    new Set(intent.entries.map(entry => entry.relative)).size === intent.entries.length,
    "Expected a unique managed manifest ending in the layout.");
  for (const { relative, before, after, mode } of intent.entries) {
    target(ctx, intent.releaseRoot, relative);
    insist((before === null || hex.test(before)) && hex.test(after), `Invalid managed hashes: ${relative}`);
    insist(Number.isInteger(mode) && mode >= 0 && mode <= 0o777 &&
      (windows || (mode & 0o022) === 0) && (before !== null || mode === 0o600), `Invalid managed mode: ${relative}`);
  }
}

function currentAttempt(ctx, { priorReceipt: ignored, ...base }) {
  checkPreference(ctx, base);
  let priorReceipt = null;
  // Follow only the exact same plan's completed recovery chain. In-progress
  // or verified attempts keep their identity; a rolled-back one never reopens.
  for (let attempt = 0; attempt < 1000; attempt++) {
    const intent = { ...base, priorReceipt };
    const digest = sha256(JSON.stringify(intent));
    const plan = { digest, intent };
    validatePlan(ctx, plan);
    if (readReceipt(ctx, digest, { optional: true })?.phase !== "rolled-back") return plan;
    priorReceipt = digest;
  }
  throw new Error("Too many prior attempts for this managed plan.");
}

function checkImages(ctx, intent, expected) {
  for (const entry of intent.entries) {
    const actual = inspect(ctx, intent.releaseRoot, entry.relative);
    insist((actual?.hash ?? null) === expected(entry) && (!actual || windows || actual.mode === entry.mode),
      `Managed file drift: ${target(ctx, intent.releaseRoot, entry.relative).file}`);
  }
}

function nativeCommand(executable, args, env, label) {
  const result = spawnSync(executable, args, { env, encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
    windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`${label} failed (${result.error?.code ?? result.status}).`);
  return result.stdout;
}

function jsonCommand(executable, args, env, label) {
  const result = nativeCommand(executable, args, env, label);
  try { return JSON.parse(result); }
  catch { throw new Error(`${label} did not return JSON.`); }
}

function liveEnv(ctx) {
  return { ...process.env, HERDR_APP_HOME: ctx.profile };
}

function status(ctx) {
  const result = jsonCommand("herdr-app", ["status"], liveEnv(ctx), "Native Herdr status");
  insist(typeof result.layout === "string" && Array.isArray(result.errors), "Unrecognized native Herdr status.");
  return result;
}

const identifier = value => typeof value === "string" && value.length > 0;

function topologyIds(topology) {
  insist(Array.isArray(topology?.spaces), "Unrecognized native Herdr space inventory.");
  const spaces = [];
  const tabs = [];
  const terminals = [];
  for (const space of topology.spaces) {
    insist(identifier(space?.id) && Array.isArray(space.tabs), "Unrecognized native Herdr space.");
    spaces.push(space.id);
    for (const tab of space.tabs) {
      insist(identifier(tab?.id) && Array.isArray(tab.terminals), "Unrecognized native Herdr tab.");
      tabs.push(tab.id);
      for (const terminal of tab.terminals) {
        const id = typeof terminal === "string" ? terminal : terminal?.id ?? terminal?.address ?? terminal?.terminal;
        insist(identifier(id), "Unrecognized native Herdr terminal.");
        terminals.push(id);
      }
    }
  }
  return { spaces, tabs, terminals };
}

function liveTerminalAddresses(inventory) {
  insist(Array.isArray(inventory?.terminals), "Unrecognized hc terminal inventory.");
  const addresses = [];
  for (const terminal of inventory.terminals) {
    insist(identifier(terminal?.address) && ["live", "finished"].includes(terminal.state), "Unrecognized hc terminal.");
    if (terminal.state === "live") addresses.push(terminal.address);
  }
  return addresses;
}

function desktop(ctx) {
  const env = liveEnv(ctx);
  const topology = jsonCommand("herdr-app", ["ls"], env, "Native Herdr topology");
  const terminals = jsonCommand("hc", ["ls", "--json"], env, "Native Herdr terminals");
  return {
    ...topologyIds(topology), liveAddresses: liveTerminalAddresses(terminals),
    settings: fileImage(path.join(ctx.profile, "settings.json"), ctx.profile)?.hash ?? null,
  };
}

function assertDesktop(ctx, before) {
  const after = desktop(ctx);
  insist(after.settings === before.settings &&
    ["spaces", "tabs", "terminals", "liveAddresses"].every(kind => before[kind].every(id => after[kind].includes(id))),
    "Herdr settings or existing session identities changed; inspect the desktop. Do not roll back on session churn.");
}

function validMagazineProbe(result, project) {
  const scope = result?.scope;
  return Array.isArray(scope?.projects) && scope.projects.every(identifier) &&
    (project === undefined ? scope.project === null :
      scope.projects.length === 1 && scope.projects[0] === scope.project &&
      (result.configuredProject ?? scope.project) === project) &&
    (result.manifest === null || identifier(result.manifest?.editionId));
}

function adapterRead(ctx, intent, service, { script = service.args[0], operation } = {}) {
  // Older publication receipts can still be verified without probing a retired endpoint.
  operation ??= intent.entries.some(({ relative }) => relative === legacyWickIcon) ? "projects.list" : "magazine.manifest";
  checkPreference(ctx, intent);
  insist(path.isAbsolute(service.command) && /^node(?:js|\.exe)?$/i.test(path.basename(service.command)),
    "The configured Herdr adapter command is not native Node.");
  const url = intent.preference?.[0] ?? service.url;
  const { project } = service;
  const reply = jsonCommand(service.command, [script, JSON.stringify({ url, project, operation, params: {} })],
    liveEnv(ctx), `Read-only ${operation}`);
  const result = reply?.result;
  insist(reply?.ok === true && (operation === "projects.list"
    ? Array.isArray(result?.projects) && result.projects.every(identifier) && (!project || result.projects.length > 0)
    : validMagazineProbe(result, project)), `Read-only ${operation} did not succeed.`);
  checkPreference(ctx, intent);
}

function changedEntries(intent) {
  // Publish assets and the Magazine mod before the sidebar that uses them.
  function order(relative) {
    if (relative === layoutPath) return 9;
    if (relative === "mods/waystation-creations/mod.json") return 8;
    if (relative === "mods/waystation-creations/main.js") return 7;
    if (relative === "mods/waystation-creations/wick-sidebar.js") return 6;
    if (relative.endsWith("/mod.json")) return 5;
    if (relative.endsWith("/main.js")) return 4;
    if (relative.startsWith("mods/")) return /\.(?:js|mjs)$/.test(relative) ? 3 : 2;
    return relative === adapterPath ? 1 : 0;
  }
  return intent.entries.filter(entry => entry.before !== entry.after)
    .sort((a, b) => order(a.relative) - order(b.relative));
}

function rehearse(ctx, intent, changes, updates, transfer) {
  const dir = path.join(transferDirectory(ctx, transfer), "rehearsal");
  const mods = new Set(changes.filter(entry => entry.relative.startsWith("mods/"))
    .map(entry => entry.relative.split("/")[1]));
  for (const { relative, after } of intent.entries) {
    if (!relative.startsWith("app/") && relative !== layoutPath && !mods.has(relative.split("/")[1])) continue;
    const bytes = updates.get(relative) ?? inspect(ctx, intent.releaseRoot, relative, true)?.bytes;
    insist(bytes && sha256(bytes) === after, `Rehearsal preimage changed: ${relative}`);
    atomicFile(path.join(dir, relative), bytes, ctx.privateHome, { expected: null });
  }
  const env = { ...liveEnv(ctx), HERDR_APP_HOME: dir };
  for (const mod of mods) {
    const output = nativeCommand("herdr-app", ["check", path.join(dir, "mods", mod)], env, `Native Herdr check for ${mod}`);
    if (output.trimStart().startsWith("{")) {
      const report = JSON.parse(output);
      insist(report.ok !== false && !report.errors?.length, `Native Herdr check rejected ${mod}.`);
    }
  }
  adapterRead(ctx, intent, intent.service, { script: path.join(dir, adapterPath) });
}

function receiptFile(ctx, digest) {
  insist(hex.test(digest), "Invalid receipt ID.");
  return path.join(ctx.root, "receipts", digest, "receipt.json");
}

function writeReceipt(ctx, receipt) {
  atomicFile(receiptFile(ctx, receipt.plan.digest), `${JSON.stringify(receipt, null, 2)}\n`, ctx.privateHome);
}

function readReceipt(ctx, digest, { optional = false } = {}) {
  const image = fileImage(receiptFile(ctx, digest), ctx.privateHome, maxFile, true);
  if (!image && optional) return null;
  insist(image, `No remote receipt ${digest} for this profile.`);
  const receipt = JSON.parse(image.bytes);
  insist(receipt.plan.digest === digest, "Receipt ID does not match its contents.");
  validatePlan(ctx, receipt.plan, { allowLegacyReceipt: true });
  insist(isDeepStrictEqual(receipt.changes, changedEntries(receipt.plan.intent)),
    "Receipt changes differ from the approved publication order, preimages or modes.");
  insist(["publishing", "published", "verified", "broken", "rolling-back", "rollback-interrupted", "rolled-back"]
    .includes(receipt.phase), "Unrecognized receipt phase.");
  insist(Number.isInteger(receipt.published) && receipt.published >= 0 && receipt.published <= receipt.changes.length &&
    (!["published", "verified", "broken"].includes(receipt.phase) || receipt.published === receipt.changes.length) &&
    (receipt.pending === null ||
      (receipt.phase === "publishing" && receipt.pending === receipt.published && receipt.pending < receipt.changes.length)),
    "Invalid receipt publication progress.");
  if (["rolling-back", "rollback-interrupted", "rolled-back"].includes(receipt.phase)) {
    const progress = receipt.recovery;
    insist(progress && Number.isInteger(progress.restored) && progress.restored >= 0 &&
      progress.restored <= receipt.published && (progress.pending === null ||
        (progress.pending === progress.restored && progress.pending < receipt.published)) &&
      (receipt.phase !== "rolled-back" || (progress.restored === receipt.published && progress.pending === null)),
      "Invalid receipt rollback progress.");
  }
  return receipt;
}

function backupFile(ctx, digest, index) {
  return path.join(path.dirname(receiptFile(ctx, digest)), `preimage-${index}`);
}

function prepareBackups(ctx, plan, changes) {
  const dir = path.dirname(receiptFile(ctx, plan.digest));
  directories(path.dirname(dir), { create: true, owned: ctx.privateHome });
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error(`Receipt ${plan.digest} already exists; verify it instead of replaying.`);
    throw error;
  }
  syncDir(path.dirname(dir));
  return changes.map((entry, index) => {
    const image = inspect(ctx, plan.intent.releaseRoot, entry.relative, true);
    insist((image?.hash ?? null) === entry.before && (!image || windows || image.mode === entry.mode),
      `Managed preimage drift: ${entry.relative}`);
    if (image) atomicFile(backupFile(ctx, plan.digest, index), image.bytes, ctx.privateHome, { expected: null });
    return entry;
  });
}

async function reloadStatus(ctx) {
  // Only repeated native load errors count as a confirmed broken publication.
  // A status transport failure or changed selected layout is not a mod failure.
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = status(ctx);
    insist(current.layout === "waystation", "Herdr changed the selected layout; inspect the desktop.");
    if (current.errors.length === 0) return true;
    if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 400));
  }
  return false;
}

async function verifyPublication(ctx, receipt) {
  const { intent } = receipt.plan;
  checkPreference(ctx, intent);
  checkImages(ctx, intent, entry => entry.after);
  const healthy = await reloadStatus(ctx);
  assertDesktop(ctx, receipt.baseline);
  checkImages(ctx, intent, entry => entry.after);
  checkPreference(ctx, intent);
  if (!healthy) return false;
  adapterRead(ctx, intent, intent.service);
  checkImages(ctx, intent, entry => entry.after);
  return true;
}

function requireHealthyBaseline(ctx) {
  const current = status(ctx);
  insist(current.layout === "waystation" && current.errors.length === 0,
    "The desktop must already have Waystation selected with no native load errors.");
  return desktop(ctx);
}

async function applyRelease(ctx, { plan, payload }) {
  validatePlan(ctx, plan);
  const { digest, intent } = plan;
  // Only a dead owner with a verified local result can be replaced by apply.
  return withLock(ctx, digest, async () => {
    let receipt;
    try {
      insist(currentAttempt(ctx, intent).digest === digest, "This approval belongs to an earlier attempt; plan again.");
      const existing = readReceipt(ctx, digest, { optional: true });
      if (existing) {
        if (!changedEntries(intent).length && existing.phase === "verified") {
          checkImages(ctx, intent, entry => entry.after);
          requireHealthyBaseline(ctx);
          adapterRead(ctx, intent, intent.service);
          return { receipt: digest, phase: "verified" };
        }
        throw new Error(`Receipt ${digest} already exists; verify it instead of replaying.`);
      }
      checkImages(ctx, intent, entry => entry.before);
      const changes = changedEntries(intent);
      const updates = transferBytes(ctx, payload, intent.entries.filter(entry => entry.before !== entry.after));
      const baseline = requireHealthyBaseline(ctx);
      if (changes.length) {
        adapterRead(ctx, intent, intent.previousService, { operation: "projects.list" });
        rehearse(ctx, intent, changes, updates, payload.transfer);
      }
      checkImages(ctx, intent, entry => entry.before);
      checkPreference(ctx, intent);
      const backups = prepareBackups(ctx, plan, changes);
      receipt = { plan, baseline, changes: backups, published: 0, pending: null, phase: "publishing" };
      writeReceipt(ctx, receipt);
      for (const entry of backups) {
        const { file, owned } = target(ctx, intent.releaseRoot, entry.relative);
        if (entry.relative === layoutPath) {
          checkImages(ctx, intent, candidate => candidate.relative === layoutPath ? candidate.before : candidate.after);
        }
        checkPreference(ctx, intent);
        receipt.pending = receipt.published;
        writeReceipt(ctx, receipt);
        atomicFile(file, updates.get(entry.relative), owned,
          { expected: entry.before, mode: entry.mode, expectedMode: entry.mode });
        receipt.published++;
        receipt.pending = null;
        writeReceipt(ctx, receipt);
      }
      receipt.phase = "published";
      writeReceipt(ctx, receipt);
      if (changes.length) await new Promise(resolve => setTimeout(resolve, 350));
      const healthy = await verifyPublication(ctx, receipt);
      receipt.phase = healthy ? "verified" : "broken";
      writeReceipt(ctx, receipt);
      insist(healthy, "Repeated native Herdr load errors. Review the broken publication before explicit rollback.");
      return { receipt: digest, phase: receipt.phase };
    } catch (error) {
      if (receipt) throw new Error(`${error.message} Receipt ${digest}; verify by receipt before any retry.`);
      throw error;
    }
  });
}

async function verify(ctx, digest) {
  const receipt = readReceipt(ctx, digest);
  if (receipt.phase === "rolled-back") {
    await verifyRecovery(ctx, receipt);
    return { receipt: digest, phase: "rolled-back" };
  }
  insist(receipt.phase !== "rolling-back" && receipt.phase !== "rollback-interrupted",
    `Rollback was interrupted. Inspect receipt ${digest}; explicit rollback can resume only if every managed file still matches its recorded state.`);
  try {
    insist(await verifyPublication(ctx, receipt), "Repeated native Herdr load errors in the published release.");
  } catch (error) {
    if (receipt.phase !== "publishing") throw error;
    throw new Error(`Interrupted publication ${digest}: ${receipt.published}/${receipt.changes.length} writes recorded. ${error.message}`);
  }
  return { receipt: digest, phase: "verified" };
}

async function verifyRecovery(ctx, receipt) {
  const { intent } = receipt.plan;
  checkPreference(ctx, intent);
  checkImages(ctx, intent, entry => entry.before);
  insist(await reloadStatus(ctx), "Native Herdr load errors remain after rollback.");
  assertDesktop(ctx, receipt.baseline);
  adapterRead(ctx, intent, intent.previousService, { operation: "projects.list" });
}

function publicationPrefix(ctx, receipt) {
  const { intent } = receipt.plan;
  let length = receipt.published;
  if (receipt.pending !== null) {
    const next = receipt.changes[receipt.pending];
    const image = inspect(ctx, intent.releaseRoot, next.relative);
    if (image?.hash === next.after) length++;
  }
  const prefix = receipt.changes.slice(0, length);
  const published = new Set(prefix.map(entry => entry.relative));
  checkImages(ctx, intent, entry => published.has(entry.relative) ? entry.after : entry.before);
  return prefix;
}

function rollbackPreimages(ctx, receipt) {
  return new Map(receipt.changes.map((entry, index) => {
    const file = backupFile(ctx, receipt.plan.digest, index);
    if (entry.before === null) {
      insist(!stat(file), `Unexpected backup for an absent preimage: ${entry.relative}`);
      return [entry.relative, null];
    }
    const image = fileImage(file, ctx.privateHome, maxFile, true);
    insist(image?.hash === entry.before, `Backup is missing or corrupted: ${entry.relative}`);
    return [entry.relative, image.bytes];
  }));
}

function rollbackPosition(ctx, receipt, restore) {
  const { intent } = receipt.plan;
  const { pending } = receipt.recovery;
  let { restored } = receipt.recovery;
  if (pending !== null) {
    const next = restore[pending];
    const image = inspect(ctx, intent.releaseRoot, next.relative);
    if ((image?.hash ?? null) === next.before) restored++;
  }
  const installed = new Set(restore.slice(restored).map(entry => entry.relative));
  checkImages(ctx, intent, entry => installed.has(entry.relative) ? entry.after : entry.before);
  return restored;
}

async function rollback(ctx, digest) {
  return withLock(ctx, digest, async () => {
    const receipt = readReceipt(ctx, digest);
    const { intent } = receipt.plan;
    checkPreference(ctx, intent);
    if (receipt.phase === "rolled-back") {
      await verifyRecovery(ctx, receipt);
      return { receipt: digest, phase: receipt.phase };
    }
    const resuming = ["rolling-back", "rollback-interrupted"].includes(receipt.phase);
    insist((resuming || ["publishing", "published", "verified", "broken"].includes(receipt.phase)) && receipt.changes.length,
      "Receipt does not describe a publication eligible for rollback.");
    const prefix = resuming ? receipt.changes.slice(0, receipt.published) : publicationPrefix(ctx, receipt);
    // A genuine partial publication is already a confirmed interruption. A
    // complete publication needs native load errors before recovery can start.
    if (!resuming && prefix.length === receipt.changes.length) {
      insist(!(await reloadStatus(ctx)), "Rollback requires confirmed native load errors, not an acknowledgment loss.");
    }
    assertDesktop(ctx, receipt.baseline);
    const originals = rollbackPreimages(ctx, receipt);
    // Consumers are restored before their dependencies, even for a partial
    // publication. The layout returns to its old adapter before we remove
    // the candidate adapter, and the candidate's imports are removed last.
    const restore = [...prefix].reverse();
    let restored = 0;
    if (resuming) {
      restored = rollbackPosition(ctx, receipt, restore);
    } else {
      insist(isDeepStrictEqual(publicationPrefix(ctx, receipt), prefix), "Publication changed during rollback inspection.");
    }
    checkPreference(ctx, intent);
    receipt.published = prefix.length;
    receipt.pending = null;
    receipt.recovery = { restored, pending: null };
    receipt.phase = "rolling-back";
    writeReceipt(ctx, receipt);
    try {
      for (let index = restored; index < restore.length; index++) {
        const entry = restore[index];
        const bytes = originals.get(entry.relative);
        const { file, owned } = target(ctx, intent.releaseRoot, entry.relative);
        checkPreference(ctx, intent);
        receipt.recovery.pending = index;
        writeReceipt(ctx, receipt);
        if (bytes !== null) {
          atomicFile(file, bytes, owned, { expected: entry.after, mode: entry.mode, expectedMode: entry.mode });
        } else {
          const image = fileImage(file, owned);
          insist(image?.hash === entry.after && (windows || image.mode === entry.mode), `Managed rollback drift: ${file}`);
          fs.unlinkSync(file);
          syncDir(path.dirname(file));
        }
        receipt.recovery.restored = index + 1;
        receipt.recovery.pending = null;
        writeReceipt(ctx, receipt);
      }
      receipt.phase = "rolled-back";
      writeReceipt(ctx, receipt);
    } catch (error) {
      receipt.phase = "rollback-interrupted";
      writeReceipt(ctx, receipt);
      throw new Error(`${error.message} Rollback interrupted; inspect receipt ${digest}.`);
    }
    await verifyRecovery(ctx, receipt);
    return { receipt: digest, phase: receipt.phase };
  }, { resumeRollback: true });
}

async function run(req) {
  try {
    const ctx = context(req);
    let result;
    switch (req.operation) {
      case "snapshot": result = snapshot(ctx, req); break;
      case "attempt": result = currentAttempt(ctx, req.intent); break;
      case "chunk": result = uploadChunk(ctx, req); break;
      case "cleanup": result = cleanTransfer(ctx, req.transfer); break;
      case "apply":
        try { result = await applyRelease(ctx, req); }
        finally { cleanTransfer(ctx, req.payload.transfer); }
        break;
      case "verify": result = await verify(ctx, req.receipt); break;
      case "rollback": result = await rollback(ctx, req.receipt); break;
      default: throw new Error("Unknown Herdr worker operation.");
    }
    console.log(JSON.stringify({ ok: true, result }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error.message }));
  }
}
