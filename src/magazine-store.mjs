import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { uuidPattern } from "./knowledge-transaction.mjs";
import { projectSlug } from "./magazine-assignment.mjs";
import { validMagazineInput, validateMagazineBundle } from "./magazine-document.mjs";
import { magazineDigest, magazineEvidenceAuthority } from "./magazine-investigation.mjs";
import { requestedProjectAliases, resolveProjectId } from "./project-records.mjs";
import { openStoreLock, StoreLockBusyError, withStoreLockNoWait, withStoreLockTimeout } from "./store-init.mjs";
import { projectRecords } from "./work-query.mjs";

const MiB = 1024 * 1024;
export const magazineRetention = 7 * 86_400_000;
const maxBundles = 64;
const directory = store => join(dirname(store), `.${basename(store)}.magazine`);
const uuid = value => typeof value === "string" && uuidPattern.test(value);
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const invalid = () => { throw new Error("Invalid private magazine state"); };
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const denied = { status: 404, body: { error: "edition_unavailable" } };
const editionFile = id => uuid(id) ? `issue-${id}.json` : invalid();
const draftFile = digest => hash(digest) ? `draft-${digest}.json` : invalid();
export const hasMagazineStore = store => exists(directory(store));

function syncDirectory(dir) {
  const fd = openSync(dir, readFlags | constants.O_DIRECTORY);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

function exists(dir) {
  let stat;
  try { stat = lstatSync(dir); }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) invalid();
  return true;
}

function check(fd, limit) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
      (stat.mode & 0o077) || stat.size > limit) invalid();
  return stat;
}

function read(dir, name, limit = MiB) {
  let fd;
  try { fd = openSync(join(dir, name), readFlags); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    check(fd, limit);
    return JSON.parse(readFileSync(fd, "utf8")) ?? invalid();
  } finally { closeSync(fd); }
}

function remove(dir, name) {
  try { unlinkSync(join(dir, name)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Prewrite and sync outside the store transaction. Only the head replacement
// needs the final authorization and deadline gate around the rename itself.
function stageFile(dir, data, limit) {
  const text = JSON.stringify(data);
  const bytes = Buffer.byteLength(text);
  if (bytes > limit) invalid();
  const temp = `.tmp-${randomUUID()}`;
  const path = join(dir, temp);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, text); fsyncSync(fd); }
    finally { closeSync(fd); }
    return { temp, path, bytes };
  } catch (error) {
    remove(dir, temp);
    throw error;
  }
}

function replace(dir, name, data, limit = MiB) {
  const { temp, path, bytes } = stageFile(dir, data, limit);
  try {
    renameSync(path, join(dir, name));
    syncDirectory(dir);
    return bytes;
  } finally { remove(dir, temp); }
}

// Newest first. The same atomic index commits membership, independent full
// issue and standalone heads, and retention. A staged file grants no access.
const publicationIndex = entries => ({ version: 1, entries, digest: magazineDigest(entries) });
function head(dir) {
  const index = read(dir, "head.json");
  if (!index) return [];
  if (index.version !== 1 || !Array.isArray(index.entries) || index.entries.length > maxBundles ||
      magazineDigest(index.entries) !== index.digest) invalid();
  const seen = new Set();
  for (const entry of index.entries) {
    if (!uuid(entry.editionId) || !uuid(entry.jobId) || seen.has(entry.editionId) ||
        !(entry.project === null || projectSlug(entry.project)) ||
        !hash(entry.binding) || !hash(entry.digest) || !Number.isSafeInteger(entry.publishedAt) ||
        !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > 8 * MiB ||
        !["published", "standalone"].includes(entry.kind)) invalid();
    seen.add(entry.editionId);
  }
  return index.entries;
}

function retained(entries, time) {
  const heads = new Set();
  return entries.filter(entry => {
    const key = `${entry.project ?? "*"}:${entry.kind}`;
    const latest = !heads.has(key);
    heads.add(key);
    return latest || time <= entry.publishedAt + magazineRetention;
  });
}

function bundle(dir, record) {
  const data = read(dir, editionFile(record.editionId), 8 * MiB);
  if (!data || magazineDigest(data) !== record.digest || data.manifest.editionId !== record.editionId ||
      data.manifest.publishedAt !== record.publishedAt) invalid();
  return validateMagazineBundle(data);
}

function captureLocked(store, scope, exactScope = true) {
  return magazineEvidenceAuthority(store, scope, [], undefined, { alreadyLocked: true, exactScope }).binding;
}

function currentScope(projects, project) {
  return { project, projects: project ? [project] : projects.map(({ slug }) => slug).sort() };
}

// A portfolio addition doesn't revoke a sealed edition. Recompute its original
// binding from today's registrations (including checkout identities and epoch).
// This exception applies only to reading, never to commissioning or committing.
function stillAuthorized(store, current, issued, record) {
  if (issued.project !== current.project || record.project !== current.project || !issued.projects.length ||
      issued.projects.some(project => !current.projects.includes(project))) return false;
  return captureLocked(store, issued, false) === record.binding;
}

function published(entries, project) {
  return entries.find(entry => entry.project === project && entry.kind === "published");
}

export function magazineRead(store, operation, { input, now }) {
  const { project: selector, ...address } = input;
  if (!validMagazineInput(operation, address)) return { status: 400, body: { error: "invalid_request" } };
  const dir = directory(store);
  const lookup = (editionId, issued) => withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = selector === undefined ? null : resolveProjectId(projects, selector);
    if (project === undefined) return null;
    const scope = currentScope(projects, project);
    const records = exists(dir) ? retained(head(dir), now ?? Date.now()) : [];
    const record = editionId ? records.find(entry => entry.project === project && entry.editionId === editionId)
      : published(records, project);
    const authorized = issued && record && stillAuthorized(store, scope, issued, record);
    return { record, scope, authorized, aliases: requestedProjectAliases(projects, selector) };
  }, 2);
  const view = lookup(address.editionId);
  if (!view) return denied;
  const { record, scope, aliases } = view;
  if (!record) return address.editionId ? denied : { status: 200, body: { scope, manifest: null }, aliases };
  // Parse, hash, and validate the immutable bundle outside the store lock.
  let issue;
  try { issue = bundle(dir, record); }
  catch { return denied; }
  const { manifest, pages } = issue;
  const body = operation === "manifest" ? { scope: manifest.scope, manifest }
    : pages.find(page => Object.keys(address).every(key => address[key] === page[key]));
  if (!body || Buffer.byteLength(JSON.stringify(body)) > MiB) return denied;
  // Latest selects once. Reauthorize that exact member against the current
  // scope and retention policy, even if another edition is now the head.
  const checked = lookup(record.editionId, manifest.scope);
  const current = checked?.record;
  if (!current || current.binding !== record.binding || current.digest !== record.digest ||
      current.publishedAt !== record.publishedAt || current.kind !== record.kind) return denied;
  if (!checked.authorized) return address.editionId ? denied :
    { status: 200, body: { scope: checked.scope, manifest: null }, aliases: checked.aliases };
  return { status: 200, body, aliases };
}

export function openMagazineStore(store, { create = true } = {}) {
  const dir = directory(store);
  if (!exists(dir)) {
    if (!create) return;
    mkdirSync(dir, { mode: 0o700 });
    syncDirectory(dirname(dir));
  }
  // One authority owns the ledger, even when two daemons use different
  // operator sockets. Never wait for this lease on the foreground listener.
  const path = join(dir, "press.lock");
  const fd = openSync(path, readFlags | constants.O_CREAT, 0o600);
  try {
    const stat = check(fd, 0);
    const lock = spawnSync("flock", ["-n", "-x", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 1000 });
    const current = lstatSync(path);
    if (!create && lock.status === 1) { closeSync(fd); return; }
    if (stat.dev !== current.dev || stat.ino !== current.ino || lock.error || lock.signal || lock.status !== 0) {
      throw new Error("Magazine store already in use or unavailable");
    }
    syncDirectory(dir);
  } catch (error) { closeSync(fd); throw error; }

  // Existing indexes hold binding hashes, not membership lists. Recover the
  // sealed scope once per edition outside the canonical lock. The exclusive
  // press lease prevents another publisher or pruner from changing this head.
  const scopes = new Map();
  function issuedScope(record) {
    if (!scopes.has(record.digest)) {
      if (scopes.size >= maxBundles) scopes.clear();
      scopes.set(record.digest, bundle(dir, record).manifest.scope);
    }
    return scopes.get(record.digest);
  }

  function prepare(scope) {
    const prior = published(head(dir), scope.project);
    const issued = prior && issuedScope(prior);
    // The listener itself releases the commit worker's lock. Reject contention
    // before recording a request ID so the operator can retry without waiting.
    return withStoreLockNoWait(store, () => {
      const binding = captureLocked(store, scope);
      return { binding, prior: prior && stillAuthorized(store, scope, issued, prior) ? prior.editionId : null };
    });
  }

  function stage(job, result) {
    const value = validateMagazineBundle(result.bundle);
    const { editionId, publishedAt, scope } = value.manifest;
    if (magazineDigest(scope) !== magazineDigest(job.authorization.scope) || result.receipt.binding !== job.binding ||
        head(dir).some(entry => entry.editionId === editionId)) invalid();
    const bytes = replace(dir, editionFile(editionId), value, 8 * MiB);
    return { editionId, publishedAt, bytes, digest: magazineDigest(value), jobId: job.id, project: scope.project,
      kind: result.status === "standalone" ? "standalone" : "published", binding: job.binding };
  }

  async function commit(job, record, receipt, authority, clock, checkLease) {
    if (authority.binding !== job.binding || receipt.binding !== job.binding || receipt.version !== 1) invalid();
    bundle(dir, record);
    const previous = head(dir);
    const prior = published(previous, record.project);
    const issued = prior && issuedScope(prior);
    const entries = retained([record, ...previous], clock());
    if (entries.length > maxBundles || entries.reduce((size, entry) => size + entry.bytes, 0) > 128 * MiB) invalid();
    const { temp, path } = stageFile(dir, publicationIndex(entries), MiB);
    try {
      // Worker threads share the process fd table. The worker takes flock
      // and verifies the store; this owner keeps it through the rename. Never
      // close the fd on cancellation while the worker might still use it.
      const lockFd = openStoreLock(store);
      try {
        await authority.verifyForCommit(receipt.dependencies, lockFd);
        const current = head(dir);
        const visible = prior && stillAuthorized(store, job.authorization.scope, issued, prior) ? prior.editionId : null;
        if (magazineDigest(current) !== magazineDigest(previous) || visible !== job.prior) invalid();
        checkLease();
        renameSync(path, join(dir, "head.json"));
      } finally { closeSync(lockFd); }
      syncDirectory(dir);
    } finally { remove(dir, temp); }
  }

  function eligibleHeads(entries, time) {
    const expired = new Map();
    for (const entry of entries) {
      if (time > entry.publishedAt + magazineRetention) expired.set(entry, issuedScope(entry));
    }
    try {
      return withStoreLockNoWait(store, () => {
        const projects = projectRecords(store);
        return entries.filter(entry => {
          if (time <= entry.publishedAt + magazineRetention) return true;
          const { project } = entry;
          if (project && !projects.some(record => record.slug === project)) return false;
          return stillAuthorized(store, currentScope(projects, project), expired.get(entry), entry);
        });
      });
    } catch (error) {
      if (error instanceof StoreLockBusyError) return null;
      throw error;
    }
  }

  function prune(time, jobs) {
    const previous = head(dir);
    let entries = retained(previous, time);
    // Only a still-eligible head is exempt from expiry. If the store is
    // busy, leave the index and files untouched until the next sweep.
    if (entries.some(entry => time > entry.publishedAt + magazineRetention)) {
      entries = eligibleHeads(entries, time);
      if (!entries) return false;
    }
    if (entries.length !== previous.length) replace(dir, "head.json", publicationIndex(entries));
    const keep = new Set(entries.map(({ editionId }) => editionFile(editionId)));
    for (const job of jobs) if (job.draft && time < (job.activeUntil ?? job.deadline)) keep.add(draftFile(job.draft));
    const scan = opendirSync(dir);
    try {
      let count = 0;
      for (let entry; (entry = scan.readSync()) !== null;) {
        if (++count > 256) invalid();
        if (!keep.has(entry.name) && entry.isFile() &&
            /^(?:\.tmp-[\da-f-]{36}|issue-[\da-f-]{36}\.json|draft-[\da-f]{64}\.json)$/u.test(entry.name)) {
          remove(dir, entry.name);
        }
      }
    } finally { scan.closeSync(); }
    return true;
  }

  return {
    prepare, stage, commit, prune,
    close: () => closeSync(fd),
    committed(id) {
      syncDirectory(dir);
      return head(dir).find(entry => entry.jobId === id);
    },
    load() {
      const saved = read(dir, "jobs.json", 4 * MiB);
      if (!saved) {
        if (head(dir).length || read(dir, "guard.json")) invalid();
        return { version: 1, jobs: [] };
      }
      if (!saved.ledger || magazineDigest(saved.ledger) !== saved.digest) invalid();
      return saved.ledger;
    },
    save: ledger => replace(dir, "jobs.json", { ledger, digest: magazineDigest(ledger) }, 4 * MiB),
    guard: () => read(dir, "guard.json"),
    bind: guard => replace(dir, "guard.json", guard),
    clearGuard() { remove(dir, "guard.json"); syncDirectory(dir); },
    saveDraft(value) {
      const digest = magazineDigest(value);
      replace(dir, draftFile(digest), value, 8 * MiB);
      return digest;
    },
    loadDraft(digest) {
      const value = read(dir, draftFile(digest), 8 * MiB);
      if (!value || magazineDigest(value) !== digest) invalid();
      return value;
    },
    discardDraft: digest => remove(dir, draftFile(digest)),
  };
}

// A reader-only restart must not leave abandoned drafts and expired bundles
// indefinitely. Never resume or alter the job ledger without an operator host.
export function pruneMagazineStore(store, time = Date.now()) {
  const files = openMagazineStore(store, { create: false });
  if (!files) return false;
  try {
    return files.prune(time, files.load().jobs);
  } finally { files.close(); }
}
