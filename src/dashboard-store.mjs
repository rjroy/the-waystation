import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { validateDashboardDocument } from "./dashboard-document.mjs";
import { captureDashboardEvidence, dashboardEvidenceBudget } from "./dashboard-evidence.mjs";
import { investigateCheckout, investigateLocked } from "./dashboard-investigation.mjs";
import { uuidPattern } from "./knowledge-transaction.mjs";
import { requestedProjectAliases, resolveProjectId } from "./project-records.mjs";
import { readStoreEpoch, withStoreLockTimeout } from "./store-init.mjs";
import { projectRecords } from "./work-query.mjs";

const minute = 60_000;
const maxBytes = 1024 * 1024;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uuid = (value) => typeof value === "string" && uuidPattern.test(value);
const now = (request) => request.now ?? Date.now();
const directory = (store) => join(dirname(store), `.${basename(store)}.dashboard`);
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

function tryProducer(store, fd) {
  const stat = checkFile(fd);
  const lock = spawnSync("flock", ["-n", "-x", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 1000 });
  const current = lstatSync(`${directory(store)}.lock`);
  if (stat.dev !== current.dev || stat.ino !== current.ino || lock.error || lock.signal ||
      ![0, 1].includes(lock.status)) invalid();
  return lock.status === 0;
}

function producerAlive(store) {
  const fd = openSync(`${directory(store)}.lock`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return !tryProducer(store, fd); }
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
  return { scope, projects, selector, lineage, key, dir: directory(store) };
}

function result(view, fields) {
  const body = { scope: view.scope, ...fields };
  if (Buffer.byteLength(JSON.stringify(body)) > maxBytes) return { status: 413, body: { error: "dashboard_too_large" } };
  return { status: 200, body, fingerprint: view.key,
    aliases: requestedProjectAliases(view.projects, view.selector, body.edition?.scope.project) };
}

function head(dir, lineage) {
  if (!hash(lineage)) invalid();
  const entry = read(dir, `head-${lineage}.json`);
  if (entry !== null && (!uuid(entry.id) || !uuid(entry.runId) || !hash(entry.key) ||
      !Number.isSafeInteger(entry.publishedAt))) invalid();
  return entry;
}

function bundle(view, id) {
  if (!uuid(id)) invalid();
  const saved = read(view.dir, `edition-${id}.json`);
  const edition = saved?.edition;
  if (saved?.lineage !== view.lineage || edition?.id !== id || !uuid(edition.runId) ||
      !(edition.previousEditionId === null || uuid(edition.previousEditionId)) ||
      !Number.isSafeInteger(edition.publishedAt) ||
      (view.scope.project === null ? edition.scope.project !== null :
        resolveProjectId(view.projects, edition.scope.project) !== view.scope.project)) invalid();
  return edition;
}

function validateEdition({ document, evidence, scope }) {
  if (Buffer.byteLength(JSON.stringify(evidence)) > dashboardEvidenceBudget) invalid();
  validateDashboardDocument(document, evidence, { requireRefs: true, capturedProjects: scope.projects });
}

function replay(view, input, entry) {
  const editions = [];
  const seen = new Set();
  for (let id = entry?.id; id; ) {
    if (seen.has(id)) invalid();
    seen.add(id);
    const edition = bundle(view, id);
    if (id === input.editionId) {
      validateEdition(edition);
      return result(view, { edition });
    }
    if (input.date && new Date(edition.publishedAt).toISOString().slice(0, 10) === input.date) {
      editions.push({ id, publishedAt: edition.publishedAt });
    }
    id = edition.previousEditionId;
  }
  return input.date ? result(view, { editions }) : { status: 404, body: { error: "edition_unavailable" } };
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
function reconcile(dir, state, current, view, admitting, time) {
  const record = state.active;
  if (record && (admitting || record.lineage === view?.lineage)) {
    const entry = record.lineage === view?.lineage ? current : head(dir, record.lineage);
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
  const owns = request.enabled && tryProducer(store, 5);
  // Retire an abandoned run even when this request won't generate anything.
  // The host fence outlives request retention and the service-issued deadline.
  if (owns && state.active) {
    complete(state, "failed", time, { fence: true });
    replace(view.dir, "runs.json", state);
  }
  if (owns && state.cleanup) {
    if (!state.cleanupBinding) return reply("deferred");
    if (request.confirmed?.runId !== state.cleanup || request.confirmed.binding !== state.cleanupBinding) {
      return { ...reply("deferred"), cleanup: { runId: state.cleanup, binding: state.cleanupBinding } };
    }
    state.cleanup = null;
    delete state.cleanupBinding;
    replace(view.dir, "runs.json", state);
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
      replace(view.dir, "runs.json", state);
    }
    return reply("joined", publicRun(active));
  }
  if (trigger === "open" && latest && time < latest.publishedAt + request.freshnessMs) return reply("fresh");
  if (!request.enabled) return reply("deferred");
  if (!owns) return reply("busy");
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
  state.lastStart = time;
  state.active = record;
  replace(view.dir, "runs.json", state);
  return answer;
}

function finish(store, view, request, state, current) {
  const { active } = state;
  const time = now(request);
  const { capturedAt, evidence, document, model, usage } = request;
  let status = view?.key !== active.key ? "stale" : "failed";
  let editionId;
  if (status !== "stale" && document && !request.cleanup && capturedAt <= time && time < active.deadline) {
    validateEdition({ document, evidence, scope: view.scope });
    const edition = {
      id: randomUUID(), runId: active.id, previousEditionId: current?.id ?? null,
      scope: view.scope, selector: active.selector, capturedAt, publishedAt: time,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, trigger: active.trigger,
      schemaVersion: 1, rendererVersion: 1, promptVersion: 2, model, durationMs: time - capturedAt,
      usage, evidence, document,
    };
    replace(view.dir, `edition-${edition.id}.json`, { lineage: view.lineage, edition });
    // The temporary head's fsync can consume the remaining lease. Gate the
    // rename itself; an unlinked bundle is never part of replay history.
    const committed = replace(view.dir, `head-${view.lineage}.json`,
      { id: edition.id, runId: active.id, key: active.key, publishedAt: time },
      () => now(request) < active.deadline);
    if (committed) {
      editionId = edition.id;
      status = "published";
    }
  }
  complete(state, status, status === "published" ? time : now(request), { editionId, fence: request.cleanup });
  replace(directory(store), "runs.json", state);
  return { status, editionId };
}

// All live state transitions are serialized by the canonical store lock.
// No worker waits for a producer or for inference while holding that lock.
export function dashboardOperation(store, operation, request) {
  const archive = operation === "history" || operation === "edition";
  const internal = ["capture", "bind", "finish", "investigate"].includes(operation);
  const response = withStoreLockTimeout(store, () => {
    const view = resolveView(store, request.input.project);
    if (!view && !internal) return missing;
    const dir = directory(store);
    const exists = privateDirectory(dir, operation === "refresh" && request.enabled);
    const current = exists && view ? head(dir, view.lineage) : null;
    const time = now(request);
    if (archive) {
      // Replay depends only on the immutable chain, not the admission ledger.
      if (current) syncDirectory(dir);
      return { view, current };
    }
    const state = loadState(dir);
    reconcile(dir, state, current, view, operation === "refresh", time);
    if (internal) {
      if (state.active?.id !== request.runId || !tryProducer(store, 5)) return { status: "stale" };
      if (operation === "finish") return finish(store, view, request, state, current);
      if (view?.key !== state.active.key || time >= state.active.deadline) return { status: "stale" };
      if (operation === "investigate") {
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
        const committed = replace(dir, "runs.json", state, () => now(request) < state.active.deadline);
        return { status: committed ? "bound" : "stale" };
      }
      // Reserve half the archive evidence budget for live investigation.
      return { capturedAt: time, evidence: captureDashboardEvidence(store, view.projects, view.scope, dashboardEvidenceBudget / 2) };
    }
    if (operation === "refresh") return admit(store, view, request, state, current, time);
    return liveRead(store, operation, view, request, state, current, time);
  }, operation === "wait" ? 1 : 3);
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
  // Bundles are immutable. Don't hold up issue writes during a history walk.
  const answer = replay(response.view, request.input, response.current);
  return withStoreLockTimeout(store, () =>
    resolveView(store, request.input.project)?.key === response.view.key ? answer : missing, 3);
}
