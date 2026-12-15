import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { readStoreEpoch } from "./store-init.mjs";
import { projectRecords, readIssueRecordLocked, readIssues } from "./work-query.mjs";
import { resolveIssueId } from "./project-records.mjs";
import { effectiveWickModel } from "./settings-store.mjs";
import { workIssueDetail } from "./work-view.mjs";
import { defaultWickModel, validWickModel } from "./wick-model.mjs";
import { readWickStateFile, removeWickStateFileLocked, writeWickCompletion, writeWickStateFileLocked } from "./wick-state-files.mjs";

const intervalDefault = 15_000;
const refreshIntervalMs = 60 * 60_000;
const runTimeoutMs = 5 * 60_000;
const maxAnswerBytes = 64 * 1024;
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const isText = (text) => typeof text === "string" && text.trim() !== "" && Buffer.byteLength(text) <= maxAnswerBytes &&
  Buffer.from(text).toString("utf8") === text;

export function wickOptions(options, resolveCheckout) {
  if (options === undefined) return null;
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some((key) => !["run", "resolveCheckout", "intervalMs", "model"].includes(key))) {
    throw new Error("Invalid Wick configuration");
  }
  const { run, resolveCheckout: checkout = resolveCheckout, intervalMs = intervalDefault, model = defaultWickModel } = options;
  if (typeof run !== "function" || typeof checkout !== "function" || !Number.isSafeInteger(intervalMs) ||
      intervalMs < 1 || intervalMs > 2_147_483_647 || !validWickModel(model)) {
    throw new Error("Invalid Wick configuration; expected a runner and a provider/model[#variant]");
  }
  return { run, checkout, intervalMs, model };
}

function readState(store, project, epoch) {
  const empty = { version: 1, epoch, answer: null, attempt: null };
  const state = readWickStateFile(store, `${project}.json`, 8 * maxAnswerBytes);
  if (state === undefined) return empty;
  if (state?.version !== 1 || typeof state.epoch !== "string" ||
      (state.completedAtMs !== undefined && !validTime(state.completedAtMs)) ||
      (state.answer !== null && (!digest(state.answer?.fingerprint) || !isText(state.answer.text))) ||
      (state.attempt !== null && (!digest(state.attempt?.fingerprint) ||
        typeof state.attempt.runId !== "string" || !["running", "failed", "ready"].includes(state.attempt.status)))) {
    throw new Error("Invalid Wick state");
  }
  return state.epoch === epoch ? state : empty;
}

function writeState(store, project, state) {
  writeWickStateFileLocked(store, `${project}.json`, state);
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

// Pending finishes are handled before eligibility. A running marker still
// considered for a recommendation is an abandoned attempt.
const processed = ({ answer, attempt }, fingerprint) =>
  answer?.fingerprint === fingerprint || (attempt?.fingerprint === fingerprint && attempt.status !== "running");

function coolingDown(store, registration, epoch, state, now) {
  const recent = ({ completedAtMs }) => completedAtMs !== undefined && now - completedAtMs < refreshIntervalMs;
  // Renames preserve project identity but leave prior Wick state at the old slug.
  return recent(state) || registration.aliases?.some((alias) => recent(readState(store, alias, epoch)));
}

const finishFile = (project) => `${project}.done`;

function readFinish(store, project) {
  const finish = readWickStateFile(store, finishFile(project), 8 * maxAnswerBytes);
  if (finish === undefined) return undefined;
  if (finish?.version !== 1 || finish.project !== project || typeof finish.epoch !== "string" ||
      typeof finish.runId !== "string" || !digest(finish.fingerprint) || !validTime(finish.completedAtMs) ||
      (finish.text !== null && !isText(finish.text))) throw new Error("Invalid Wick completion");
  return finish;
}

function completionRecord({ project, fingerprint, runId, text, completedAtMs }, epoch) {
  return {
    version: 1, epoch, project, fingerprint, runId, text: isText(text) ? text : null,
    completedAtMs: completedAtMs ?? Date.now(),
  };
}

const sameAttempt = (finish, epoch, runId, fingerprint) =>
  finish.epoch === epoch && finish.runId === runId && finish.fingerprint === fingerprint;

// The finish child holds the producer lease. Stage before waiting for the
// canonical lock, then verify the attempt against the store under that lock.
export function stageWickFinish(store, request) {
  if (request.deferred) return;
  const { project, epoch, runId, fingerprint } = request;
  const finish = readFinish(store, project);
  if (finish && !sameAttempt(finish, epoch, runId, fingerprint)) return;
  writeWickCompletion(store, finishFile(project), finish ?? completionRecord(request, epoch));
}

function applyFinish(store, projects, registration, epoch, request) {
  const { project, fingerprint, runId, text, deferred, completedAtMs } = request;
  const state = readState(store, project, epoch);
  if (state.attempt?.runId !== runId || state.attempt.fingerprint !== fingerprint) return "discarded";
  if (state.attempt.status !== "running") return state.attempt.status;
  const superseded = registration.slug !== project ||
    snapshot(store, project, readIssues(store, projects)).fingerprint !== fingerprint;
  if (!deferred) state.completedAtMs = completedAtMs;
  if (superseded || deferred) {
    state.attempt = null;
    writeState(store, project, state);
    return superseded ? "discarded" : "deferred";
  }
  const status = isText(text) ? "ready" : "failed";
  state.attempt.status = status;
  if (status === "ready") state.answer = { fingerprint, text };
  writeState(store, project, state);
  return status;
}

function replayFinish(store, projects, registration, epoch, finish) {
  const outcome = finish.epoch === epoch ? applyFinish(store, projects, registration, epoch, finish) : "discarded";
  removeWickStateFileLocked(store, finishFile(finish.project));
  return outcome;
}

function recoverFinishes(store, projects, registration, epoch) {
  for (const project of [registration.slug, ...(registration.aliases ?? [])]) {
    const finish = readFinish(store, project);
    if (finish) replayFinish(store, projects, registration, epoch, finish);
  }
}

// All these store operations run in a bounded child while holding the canonical
// store lock. The model invocation runs only in the daemon, outside that lock.
export function reconcileWickLocked(store, operation, request) {
  const projects = projectRecords(store);
  const epoch = readStoreEpoch(store);
  if (operation === "scan") {
    const now = Date.now();
    const unsavedProjects = new Set(request?.unsavedProjects);
    const eligible = new Map();
    const pending = [];
    for (const registration of projects) {
      const { slug, aliases } = registration;
      if (unsavedProjects.has(slug) || aliases?.some((alias) => unsavedProjects.has(alias))) continue;
      try { recoverFinishes(store, projects, registration, epoch); }
      catch {
        pending.push({ project: slug, finishFailed: true });
        continue;
      }
      const state = readState(store, slug, epoch);
      if (!coolingDown(store, registration, epoch, state, now)) eligible.set(slug, { state, ids: [] });
    }
    if (eligible.size === 0) return pending;
    const records = readIssues(store, projects);
    for (const item of records.values()) {
      if (item.status !== "observation") eligible.get(item.project)?.ids.push(item.id);
    }
    for (const [project, { state, ids }] of eligible) {
      const { fingerprint } = snapshot(store, project, records, ids);
      if (!processed(state, fingerprint)) pending.push({ project, fingerprint });
    }
    return pending;
  }
  const { project, fingerprint, runId } = request;
  const registration = projects.find(({ slug, aliases }) => slug === project ||
    (operation === "finish" && aliases?.includes(project)));
  if (!registration) return operation === "finish" ? "discarded" : null;
  if (operation === "begin") {
    recoverFinishes(store, projects, registration, epoch);
    const state = readState(store, project, epoch);
    if (coolingDown(store, registration, epoch, state, Date.now())) return null;
    const current = snapshot(store, project, readIssues(store, projects));
    if (current.fingerprint !== fingerprint || processed(state, fingerprint)) return null;
    // Settings saves take this same lock, so the admitted model cannot change.
    const model = effectiveWickModel(store, request.fallbackModel);
    state.attempt = { fingerprint, runId, status: "running" };
    writeState(store, project, state);
    return { input: current.input, model, epoch };
  }
  if (request.epoch !== undefined && request.epoch !== epoch) return "discarded";
  if (request.deferred) return applyFinish(store, projects, registration, epoch, request);
  let finish = readFinish(store, project);
  if (finish && !sameAttempt(finish, epoch, runId, fingerprint)) {
    // Resolve the existing record before staging a result for another attempt.
    replayFinish(store, projects, registration, epoch, finish);
    finish = undefined;
  }
  if (!finish) {
    finish = completionRecord(request, epoch);
    writeWickStateFileLocked(store, finishFile(project), finish);
  }
  return replayFinish(store, projects, registration, epoch, finish);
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
    return { fd, release: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function startWickWorker(store, { run, checkout, intervalMs }, perform, fallbackModel) {
  const producer = takeProducerLock(store);
  let releaseProducer = producer.release;
  const controller = new AbortController();
  const { signal } = controller;
  const activity = new Map();
  const pendingFinishes = new Map();
  let timer;
  let reconciling = false;
  let checkFailed = false;
  const log = (event, fields = {}) => console.error(`waystation-wick ${JSON.stringify({ event, ...fields })}`);
  const release = () => {
    releaseProducer?.();
    releaseProducer = null;
  };

  async function saveFinish(project) {
    const { request, report, defer } = pendingFinishes.get(project);
    const outcome = await perform("finish", request, producer.fd);
    pendingFinishes.delete(project);
    if (outcome === "deferred") defer();
    else report(outcome);
  }

  async function recommendation(candidate, trigger) {
    const { project, fingerprint } = candidate;
    const from = performance.now();
    const location = await checkout({ project, signal });
    if (signal.aborted) return;
    let model;
    const report = (event) => log(event, { model, project, trigger, elapsedMs: Math.round(performance.now() - from) });
    const previous = activity.get(project);
    const wasDeferred = previous?.status === "deferred" && previous.fingerprint === fingerprint;
    const defer = () => {
      if (!wasDeferred) report("deferred");
      activity.set(project, { status: "deferred", fingerprint });
    };
    if (!location) { defer(); return; }
    const attempt = { ...candidate, runId: randomUUID() };
    const admitted = await perform("begin", { ...attempt, fallbackModel });
    if (signal.aborted) return;
    if (!admitted) { activity.delete(project); return; }
    const { input } = admitted;
    model = admitted.model;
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
      const request = { ...attempt, epoch: admitted.epoch, text, deferred, completedAtMs: Date.now() };
      pendingFinishes.set(project, { request, report, defer });
      await saveFinish(project);
    } finally {
      if (activity.get(project)?.status === "running") activity.delete(project);
    }
  }

  async function reconcile(trigger) {
    reconciling = true;
    try {
      let failed = false;
      function recordFailure(project) {
        if (!signal.aborted && !checkFailed) log("reconcile_failed", { trigger, project });
        failed = true;
      }
      async function check(project, task) {
        try { await task(); }
        catch { recordFailure(project); }
      }
      // Retry each unsaved result once per poll. Skip projects still waiting for
      // persistence so a broken state file cannot block unrelated projects.
      for (const project of pendingFinishes.keys()) {
        if (signal.aborted) return;
        await check(project, () => saveFinish(project));
      }
      if (signal.aborted) return;
      const pending = await perform("scan", { unsavedProjects: [...pendingFinishes.keys()] });
      const pendingProjects = new Set(pending.map(({ project }) => project));
      for (const project of activity.keys()) if (!pendingProjects.has(project)) activity.delete(project);
      // One model run globally. The first eligible check after a completion
      // uses the newest snapshot, coalescing edits made while Wick waits.
      for (const candidate of pending) {
        if (signal.aborted) return;
        if (candidate.finishFailed) recordFailure(candidate.project);
        else await check(candidate.project, () => recommendation(candidate, trigger));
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
