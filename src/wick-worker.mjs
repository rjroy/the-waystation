import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { readStoreEpoch } from "./store-init.mjs";
import { projectRecords, readIssueRecordLocked, readIssues } from "./work-query.mjs";
import { resolveIssueId } from "./project-records.mjs";
import { workIssueDetail } from "./work-view.mjs";

const intervalDefault = 15_000;
const runTimeoutMs = 5 * 60_000;
const maxAnswerBytes = 64 * 1024;
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isText = (text) => typeof text === "string" && text.trim() !== "" && Buffer.byteLength(text) <= maxAnswerBytes &&
  Buffer.from(text).toString("utf8") === text;

export const defaultWickModel = "openai/gpt-6.2-sol#medium";

export function wickOptions(options, resolveCheckout) {
  if (options === undefined) return null;
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some((key) => !["run", "resolveCheckout", "intervalMs", "model"].includes(key))) {
    throw new Error("Invalid Wick configuration");
  }
  const { run, resolveCheckout: checkout = resolveCheckout, intervalMs = intervalDefault, model = defaultWickModel } = options;
  if (typeof run !== "function" || typeof checkout !== "function" || !Number.isSafeInteger(intervalMs) ||
      intervalMs < 1 || intervalMs > 2_147_483_647 ||
      typeof model !== "string" || model.length > 256 ||
      !/^[a-z0-9_.-]+\/[a-z0-9_.:/-]+(?:#[a-z0-9_.-]+)?$/i.test(model)) {
    throw new Error("Invalid Wick configuration; expected a runner and a provider/model[#variant]");
  }
  return { run, checkout, intervalMs, model };
}

// Keep recommendations out of the canonical data directory, which the
// Waystation backup command stages into Git in its entirety.
const statePath = (store) => join(dirname(store), `.${basename(store)}.wick`);

function stateDir(store) {
  const dir = statePath(store);
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error("Invalid Wick state directory");
    }
    return dir;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function readState(store, project, epoch) {
  const empty = { version: 1, epoch, answer: null, attempt: null };
  const dir = stateDir(store);
  if (!dir) return empty;
  let fd;
  try {
    fd = openSync(join(dir, `${project}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return empty;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
        (stat.mode & 0o077) || stat.size > 8 * maxAnswerBytes) throw new Error("Invalid Wick state file");
    const state = JSON.parse(readFileSync(fd, "utf8"));
    if (state?.version !== 1 || typeof state.epoch !== "string" ||
        (state.answer !== null && (!digest(state.answer?.fingerprint) || !isText(state.answer.text))) ||
        (state.attempt !== null && (!digest(state.attempt?.fingerprint) ||
          typeof state.attempt.runId !== "string" || !["running", "failed", "ready"].includes(state.attempt.status)))) {
      throw new Error("Invalid Wick state");
    }
    return state.epoch === epoch ? state : empty;
  } finally {
    closeSync(fd);
  }
}

function writeState(store, project, state) {
  let dir = stateDir(store);
  if (!dir) {
    dir = statePath(store);
    mkdirSync(dir, { mode: 0o700 });
    syncDirectory(dirname(store));
  }
  const temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify(state) + "\n"); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temp, join(dir, `${project}.json`));
    syncDirectory(dir);
  } finally {
    try { unlinkSync(temp); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

const belongs = (item, project) => item?.project === project && item.status !== "observation";
const isBlocked = (item, records) => item.blocked_by.some((id) => records.get(id).status !== "closed");

function snapshot(store, project, records, projectIds) {
  const issues = [];
  const ids = projectIds ?? [...records.values()].filter((item) => belongs(item, project)).map(({ id }) => id);
  for (const id of ids.sort()) {
    const item = records.get(id);
    const blocked = isBlocked(item, records);
    const detail = workIssueDetail(store, { ...item, blocked });
    issues.push({
      ...detail, type: item.type ?? null, parent: item.parent ?? null,
      blockers: [...item.blocked_by].sort().map((blocker) => ({
        id: blocker, closed: records.get(blocker).status === "closed",
      })),
    });
  }
  const input = { project, issues };
  return { input, fingerprint: createHash("sha256").update(JSON.stringify(input)).digest("hex") };
}

// Only the exclusive producer scans and begins attempts, and neither can run
// while a previous recommendation is in flight. A running marker encountered
// here is abandoned, whether the producer restarted or finish failed to persist.
const processed = ({ answer, attempt }, fingerprint) =>
  answer?.fingerprint === fingerprint || (attempt?.fingerprint === fingerprint && attempt.status !== "running");

// All these store operations run in a bounded child while holding the canonical
// store lock. The model invocation runs only in the daemon, outside that lock.
export function reconcileWickLocked(store, operation, request) {
  const projects = projectRecords(store);
  const records = readIssues(store, projects);
  const epoch = readStoreEpoch(store);
  if (operation === "scan") {
    const ids = new Map(projects.map(({ slug }) => [slug, []]));
    for (const item of records.values()) {
      if (item.status !== "observation") ids.get(item.project).push(item.id);
    }
    return projects.map(({ slug: project }) => {
      const state = readState(store, project, epoch);
      const { fingerprint } = snapshot(store, project, records, ids.get(project));
      return processed(state, fingerprint) ? null : { project, fingerprint };
    }).filter(Boolean);
  }
  const { project, fingerprint, runId } = request;
  if (!projects.some(({ slug }) => slug === project)) return operation === "finish" ? "discarded" : null;
  const state = readState(store, project, epoch);
  const current = snapshot(store, project, records);
  if (operation === "begin") {
    if (current.fingerprint !== fingerprint || processed(state, fingerprint)) return null;
    state.attempt = { fingerprint, runId, status: "running" };
    writeState(store, project, state);
    return current.input;
  }
  if (state.attempt?.runId !== runId) return "discarded";
  const superseded = current.fingerprint !== fingerprint;
  if (superseded || request.deferred) {
    state.attempt = null;
    writeState(store, project, state);
    return superseded ? "discarded" : "deferred";
  }
  const text = request.text;
  const status = isText(text) ? "ready" : "failed";
  state.attempt.status = status;
  if (status === "ready") state.answer = { fingerprint, text };
  writeState(store, project, state);
  return status;
}

function linkedIds(text, findIssue, project, projects) {
  const candidates = text.match(/(?<![a-z0-9_.-])[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*(?![a-z0-9_-]|\.[a-z0-9])/gi) ?? [];
  return [...new Set(candidates.map((id) => resolveIssueId(projects, id)))].filter((id) => belongs(findIssue(id), project));
}

// Resolve links at read time so transfers and changes in authority never leave
// behind a live link to a record which now belongs to another project.
export function wickReadLocked(store, project, projects, { id, enabled, epoch, latestIssueCreatedAt, records }) {
  const state = readState(store, project, epoch);
  // The canonical slug changes the work fingerprint, so an in-flight answer
  // is discarded. The last completed answer can still resolve its links.
  let completed = state.answer;
  if (!completed) {
    const aliases = projects.find(({ slug }) => slug === project)?.aliases ?? [];
    for (const alias of [...aliases].reverse()) {
      completed = readState(store, alias, epoch).answer;
      if (completed) break;
    }
  }
  let answer = null;
  if (completed) {
    if (id !== undefined && !records) records = readIssues(store, projects);
    const slugs = new Set(projects.map(({ slug }) => slug));
    const findIssue = records ? (id) => records.get(id) : (id) => readIssueRecordLocked(store, id, slugs);
    answer = { text: completed.text, issueIds: linkedIds(completed.text, findIssue, project, projects) };
  }
  if (id !== undefined) {
    if (!answer?.issueIds.includes(id)) return null;
    const item = records.get(id);
    return workIssueDetail(store, { ...item, blocked: isBlocked(item, records) });
  }
  let status = state.attempt?.status ?? (answer ? "ready" : enabled ? "pending" : "disabled");
  if (status === "running") status = "interrupted";
  return { project, answer, status, latestIssueCreatedAt };
}

// Distinct from the canonical store lock: this descriptor prevents a second
// enabled daemon on another socket from running recommendations for this store.
function takeProducerLock(store) {
  const path = join(dirname(store), `.${basename(store)}.wick.lock`);
  const fd = openSync(path, constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error("Invalid Wick producer lock");
    }
    const result = spawnSync("flock", ["-n", "-x", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 1000 });
    if (result.error || result.signal || result.status !== 0) {
      throw new Error("Cannot acquire the Wick producer lock; enable Wick on only one service per store");
    }
    const current = lstatSync(path);
    if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error("Wick producer lock changed");
    return () => closeSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function startWickWorker(store, { run, checkout, intervalMs, model }, perform) {
  let releaseProducer = takeProducerLock(store);
  const controller = new AbortController();
  const { signal } = controller;
  const activity = new Map();
  let timer;
  let reconciling = false;
  let checkFailed = false;
  const log = (event, fields = {}) => console.error(`waystation-wick ${JSON.stringify({ event, model, ...fields })}`);
  const release = () => {
    releaseProducer?.();
    releaseProducer = null;
  };

  async function recommendation(candidate, trigger) {
    const { project, fingerprint } = candidate;
    const from = performance.now();
    const report = (event) => log(event, { project, trigger, elapsedMs: Math.round(performance.now() - from) });
    const previous = activity.get(project);
    const wasDeferred = previous?.status === "deferred" && previous.fingerprint === fingerprint;
    const defer = () => {
      if (!wasDeferred) report("deferred");
      activity.set(project, { status: "deferred", fingerprint });
    };
    const location = await checkout({ project, signal });
    if (signal.aborted) return;
    if (!location) { defer(); return; }
    const attempt = { ...candidate, runId: randomUUID() };
    const input = await perform("begin", attempt);
    if (signal.aborted) return;
    if (!input) { activity.delete(project); return; }
    activity.set(project, { status: "running", fingerprint });
    if (!wasDeferred) report("started");
    try {
      let text = null;
      let deferred = false;
      const runSignal = AbortSignal.any([signal, AbortSignal.timeout(runTimeoutMs)]);
      try {
        const result = await run({ project, checkout: location, model, snapshot: input, signal: runSignal });
        if (!runSignal.aborted && isText(result)) text = result;
      } catch (error) {
        // Runner exceptions can contain credentials or model input. Inspect only
        // the recognized code for prerequisites which are not yet available.
        deferred = !runSignal.aborted && error?.code === "WICK_DEFERRED";
      }
      if (signal.aborted) { report("cancelled"); return; }
      const outcome = await perform("finish", { ...attempt, text, deferred });
      if (outcome === "deferred") defer();
      else report(outcome);
    } finally {
      if (activity.get(project)?.status === "running") activity.delete(project);
    }
  }

  async function reconcile(trigger) {
    reconciling = true;
    try {
      const pending = await perform("scan");
      const pendingProjects = new Set(pending.map(({ project }) => project));
      for (const project of activity.keys()) if (!pendingProjects.has(project)) activity.delete(project);
      // One model run globally and per project. Snapshot changes during a run
      // coalesce at publication, then the next check picks up the newest input.
      let failed = false;
      for (const candidate of pending) {
        if (signal.aborted) return;
        try { await recommendation(candidate, trigger); }
        catch {
          if (!signal.aborted && !checkFailed) log("reconcile_failed", { trigger, project: candidate.project });
          failed = true;
        }
      }
      checkFailed = failed;
    } catch {
      if (!signal.aborted && !checkFailed) log("reconcile_failed", { trigger });
      checkFailed = true;
    } finally {
      reconciling = false;
      if (signal.aborted) release();
      else {
        timer = setTimeout(() => { void reconcile("poll"); }, intervalMs);
        timer.unref();
      }
    }
  }

  void reconcile("startup");
  return {
    activity: (project) => activity.get(project),
    stop() {
      controller.abort();
      clearTimeout(timer);
      if (!reconciling) release();
    },
  };
}
