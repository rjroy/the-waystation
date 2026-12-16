import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { validateDashboardDocument } from "./dashboard-document.mjs";
import { captureDashboardEvidence, dashboardEvidenceBudget } from "./dashboard-evidence.mjs";
import {
  dashboardHistoryContext, investigateCheckout, investigateLocked, isDashboardHistoryTool,
} from "./dashboard-investigation.mjs";
import { uuidPattern } from "./knowledge-transaction.mjs";
import { requestedProjectAliases, resolveProjectId } from "./project-records.mjs";
import { effectiveWickModel } from "./settings-store.mjs";
import { readStoreEpoch, withStoreLockTimeout } from "./store-init.mjs";
import { projectRecords } from "./work-query.mjs";

const minute = 60_000;
const archiveLifetime = 7 * 24 * 60 * minute;
const recentHistoryLimit = 10;
const pruneBatch = 64;
const maxBytes = 1024 * 1024;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uuid = (value) => typeof value === "string" && uuidPattern.test(value);
const now = (request) => request.now ?? Date.now();
const directory = (store) => join(dirname(store), `.${basename(store)}.dashboard`);
const trackedDirectory = (store) => join(store, "dashboard");
export const dashboardTrackingPolicy = (epoch) => ({ version: 1, epoch, trackEvidence: true });
const trackingFile = "tracking.json";
export const hasDashboardArchive = (store) => privateDirectory(archiveDirectory(store), false);
const invalid = () => { throw new Error("Invalid dashboard state"); };
const missing = { status: 404, body: { error: "project_unregistered" } };

function checkFile(fd) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) || stat.size > maxBytes) invalid();
  return stat;
}

// The listener retains this open file description across bounded workers.
// Each refresh gets a distinct description, including concurrent local calls.
export function openDashboardLock(store) {
  return openSync(`${directory(store)}.lock`,
    constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
}

export function tryDashboardLock(store, fd) {
  const stat = checkFile(fd);
  const lock = spawnSync("flock", ["-n", "-x", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 1000 });
  const current = lstatSync(`${directory(store)}.lock`);
  if (stat.dev !== current.dev || stat.ino !== current.ino || lock.error || lock.signal ||
      ![0, 1].includes(lock.status)) invalid();
  return lock.status === 0;
}

function producerAlive(store) {
  const fd = openSync(`${directory(store)}.lock`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return !tryDashboardLock(store, fd); }
  finally { closeSync(fd); }
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

function privateDirectory(dir, create) {
  let stat;
  try { stat = lstatSync(dir); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!create) return false;
    mkdirSync(dir, { mode: 0o700 });
    syncDirectory(dirname(dir));
    stat = lstatSync(dir);
  }
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) invalid();
  return true;
}

function read(dir, file) {
  let fd;
  try { fd = openSync(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    checkFile(fd);
    return JSON.parse(readFileSync(fd, "utf8")) ?? invalid();
  } finally { closeSync(fd); }
}

function trackingPolicy(dir) {
  if (!privateDirectory(dir, false)) return null;
  const policy = read(dir, trackingFile);
  if (!policy || policy.version !== 1 || !uuid(policy.epoch) || policy.trackEvidence !== true ||
      Object.keys(policy).length !== 3) invalid();
  return policy;
}

function archiveDirectory(store, epoch) {
  const dir = trackedDirectory(store);
  const policy = trackingPolicy(dir);
  return policy && policy.epoch === (epoch ?? readStoreEpoch(store)) ? dir : directory(store);
}

function replace(dir, file, value, canCommit) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > maxBytes) invalid();
  const temp = join(dir, `.${randomUUID()}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, text); fsyncSync(fd); }
    finally { closeSync(fd); }
    if (canCommit && !canCommit()) return false;
    renameSync(temp, join(dir, file));
    syncDirectory(dir);
    return true;
  } finally {
    try { unlinkSync(temp); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

// Renames append the prior slug to the verified, unique alias list. Its
// first element is therefore stable; portfolio identity ignores membership.
function resolveView(store, selector) {
  const projects = projectRecords(store);
  const epoch = readStoreEpoch(store);
  const project = selector == null ? null : resolveProjectId(projects, selector);
  if (project === undefined) return null;
  const members = project ? projects.filter(({ slug }) => slug === project) :
    [...projects].sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const scope = { project, projects: members.map(({ slug }) => slug) };
  const lineage = digest([epoch, project && (members[0].aliases?.[0] ?? project)]);
  const key = digest([lineage, members.map(({ slug, name }) => [slug, name])]);
  return { scope, projects, selector, lineage, key, dir: archiveDirectory(store, epoch), local: directory(store) };
}

function result(view, fields) {
  const body = { scope: view.scope, ...fields };
  if (Buffer.byteLength(JSON.stringify(body)) > maxBytes) return { status: 413, body: { error: "dashboard_too_large" } };
  return { status: 200, body, fingerprint: view.key,
    aliases: requestedProjectAliases(view.projects, view.selector, body.edition?.scope.project) };
}

function head(dir, lineage, local = dir) {
  if (!hash(lineage)) invalid();
  const entry = read(dir, `head-${lineage}.json`);
  if (entry !== null && (!uuid(entry.id) || !uuid(entry.runId) || !hash(entry.key) ||
      !Number.isSafeInteger(entry.publishedAt))) invalid();
  if (entry && local !== dir) {
    const stored = entry.retention;
    if (stored !== undefined && (!stored || Object.keys(stored).length !== 1 || !stored.links)) invalid();
    const runtime = read(local, `retention-${lineage}.json`);
    const active = runtime?.states?.[digest(entry)];
    if (stored || active) entry.retention = { pending: [], ...active, links: stored?.links ?? {} };
  }
  if (entry?.retention !== undefined) {
    const { links, pending } = entry.retention ?? {};
    if (!links || typeof links !== "object" || Array.isArray(links) || !Array.isArray(pending)) invalid();
    if (Object.hasOwn(entry.retention, "nextAt") && entry.retention.nextAt !== null &&
        !Number.isSafeInteger(entry.retention.nextAt)) invalid();
    for (const [from, edge] of Object.entries(links)) {
      if (!uuid(from) || !Array.isArray(edge) || edge.length !== 2 || !uuid(edge[0]) ||
          !(edge[1] === null || uuid(edge[1])) || from === edge[0] ||
          from === edge[1] || edge[0] === edge[1]) invalid();
    }
    const ids = new Set();
    for (const item of pending) {
      if (!Array.isArray(item) || item.length !== 2 || !uuid(item[0]) ||
          !Number.isSafeInteger(item[1]) || ids.has(item[0])) invalid();
      ids.add(item[0]);
    }
  }
  return entry;
}

function durableHead(entry) {
  const { retention, ...durable } = entry;
  if (retention && Object.keys(retention.links).length) durable.retention = { links: retention.links };
  return durable;
}

function replaceHead(dir, lineage, entry, local, canCommit) {
  const name = `head-${lineage}.json`;
  if (local === dir) return replace(dir, name, entry, canCommit);
  const durable = durableHead(entry);
  const next = digest(durable);
  const current = read(dir, name);
  const prior = current && digest(current);
  if (entry.retention) {
    const stateFile = `retention-${lineage}.json`;
    const old = read(local, stateFile)?.states?.[prior];
    const states = old && prior !== next ? { [prior]: old } : {};
    const { links, ...active } = entry.retention;
    states[next] = active;
    privateDirectory(local, true);
    // Keep both versions until the tracked head has switched. A crash
    // between writes cannot attach a deletion certificate to another head.
    if (!replace(local, stateFile, { states }, prior === next ? canCommit : undefined)) return false;
  }
  if (prior === next) return true;
  return replace(dir, name, durable, canCommit);
}

const publicationFile = "publication.json";

// Caller holds the canonical store lock. If a process died between writing
// a bundle and replacing its head, remove only the recorded, unlinked bundle.
// Nightly Git callers may use this while holding the same store lock.
export function recoverDashboardPublication(store) {
  const local = directory(store);
  if (!privateDirectory(local, false)) return;
  const journal = read(local, publicationFile);
  if (!journal) return;
  const dir = archiveDirectory(store);
  const { lineage, id, prior, epoch } = journal;
  if (dir === local || journal.version !== 1 || epoch !== readStoreEpoch(store) ||
      !hash(lineage) || !uuid(id) || !(prior === null || uuid(prior)) || prior === id) invalid();
  const entry = head(dir, lineage, local);
  const current = entry?.id ?? null;
  if (current !== id && current !== prior) invalid();
  const edition = readBundle(dir, lineage, id, current !== id);
  if (edition && edition.previousEditionId !== prior) invalid();
  if (current !== id && edition) unlinkSync(join(dir, editionFile(id)));
  syncDirectory(dir);
  unlinkSync(join(local, publicationFile));
  syncDirectory(local);
}

const editionFile = (id) => `edition-${id}.json`;

function readBundle(dir, lineage, id, allowMissing = false) {
  if (!uuid(id)) invalid();
  const saved = read(dir, editionFile(id));
  if (saved === null && allowMissing) return null;
  const edition = saved?.edition;
  if (saved?.lineage !== lineage || edition?.id !== id || !uuid(edition.runId) ||
      !(edition.previousEditionId === null || uuid(edition.previousEditionId)) ||
      !Number.isSafeInteger(edition.publishedAt) || Math.abs(edition.publishedAt) > 8.64e15 ||
      !(edition.scope?.project === null || typeof edition.scope?.project === "string") ||
      !Array.isArray(edition.scope.projects)) invalid();
  return edition;
}

function bundle(view, id) {
  const edition = readBundle(view.dir, view.lineage, id);
  if (view.scope.project === null ? edition.scope.project !== null :
    resolveProjectId(view.projects, edition.scope.project) !== view.scope.project) invalid();
  return edition;
}

function validateEdition({ document, evidence, scope, schemaVersion, rendererVersion, promptVersion }) {
  if (Buffer.byteLength(JSON.stringify(evidence)) > dashboardEvidenceBudget) invalid();
  if (document?.version === 2 && (schemaVersion !== 2 || rendererVersion !== 2 || promptVersion !== 3)) invalid();
  validateDashboardDocument(document, evidence, { requireRefs: true, capturedProjects: scope.projects });
}

// The operator reviews only committed replay chains, never loose bundles or
// runtime state. Validate the entire snapshot before it can enter Git.
export function dashboardMigrationImage(store) {
  const epoch = readStoreEpoch(store);
  const projects = projectRecords(store);
  const local = directory(store);
  const target = trackedDirectory(store);
  const policy = trackingPolicy(target);
  if (policy && policy.epoch !== epoch) invalid();
  privateDirectory(local, false);
  const dir = policy ? target : local;
  const files = new Map([[trackingFile, dashboardTrackingPolicy(epoch)]]);
  const names = privateDirectory(dir, false) ? readdirSync(dir).sort() : [];
  const heads = names.filter((name) => /^head-[a-f0-9]{64}\.json$/.test(name));
  for (const name of heads) {
    const lineage = name.slice(5, -5);
    const entry = head(dir, lineage, local);
    if (!entry) invalid();
    const seen = new Set();
    let linksSeen = 0;
    const skipped = new Set(Object.values(entry.retention?.links ?? {}).map(([id]) => id));
    if (entry.retention?.pending.length) validateDeletion(lineage, entry);
    if (entry.retention) savedScan(entry);
    for (let id = entry.id; id; ) {
      if (seen.has(id) || skipped.has(id)) invalid();
      seen.add(id);
      const edition = readBundle(dir, lineage, id);
      const slug = edition.scope.project;
      const registered = slug === null ? null : resolveProjectId(projects, slug);
      const member = projects.find(({ slug }) => slug === registered);
      if (digest([epoch, member?.aliases?.[0] ?? slug]) !== lineage ||
          (id === entry.id && (entry.runId !== edition.runId || entry.publishedAt !== edition.publishedAt))) invalid();
      validateEdition(edition);
      const file = editionFile(id);
      if (files.has(file)) invalid();
      files.set(file, { lineage, edition });
      if (entry.retention?.links[id]) linksSeen++;
      id = previous(entry, edition);
    }
    if (linksSeen !== Object.keys(entry.retention?.links ?? {}).length) invalid();
    files.set(name, durableHead(entry));
  }
  return { epoch, files, adopted: policy !== null };
}

// All parts are private until the directory rename. A killed process leaves
// the legacy archive intact and at most a Git-ignored staging directory.
export function installDashboardMigrationImage(store, image) {
  if (image.adopted) return;
  const target = trackedDirectory(store);
  if (privateDirectory(target, false)) invalid();
  const stage = mkdtempSync(join(dirname(store), `.${basename(store)}.dashboard-migrate-`));
  let installed = false;
  try {
    for (const [name, value] of image.files) replace(stage, name, value);
    syncDirectory(stage);
    renameSync(stage, target);
    installed = true;
    syncDirectory(store);
    syncDirectory(dirname(store));
  } finally {
    if (!installed) rmSync(stage, { recursive: true, force: true });
  }
}

function previous(entry, edition) {
  const link = entry.retention?.links[edition.id];
  if (!link) return edition.previousEditionId;
  if (link[0] !== edition.previousEditionId) invalid();
  return link[1];
}

function deletionSeal(lineage, { links, pending }, cutoff) {
  return digest([lineage, links, pending, cutoff]);
}

class RetentionWriteError extends Error {
  constructor(cause) {
    super("Dashboard retention could not write archive state", { cause });
  }
}

function retentionWrite(action) {
  try { return action(); }
  catch (error) {
    if (typeof error?.code === "string") throw new RetentionWriteError(error);
    throw error;
  }
}

function validateDeletion(lineage, entry) {
  const { pending, links, deletion } = entry.retention;
  if (!Number.isSafeInteger(deletion?.cutoff) || !pending.length || pending.length > pruneBatch ||
      deletion.seal !== deletionSeal(lineage, entry.retention, deletion.cutoff)) invalid();
  const boundaries = new Set([entry.id, ...Object.keys(links), ...Object.values(links).map((edge) => edge[1])]);
  for (const [id, publishedAt] of pending) {
    if (boundaries.has(id) || publishedAt >= deletion.cutoff) invalid();
  }
}

function drainExpired(dir, lineage, entry, local) {
  validateDeletion(lineage, entry);
  const files = [];
  for (const [id, publishedAt] of entry.retention.pending) {
    const edition = readBundle(dir, lineage, id, true);
    if (edition && edition.publishedAt !== publishedAt) invalid();
    if (edition) files.push(editionFile(id));
  }
  // If the previous worker died after rename, the boundary may be visible
  // but not durable yet. Sync it even when every pending file is already gone.
  retentionWrite(() => {
    syncDirectory(dir);
    for (const file of files) unlinkSync(join(dir, file));
    syncDirectory(dir);
  });
  entry.retention.pending = [];
  delete entry.retention.deletion;
  retentionWrite(() => replaceHead(dir, lineage, entry, local));
  return files.length;
}

function startScan(entry, time) {
  return { phase: "verify", cutoff: time - archiveLifetime, cursor: entry.id,
    root: [entry.id, entry.runId, entry.publishedAt], appendedDueAt: null,
    checkpoint: entry.id, span: 0, power: 1, linksSeen: 0 };
}

function scanSeal(entry, state) {
  return digest([entry.id, entry.retention.links, state]);
}

function savedScan(entry) {
  if (entry.retention.scan === undefined) return null;
  const { state, seal } = entry.retention.scan ?? {};
  if (!state || seal !== scanSeal(entry, state) || !["verify", "prune"].includes(state.phase) ||
      !uuid(state.cursor) || !Number.isSafeInteger(state.cutoff) ||
      !Array.isArray(state.root) || state.root.length !== 3 || !uuid(state.root[0]) ||
      !uuid(state.root[1]) || !Number.isSafeInteger(state.root[2]) ||
      !(state.appendedDueAt === null || Number.isSafeInteger(state.appendedDueAt))) invalid();
  return state;
}

function verifyBatch(dir, lineage, entry, scan) {
  const { links } = entry.retention;
  const skipped = new Set(Object.values(links).map((edge) => edge[0]));
  const [rootId, rootRun, rootTime] = scan.root;
  for (let count = 0; scan.cursor && count < pruneBatch; count++) {
    const edition = readBundle(dir, lineage, scan.cursor);
    if (skipped.has(edition.id) || (edition.id === rootId &&
        (edition.runId !== rootRun || edition.publishedAt !== rootTime))) invalid();
    if (links[edition.id]) scan.linksSeen++;
    scan.cursor = previous(entry, edition);
    // Brent's cycle detection can be resumed with constant-sized state.
    if (scan.cursor === scan.checkpoint) invalid();
    if (++scan.span === scan.power) {
      scan.checkpoint = scan.cursor;
      scan.power *= 2;
      scan.span = 0;
    }
  }
  if (scan.cursor) return scan;
  if (scan.linksSeen !== Object.keys(links).length) invalid();
  const { root, cutoff, appendedDueAt } = scan;
  return { phase: "prune", root, cutoff, appendedDueAt, cursor: rootId, anchor: null, nextAt: null };
}

function collectExpired(dir, lineage, entry, scan) {
  const { links, pending } = entry.retention;
  let anchor;
  if (scan.anchor) {
    anchor = readBundle(dir, lineage, scan.anchor);
    if (previous(entry, anchor) !== scan.cursor) invalid();
  }
  const seen = new Set();
  for (let count = 0; scan.cursor && count < pruneBatch; count++) {
    const edition = readBundle(dir, lineage, scan.cursor);
    if (seen.has(edition.id) || edition.id === scan.anchor) invalid();
    seen.add(edition.id);
    scan.cursor = previous(entry, edition);
    if (anchor && edition.publishedAt < scan.cutoff) {
      if (!anchor.previousEditionId) invalid();
      delete links[edition.id];
      links[anchor.id] = [anchor.previousEditionId, scan.cursor];
      pending.push([edition.id, edition.publishedAt]);
    } else {
      if (anchor) {
        const due = edition.publishedAt + archiveLifetime + 1;
        scan.nextAt = Math.min(scan.nextAt ?? Infinity, due);
      }
      anchor = edition;
    }
  }
  scan.anchor = anchor?.id ?? null;
}

function pruneLineage(dir, lineage, entry, time, force = false, local = dir) {
  const retention = entry.retention ??= { links: {}, pending: [] };
  let removed = retention.pending.length ? drainExpired(dir, lineage, entry, local) : 0;
  if (retention.deletion !== undefined) invalid();
  if (!force && !retention.scan && Object.hasOwn(retention, "nextAt") &&
      (retention.nextAt === null || time < retention.nextAt)) {
    return { removed, nextAt: retention.nextAt, incomplete: false };
  }
  let scan = savedScan(entry);
  if (!scan || scan.cutoff > time - archiveLifetime) scan = startScan(entry, time);
  if (scan.phase === "verify") scan = verifyBatch(dir, lineage, entry, scan);
  if (scan.phase === "prune") collectExpired(dir, lineage, entry, scan);
  const nextAt = Math.min(scan.nextAt ?? Infinity, scan.appendedDueAt ?? Infinity);
  const incomplete = scan.cursor !== null || nextAt <= time;
  if (scan.cursor) retention.scan = { state: scan, seal: scanSeal(entry, scan) };
  else {
    delete retention.scan;
    retention.nextAt = Number.isFinite(nextAt) ? nextAt : null;
  }
  if (retention.pending.length) {
    retention.deletion = { cutoff: scan.cutoff, seal: deletionSeal(lineage, retention, scan.cutoff) };
  }
  // Publish the verified cursor, new links and the certified deletion batch
  // together. Unlinking is retryable and never advances the cursor itself.
  retentionWrite(() => replaceHead(dir, lineage, entry, local));
  if (retention.pending.length) removed += drainExpired(dir, lineage, entry, local);
  return { removed, nextAt: retention.nextAt ?? null, incomplete };
}

function pruneArchive(store, request) {
  return withStoreLockTimeout(store, () => {
    recoverDashboardPublication(store);
    const dir = archiveDirectory(store);
    if (!privateDirectory(dir, false)) return {};
    const local = directory(store);
    const lineages = readdirSync(dir).filter((file) => /^head-[a-f0-9]{64}\.json$/.test(file))
      .map((file) => file.slice(5, -5)).sort();
    if (!lineages.length) return {};
    // Persist round-robin position for standalone passes too. Advance it
    // before touching the lineage so damage does not starve its neighbors.
    const hasCursor = Object.hasOwn(request, "after");
    const state = hasCursor ? (request.after === null ? null : { after: request.after }) :
      read(local, "retention-cursor.json");
    if (state !== null && !hash(state.after)) invalid();
    const next = lineages.find((id) => state === null || id > state.after);
    if (hasCursor && !next) return {};
    const lineage = next ?? lineages[0];
    const more = lineage !== lineages.at(-1);
    if (!hasCursor) {
      privateDirectory(local, true);
      replace(local, "retention-cursor.json", { after: lineage });
    }
    try {
      const entry = head(dir, lineage, local);
      return { more, lineage, ...(entry ? pruneLineage(dir, lineage, entry, now(request), !hasCursor, local) : {}) };
    } catch (error) {
      if (!request.reportFailures) throw error instanceof RetentionWriteError ? error.cause : error;
      return { more, lineage, failed: true };
    }
  }, 1);
}

function* committedEditions(view, entry) {
  const seen = new Set();
  for (let id = entry?.id; id; ) {
    if (seen.has(id)) invalid();
    seen.add(id);
    const edition = bundle(view, id);
    if (id === entry.id && (edition.runId !== entry.runId || edition.publishedAt !== entry.publishedAt)) invalid();
    const next = previous(entry, edition);
    if (seen.has(next)) invalid();
    yield edition;
    id = next;
  }
}

function replay(view, operation, input, entry, time) {
  const recent = operation === "history" && input.date === undefined;
  const cutoff = time - archiveLifetime;
  const editions = [];
  for (const edition of committedEditions(view, entry)) {
    const { id } = edition;
    if (recent) {
      // The retained head can be older than the window, and commit order
      // need not match timestamp order if the clock moves backward.
      if (edition.publishedAt >= cutoff && edition.publishedAt <= time) {
        editions.push({ id, publishedAt: edition.publishedAt });
        editions.sort((a, b) => b.publishedAt - a.publishedAt);
        if (editions.length > recentHistoryLimit) editions.pop();
      }
    } else if (id === entry.id || edition.publishedAt >= cutoff) {
      // Keep the retained head available to dated lookup and exact replay.
      if (id === input.editionId) {
        validateEdition(edition);
        return result(view, { edition });
      }
      if (input.date && new Date(edition.publishedAt).toISOString().slice(0, 10) === input.date) {
        editions.push({ id, publishedAt: edition.publishedAt });
      }
    }
  }
  return operation === "history" ? result(view, { editions }) : { status: 404, body: { error: "edition_unavailable" } };
}

function historyExcerpt(view, request, entry, time, deadline) {
  const list = request.tool === "wick_dashboard_history";
  const prior = request.tool === "wick_dashboard_prior_edition";
  const id = prior ? entry?.id : request.params.editionId;
  const projects = new Set(view.scope.projects);
  const editions = [];
  const expires = (edition) => edition.id === entry.id ? Infinity : edition.publishedAt + archiveLifetime + 1;
  if (!list && !id) return {};
  for (const edition of committedEditions(view, entry)) {
    if (now(request) >= deadline) return {};
    if (!list && edition.id !== id) continue;
    const exactScope = edition.scope.project === view.scope.project &&
      edition.scope.projects.length === projects.size && new Set(edition.scope.projects).size === projects.size &&
      edition.scope.projects.every((project) => projects.has(project));
    const eligible = exactScope && time < expires(edition);
    if (!list) {
      if (!eligible) return {};
      validateEdition(edition);
      return { answer: dashboardHistoryContext(edition), expiresAt: expires(edition) };
    }
    if (eligible && (edition.id === entry.id || edition.publishedAt <= time)) {
      editions.push({ id: edition.id, publishedAt: edition.publishedAt });
      editions.sort((a, b) => b.publishedAt - a.publishedAt);
      if (editions.length > recentHistoryLimit) editions.pop();
    }
  }
  return list ? { answer: dashboardHistoryContext(editions), expiresAt: Math.min(Infinity, ...editions.map(expires)) } : {};
}

function loadState(dir) {
  const state = read(dir, "runs.json") ??
    { version: 1, lastStart: null, cooldownUntil: 0, active: null, cleanup: null, completed: [] };
  if (state.version !== 1 || !Array.isArray(state.completed) ||
      !(state.lastStart === null || Number.isSafeInteger(state.lastStart)) ||
      !Number.isSafeInteger(state.cooldownUntil) || !(state.cleanup === null || uuid(state.cleanup)) ||
      (state.cleanup && state.active) ||
      (state.cleanupBinding !== undefined && (!uuid(state.cleanupBinding) || !state.cleanup))) invalid();
  for (const record of state.active === null ? state.completed : [...state.completed, state.active]) {
    if (!uuid(record?.id) || !Number.isSafeInteger(record.deadline) || !hash(record.lineage) ||
        !hash(record.key) || !Array.isArray(record.requests) || record.requests.length > 256 ||
        !["open", "manual"].includes(record.trigger) ||
        (record.binding != null && !uuid(record.binding))) invalid();
    if (record !== state.active && (!Number.isSafeInteger(record.finishedAt) ||
        !["failed", "stale", "published"].includes(record.outcome?.status) ||
        (record.outcome.status === "published" && !uuid(record.outcome.editionId)))) invalid();
  }
  return state;
}

// Called only while owning the shared producer slot. A previous Dashboard
// producer may have died before it could close its bound guard.
export function dashboardNeedsRecovery(store) {
  const local = directory(store);
  if (!privateDirectory(local, false)) return false;
  const { active, cleanup } = loadState(local);
  return !!cleanup || !!(active && active.binding !== null);
}

function complete(state, status, time, { editionId, fence = false } = {}) {
  const record = state.active;
  state.active = null;
  // An explicit null means the pre-open callback never committed. A record
  // without that field predates guard binding and cannot prove cleanup.
  if (fence && record.binding !== null) {
    state.cleanup = record.id;
    state.cleanupBinding = record.binding;
  }
  const finishedAt = Math.min(time, record.deadline);
  if (status === "failed") state.cooldownUntil = finishedAt + 5 * minute;
  if (status === "published") state.cooldownUntil = 0;
  if (time < finishedAt + 10 * minute) {
    state.completed.push({ ...record, finishedAt, outcome: { status, editionId } });
  }
}

// A synced head is the commit point, not runs.json. Re-sync before reporting
// success if a producer died between replacing the head and recording success.
function reconcile(dir, state, current, view, admitting, time, local) {
  const record = state.active;
  if (record && (admitting || record.lineage === view?.lineage)) {
    const entry = record.lineage === view?.lineage ? current : head(dir, record.lineage, local);
    if (entry?.runId === record.id) {
      syncDirectory(dir);
      complete(state, "published", entry.publishedAt, { editionId: entry.id });
    }
  }
  state.completed = state.completed.filter(({ finishedAt }) => time < finishedAt + 10 * minute);
}

const publicRun = ({ id, deadline }) => ({ id, deadline });

function liveRead(store, operation, view, request, state, current, time) {
  const { requestId, runId } = request.input;
  const active = state.active;
  const run = active?.key === view.key && time < active.deadline && producerAlive(store) ? publicRun(active) : null;
  const matches = (record) => record.lineage === view.lineage &&
    (runId ? record.id === runId : record.requests.includes(requestId));
  let outcome = null;
  if (runId || requestId) {
    const record = active && time < active.deadline + 10 * minute && matches(active) ? active :
      state.completed.find((candidate) => matches(candidate) && (runId || candidate.key === view.key));
    if (!record) outcome = { status: "unknown" };
    else if (record.key !== view.key) outcome = { status: "stale" };
    else if (record === active) outcome = run ? { status: "pending", run } : { status: "failed" };
    else outcome = record.outcome;
  }
  if (operation === "wait") return result(view, outcome.status === "pending" ? { status: "pending" } : outcome);
  const edition = current?.key === view.key ? bundle(view, current.id) : null;
  if (edition) validateEdition(edition);
  return result(view, { edition, run, outcome, available: request.enabled });
}

function admit(store, view, request, state, current, time) {
  const { trigger, requestId } = request.input;
  const latest = current?.key === view.key ? current : null;
  const reply = (status, run = null, retryAt) =>
    result(view, { status, run, latestEditionId: latest?.id ?? null, ...(retryAt === undefined ? {} : { retryAt }) });
  const owns = request.enabled && tryDashboardLock(store, 5);
  // Retire an abandoned run even when this request won't generate anything.
  // The host fence outlives request retention and the service-issued deadline.
  if (owns && state.active) {
    complete(state, "failed", time, { fence: true });
    replace(view.local, "runs.json", state);
  }
  if (owns && state.cleanup) {
    if (!state.cleanupBinding) return reply("deferred");
    if (request.confirmed?.runId !== state.cleanup || request.confirmed.binding !== state.cleanupBinding) {
      return { ...reply("deferred"), cleanup: { runId: state.cleanup, binding: state.cleanupBinding } };
    }
    state.cleanup = null;
    delete state.cleanupBinding;
    replace(view.local, "runs.json", state);
  }
  if (!view.scope.projects.length) return reply("empty");
  // A late duplicate of a completed request must never be rebound to a
  // different active run, even when both target the same scope.
  const prior = state.completed.find((record) => record.key === view.key && record.requests.includes(requestId));
  if (prior) return prior.outcome.status === "published" ? reply("fresh") : reply("deferred");
  const active = state.active;
  if (active && !owns && time < active.deadline && producerAlive(store)) {
    if (active.key !== view.key) return reply("busy", null, active.deadline);
    if (!active.requests.includes(requestId)) {
      if (active.requests.length >= 256) return reply("busy", null, active.deadline);
      active.requests.push(requestId);
      replace(view.local, "runs.json", state);
    }
    return reply("joined", publicRun(active));
  }
  if (trigger === "open" && latest && time < latest.publishedAt + request.freshnessMs) return reply("fresh");
  if (!request.enabled) return reply("deferred");
  if (!owns) return reply("busy");
  // The slot is released on process death. A possibly live magazine guard
  // still fences new opens, including when this daemon is read-only for it.
  const magazine = join(dirname(store), `.${basename(store)}.magazine`);
  if (privateDirectory(magazine, false) && read(magazine, "guard.json")) return reply("deferred");
  const retryAt = Math.max(state.lastStart === null ? 0 : state.lastStart + minute,
    trigger === "open" ? state.cooldownUntil : 0);
  if (time < retryAt) return reply("deferred", null, retryAt);
  const record = { id: randomUUID(), deadline: time + 5 * minute, key: view.key, lineage: view.lineage,
    trigger, selector: view.selector ?? null, requests: [requestId], binding: null };
  const answer = reply("started", publicRun(record));
  // Ensure a maximum-size edition and its surrounding latest envelope fit.
  if (Buffer.byteLength(JSON.stringify(view.scope)) * 2 + 2 * 64 * 1024 + 4096 > maxBytes) {
    return { status: 413, body: { error: "dashboard_too_large" } };
  }
  // Settings saves take this same lock. Only the new producer needs the model;
  // keep it in the worker envelope, not the public refresh body.
  const model = effectiveWickModel(store, request.fallbackModel);
  state.lastStart = time;
  state.active = record;
  replace(view.local, "runs.json", state);
  return { ...answer, model };
}

function publicationHead(lineage, edition, key, current) {
  const next = { id: edition.id, runId: edition.runId, key, publishedAt: edition.publishedAt };
  if (!current?.retention) return next;
  const retention = next.retention = { ...current.retention };
  if (retention.pending.length) validateDeletion(lineage, current);
  else if (retention.deletion !== undefined) invalid();
  const due = current.publishedAt + archiveLifetime + 1;
  const scan = savedScan(current);
  if (scan) {
    // The append adds no retention links and cannot change the verified
    // suffix. Keep the scan rooted at the old head and schedule the prepended
    // range for a later pass, including the just-superseded head.
    const state = { ...scan, appendedDueAt: Math.min(scan.appendedDueAt ?? Infinity, due) };
    retention.scan = { state, seal: scanSeal(next, state) };
  } else if (Object.hasOwn(retention, "nextAt")) {
    retention.nextAt = Math.min(retention.nextAt ?? Infinity, due);
  }
  return next;
}

function finish(store, view, request, state, current) {
  const { active } = state;
  const time = now(request);
  const { capturedAt, evidence, document, model, usage, publicationVersion = 1 } = request;
  let status = view?.key !== active.key ? "stale" : "failed";
  let editionId;
  if (status !== "stale" && document?.version === publicationVersion &&
      !request.cleanup && capturedAt <= time && time < active.deadline) {
    const edition = {
      id: randomUUID(), runId: active.id, previousEditionId: current?.id ?? null,
      scope: view.scope, selector: active.selector, capturedAt, publishedAt: time,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, trigger: active.trigger,
      schemaVersion: publicationVersion, rendererVersion: publicationVersion, promptVersion: publicationVersion === 2 ? 3 : 2,
      model, durationMs: time - capturedAt,
      usage, evidence, document,
    };
    validateEdition(edition);
    const next = publicationHead(view.lineage, edition, active.key, current);
    if (view.local !== view.dir) {
      replace(view.local, publicationFile, {
        version: 1, epoch: readStoreEpoch(store), lineage: view.lineage,
        id: edition.id, prior: edition.previousEditionId,
      });
    }
    replace(view.dir, editionFile(edition.id), { lineage: view.lineage, edition });
    // The temporary head's fsync can consume the remaining lease. Gate the
    // rename itself; an unlinked bundle is never part of replay history.
    const committed = replaceHead(view.dir, view.lineage, next, view.local, () => now(request) < active.deadline);
    if (committed) {
      editionId = edition.id;
      status = "published";
    }
    if (view.local !== view.dir) recoverDashboardPublication(store);
  }
  complete(state, status, status === "published" ? time : now(request), { editionId, fence: request.cleanup });
  replace(directory(store), "runs.json", state);
  return { status, editionId, retentionDueAt: editionId && current ? current.publishedAt + archiveLifetime + 1 : null };
}

function replayHead(view, current, time) {
  if (!current) return null;
  try {
    pruneLineage(view.dir, view.lineage, current, time, false, view.local);
  } catch (error) {
    if (!(error instanceof RetentionWriteError)) throw error;
    // A failed replace may already have renamed the head, and failed
    // cleanup may have unlinked part of its batch. Use only the on-disk
    // boundary, not the in-memory draft. Replay applies the age rule itself.
    current = head(view.dir, view.lineage, view.local) ?? invalid();
  }
  // Replay must not expose a head left visible by an interrupted publication
  // until the directory sync succeeds, even when cleanup failed.
  syncDirectory(view.dir);
  return current;
}

function investigateHistory(store, request, { view, current, time, deadline }) {
  // As in public replay, walk the immutable chain outside the store lock.
  // On return, recheck both the committed boundary and the live run.
  for (let attempt = 0; attempt < 2; attempt++) {
    let result;
    let failure;
    try { result = historyExcerpt(view, request, current, time, deadline); }
    catch (error) { failure = error; }
    const recheck = withStoreLockTimeout(store, () => {
      const freshView = resolveView(store, request.input.project);
      const { active } = loadState(directory(store));
      const time = now(request);
      if (freshView?.key !== view.key || active?.id !== request.runId || active.key !== view.key ||
          time >= active.deadline) return null;
      const headNow = head(view.dir, view.lineage, view.local);
      const changed = headNow?.id !== current?.id ||
        JSON.stringify(headNow?.retention?.links) !== JSON.stringify(current?.retention?.links);
      if (changed && headNow) syncDirectory(view.dir);
      return { current: headNow, time, changed };
    }, 1);
    if (!recheck) return { status: "stale" };
    if (!recheck.changed && !(recheck.time >= result?.expiresAt)) {
      if (failure) throw failure;
      return result.answer ?? {};
    }
    ({ current, time } = recheck);
  }
  return { status: "stale" };
}

// All live state transitions are serialized by the canonical store lock.
// No worker waits for a producer or for inference while holding that lock.
export function dashboardOperation(store, operation, request) {
  if (operation === "prune") {
    return pruneArchive(store, request);
  }
  const archive = operation === "history" || operation === "edition";
  const internal = ["capture", "bind", "finish", "investigate"].includes(operation);
  const response = withStoreLockTimeout(store, () => {
    recoverDashboardPublication(store);
    const view = resolveView(store, request.input.project);
    if (!view && !internal) return missing;
    const local = directory(store);
    const localExists = privateDirectory(local, operation === "refresh" && request.enabled);
    const current = view && (view.dir !== local || localExists) ? head(view.dir, view.lineage, local) : null;
    const time = now(request);
    if (archive) {
      // Replay depends only on the immutable chain, not the admission ledger.
      return { view, current: replayHead(view, current, time), time };
    }
    const state = loadState(local);
    reconcile(view?.dir ?? archiveDirectory(store), state, current, view, operation === "refresh", time, local);
    if (internal) {
      if (state.active?.id !== request.runId || !tryDashboardLock(store, 5)) return { status: "stale" };
      if (operation === "finish") return finish(store, view, request, state, current);
      if (view?.key !== state.active.key || time >= state.active.deadline) return { status: "stale" };
      if (operation === "investigate") {
        if (isDashboardHistoryTool(request.tool, request.publicationVersion)) {
          return { history: true, view, current: replayHead(view, current, time), time, deadline: state.active.deadline };
        }
        return investigateLocked(store, view, request, () => {
          if (current?.key !== view.key) return null;
          const prior = bundle(view, current.id);
          validateEdition(prior);
          return prior;
        });
      }
      if (operation === "bind") {
        if (state.active.binding !== null || !uuid(request.binding)) invalid();
        state.active.binding = request.binding;
        const committed = replace(local, "runs.json", state, () => now(request) < state.active.deadline);
        return { status: committed ? "bound" : "stale" };
      }
      // Reserve half the archive evidence budget for live investigation.
      return {
        capturedAt: time,
        evidence: captureDashboardEvidence(store, view.projects, view.scope, dashboardEvidenceBudget / 2, {
          publicationVersion: request.publicationVersion,
        }),
      };
    }
    if (operation === "refresh") return admit(store, view, request, state, current, time);
    return liveRead(store, operation, view, request, state, current, time);
  }, operation === "wait" ? 1 : 3);
  if (response.history) return investigateHistory(store, request, response);
  if (response.checkout) {
    // Filesystem walks and Git must not hold the canonical store lock. Fence
    // results again after I/O, including changes to the registered checkout.
    const answer = investigateCheckout(store, response, request);
    return withStoreLockTimeout(store, () => {
      const view = resolveView(store, request.input.project);
      const record = view?.projects.find(({ slug }) => slug === request.params.project);
      const { active } = loadState(directory(store));
      if (active?.id !== request.runId || active.key !== view?.key || now(request) >= active.deadline ||
          record?.common !== response.checkout.common || record.github !== response.checkout.github) return { status: "stale" };
      return answer;
    }, 1);
  }
  if (!archive || !response.view) return response;
  // Don't hold up issue writes during a replay walk. A concurrent retention
  // commit can make the snapshot obsolete, including a bundle it referenced.
  let { current } = response;
  for (let attempt = 0; attempt < 2; attempt++) {
    let answer;
    let failure;
    try { answer = replay(response.view, operation, request.input, current, response.time); }
    catch (error) { failure = error; }
    const recheck = withStoreLockTimeout(store, () => {
      if (resolveView(store, request.input.project)?.key !== response.view.key) return missing;
      const latest = head(response.view.dir, response.view.lineage, response.view.local);
      const changed = JSON.stringify(latest?.retention?.links) !== JSON.stringify(current?.retention?.links);
      if (changed && latest) syncDirectory(response.view.dir);
      return { latest, changed };
    }, 3);
    if (recheck === missing) return missing;
    if (!recheck.changed) {
      if (failure) throw failure;
      return answer;
    }
    current = recheck.latest;
  }
  invalid();
}
