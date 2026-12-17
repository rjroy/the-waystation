import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { uuidPattern } from "./knowledge-transaction.mjs";
import { object, projectSlug, validMagazineAuthorization } from "./magazine-assignment.mjs";
import { MagazinePause, reconcileMagazineRun, runMagazineEditorial } from "./magazine-editorial.mjs";
import { openMagazineEvidence } from "./magazine-evidence-worker.mjs";
import { authoredMagazineDigest, produceAuthoredMagazine, validAuthoredMagazine } from "./magazine-manual.mjs";
import { magazineRetention, openMagazineStore } from "./magazine-store.mjs";
import { projectRecords } from "./work-query.mjs";

const day = 86_400_000;
const manualLease = 5 * 60_000;
const pending = job => ["queued", "running", "paused", "preflight", "commit"].includes(job.status);
const uuid = id => typeof id === "string" && uuidPattern.test(id);
const digest = value => typeof value === "string" && /^[a-f0-9]{64}(?![\s\S])/u.test(value);
const exact = (input, ...keys) => object(input) && Object.keys(input).length === keys.length &&
  keys.every(key => Object.hasOwn(input, key));
const log = (event, fields) => console.error(`waystation-magazine ${JSON.stringify({ event, ...fields })}`);
const reject = () => { throw new Error("Invalid magazine job or operation"); };
const time = value => Number.isSafeInteger(value) && value >= 0;
const usage = () => ({ assignments: 0, cost: 0, uncertainCost: 0 });

// Version 1 jobs and guard receipts stored this same host-owned directory
// under the old key. Read it only from disk; use the new key for all new writes.
function savedMagazineDirectory(record) {
  if (Object.hasOwn(record, "magazineDirectory") && Object.hasOwn(record, "dashboardDirectory")) reject();
  return Object.hasOwn(record, "magazineDirectory") ? record.magazineDirectory : record.dashboardDirectory;
}

function status(job) {
  const { id, authorization, deadline, status, usage, reason, editionId, createdAt, finishedAt, runs } = job;
  return { id, authorization, deadline, status, usage, reason, editionId, createdAt, finishedAt, runs };
}

function validManualScope(authorization) {
  if (!exact(authorization, "scope") || !exact(authorization.scope, "project", "projects")) return false;
  const { project, projects } = authorization.scope;
  return Array.isArray(projects) && projects.length > 0 && projects.every(projectSlug) &&
    new Set(projects).size === projects.length &&
    (project === null || (projects.length === 1 && projects[0] === project));
}

function validate(ledger) {
  if (ledger.version !== 1 || !Array.isArray(ledger.jobs) || ledger.jobs.length > 128) reject();
  for (const job of ledger.jobs) {
    const manual = job.kind === "manual";
    if (!uuid(job.id) || !(manual ? validManualScope(job.authorization) : validMagazineAuthorization(job.authorization)) ||
        !time(job.createdAt) ||
        !time(job.deadline) || job.deadline > job.createdAt + day || !Array.isArray(job.requests) ||
        !Array.isArray(job.runs) || job.runs.length > (manual ? 0 : job.authorization.budget.maxAssignments) ||
        !time(job.usage.assignments) || job.usage.assignments > job.runs.length ||
        ![job.usage.cost, job.usage.uncertainCost].every(value => Number.isFinite(value) && value >= 0) ||
        (manual && (!digest(job.manuscriptDigest) || job.usage.cost !== 0 || job.usage.uncertainCost !== 0 ||
          (pending(job) && !digest(job.draft)))) ||
        (job.activeUntil !== undefined && !time(job.activeUntil))) reject();
  }
}

export async function magazinePress(store, options, signal) {
  const { runner, magazineDirectory, reserveInference, clock = Date.now } = options;
  const files = openMagazineStore(store);
  let ledger, active, started = false, stopped = false, poisoned = false, timer;
  function now() {
    const value = clock();
    if (!time(value)) reject();
    return value;
  }
  // No second dispatch (or success acknowledgement) after a failed durable
  // transition. Restart from disk; never guess how far a rename got.
  function save() {
    if (poisoned) reject();
    try { files.save(ledger); }
    catch (error) {
      poisoned = true;
      active?.controller.abort();
      log("ledger_unavailable", {});
      throw error;
    }
  }

  function finish(job, outcome, reason, editionId) {
    Object.assign(job, { status: outcome, reason, editionId, finishedAt: now() });
    const draft = job.draft;
    delete job.draft;
    save();
    if (draft) files.discardDraft(draft);
    log("job_finished", { jobId: job.id, status: outcome, reason, editionId, ...job.usage });
  }

  function reconcileCommit(job) {
    const record = files.committed(job.id);
    if (!record) return false;
    finish(job, record.kind, undefined, record.editionId);
    return true;
  }

  function maintenance() {
    const at = now();
    for (const job of ledger.jobs) {
      if (pending(job) && job !== active?.job && at >= (job.activeUntil ?? job.deadline)) {
        finish(job, "expired", "deadline");
      }
    }
    // No disclosure (and thus zero uncertain spend) does not prove that a
    // provider released a grant, or even that it didn't grant a lost request.
    // An eligible magazine head can outlive normal job retention. Preserve
    // its retry identity for as long as the edition stays indexed.
    const keep = ledger.jobs.filter(job => pending(job) || job.status === "outcome_unknown" || job.usage.uncertainCost > 0 ||
      job.runs.some(run => run.reservationSettled !== true) || at <= job.finishedAt + magazineRetention ||
      (job.kind === "manual" && job.status === "published" && files.committed(job.id)));
    if (keep.length !== ledger.jobs.length) {
      ledger.jobs = keep;
      save();
    }
    if (!active && !files.prune(at, ledger.jobs)) log("prune_deferred", { reason: "store_busy" });
  }

  async function recover() {
    ledger = files.load();
    validate(ledger);
    const guard = reserveInference && files.guard();
    if (guard) {
      const timeout = AbortSignal.timeout(10_000);
      try {
        if (!uuid(guard.runId) || !uuid(guard.binding) || savedMagazineDirectory(guard) !== magazineDirectory) reject();
        await Promise.race([
          reconcileMagazineRun({ store, runner, signal: timeout,
            receipt: { runId: guard.runId, binding: guard.binding, magazineDirectory } }),
          new Promise((_, fail) => timeout.addEventListener("abort", () => fail(timeout.reason), { once: true })),
        ]);
        files.clearGuard();
      } catch { log("cleanup_unconfirmed", { runId: guard.runId }); }
    }
    for (const job of ledger.jobs) {
      const run = job.runs.at(-1);
      // Cancellation fences publication immediately; provider cleanup and
      // settlement can still be in flight when the process is lost.
      if (job.status === "cancelled" && run?.phase === "bound") {
        job.usage.uncertainCost += run.maxCost;
        run.phase = "uncertain";
      }
      if (!pending(job) || reconcileCommit(job)) continue;
      if (run && run.phase !== "accepted") {
        if (run.phase === "bound") job.usage.uncertainCost += run.maxCost;
        run.phase = "uncertain";
        // A reservation may have been granted even if the process never
        // received it. Preserve its ID for operator/provider reconciliation.
        finish(job, "outcome_unknown", "interrupted_assignment");
      } else if (job.status === "commit" || job.status === "preflight" || savedMagazineDirectory(job) !== magazineDirectory) {
        finish(job, "held", "uncommitted_issue");
      } else if (job.kind !== "manual" && !reserveInference) {
        finish(job, "held", "commission_unavailable");
      } else if (job.status !== "paused") {
        job.status = "queued";
      }
    }
    maintenance();
    save();
  }

  function command(operation, input) {
    if (!started || stopped || poisoned) reject();
    let job;
    if (operation === "publish") {
      let precondition;
      if (exact(input, "manuscript", "precondition")) {
        precondition = input.precondition;
        if (!exact(precondition, "binding", "prior") || !digest(precondition.binding) ||
            (precondition.prior !== null && !uuid(precondition.prior))) reject();
        input = input.manuscript;
      }
      if (!validAuthoredMagazine(input)) reject();
      const { project } = input;
      const registered = projectRecords(store).map(record => record.slug).sort();
      if (project !== null && !registered.includes(project)) reject();
      const scope = { project, projects: project === null ? registered : [project] };
      const authorization = { scope };
      if (!validManualScope(authorization)) reject();
      const prepared = files.prepare(scope);
      // A conditioned submission must match both the head and the authority.
      // An older portfolio head can remain readable after the scope grows.
      if (precondition && !isDeepStrictEqual(precondition, prepared)) reject();
      const manuscriptDigest = authoredMagazineDigest(input);
      // The exclusive press lease covers the lookup and durable admission.
      // Bind retries to the current registrations and allow failed jobs to
      // be resubmitted when, for example, checkout evidence is corrected.
      job = ledger.jobs.find(item => item.kind === "manual" && item.binding === prepared.binding &&
        item.manuscriptDigest === manuscriptDigest && (pending(item) || item.status === "published"));
      if (job) return status(job);
      if (ledger.jobs.length >= 128 || ledger.jobs.filter(pending).length >= 8) reject();
      const createdAt = now(), id = randomUUID();
      // Keep large artwork and private editorial notes out of the ledger.
      // Include the ID so separate jobs never share a deletable draft.
      const draft = files.saveDraft({ id, manuscript: input });
      job = { id, requests: [], kind: "manual", manuscriptDigest, authorization, createdAt, deadline: createdAt + manualLease,
        magazineDirectory, draft, status: "queued", generation: 0, usage: usage(), runs: [], ...prepared };
      ledger.jobs.push(job);
    } else if (operation === "commission") {
      if (!reserveInference || !exact(input, "requestId", "deadline", "authorization") ||
          typeof input.requestId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(input.requestId) ||
          !time(input.deadline) || !validMagazineAuthorization(input.authorization)) reject();
      const { requestId, deadline, authorization } = input;
      job = ledger.jobs.find(item => item.requests.includes(requestId));
      if (job) {
        if (!isDeepStrictEqual(job.authorization, authorization)) reject();
        return status(job);
      }
      const createdAt = now();
      if (deadline <= createdAt || deadline > createdAt + day) reject();
      const prepared = files.prepare(authorization.scope);
      job = ledger.jobs.find(item => item.kind !== "manual" && pending(item) && item.binding === prepared.binding);
      if (job) {
        if (!isDeepStrictEqual(job.authorization, authorization) || job.requests.length >= 16 ||
            deadline < job.deadline) reject();
        job.requests.push(requestId);
      } else {
        if (ledger.jobs.length >= 128 || ledger.jobs.filter(pending).length >= 8) reject();
        job = { id: randomUUID(), requests: [requestId], authorization, createdAt, deadline, magazineDirectory,
          status: "queued", generation: 0, usage: usage(), runs: [], ...prepared };
        ledger.jobs.push(job);
      }
    } else {
      if (!exact(input, "jobId") || !uuid(input.jobId)) reject();
      job = ledger.jobs.find(item => item.id === input.jobId);
      if (!job) reject();
      if (operation === "status" || !pending(job)) return status(job);
      if (operation === "cancel") {
        job.generation++;
        finish(job, "cancelled", "operator");
        if (active?.job === job) active.controller.abort();
        return status(job);
      }
      if (operation === "pause") job.status = "paused";
      else if (operation === "resume") {
        // Only pump may start a new producer, after the prior one has exited.
        if (job.status === "paused") job.status = "queued";
      } else reject();
    }
    save();
    if (operation === "publish") log("job_queued", { jobId: job.id, kind: "manual" });
    setImmediate(pump);
    return status(job);
  }

  function lifecycle(job, checkLease) {
    const current = runId => {
      const run = job.runs.at(-1);
      if (run?.runId !== runId) reject();
      return run;
    };
    return {
      clock: now, deadline: job.activeUntil, binding: job.binding, usage: job.usage,
      resume: job.draft ? files.loadDraft(job.draft) : undefined,
      reserving(fields) {
        checkLease();
        if (files.guard() || job.runs.length >= job.authorization.budget.maxAssignments) reject();
        job.runs.push({ ...fields, phase: "reserving" });
        save();
      },
      reserved(runId, maxCost) {
        checkLease(true);
        Object.assign(current(runId), { phase: "reserved", maxCost });
        job.usage.assignments++;
        save();
      },
      bound(runId, binding) {
        // Pause drains the already admitted assignment; cancellation never does.
        checkLease(true);
        Object.assign(current(runId), { phase: "bound", binding });
        save();
        files.bind({ runId, binding, magazineDirectory });
        checkLease(true);
      },
      lateSettlement(runId) {
        if (stopped || poisoned) return;
        Object.assign(current(runId), { phase: "released", reservationSettled: true });
        save();
      },
      settled(runId, details, counts) {
        const run = current(runId);
        Object.assign(run, details, { phase: details.reservationSettled ? "settled" : "uncertain",
          cost: counts.cost - job.usage.cost, uncertainCost: counts.uncertainCost - job.usage.uncertainCost });
        job.usage = { ...counts };
        save();
        if (details.cleanupConfirmed && files.guard()?.runId === runId) files.clearGuard();
      },
      checkpoint(progress, counts) {
        checkLease(true);
        const run = job.runs.at(-1);
        if (run.phase !== "settled" || !run.cleanupConfirmed || !run.disclosed ||
            counts.assignments !== job.runs.length || counts.uncertainCost !== 0 ||
            counts.cost > job.authorization.budget.maxCost) reject();
        const previous = job.draft;
        job.draft = files.saveDraft(progress);
        run.phase = "accepted";
        run.digest = job.draft;
        save();
        if (previous && previous !== job.draft) files.discardDraft(previous);
        checkLease();
      },
    };
  }

  async function produce(job, controller) {
    const { generation } = job;
    const checkLease = (allowPause = false) => {
      controller.signal.throwIfAborted();
      if (stopped || poisoned || active?.job !== job || !pending(job) || job.generation !== generation ||
          now() >= job.activeUntil) reject();
      // Resume queues a successor; it never reopens the draining producer.
      if (!allowPause && (job.status === "paused" || job.status === "queued")) throw new MagazinePause();
    };
    const { scope, knowledge = [] } = job.authorization;
    const manual = job.kind === "manual";
    job.status = "running";
    job.activeUntil ??= manual ? job.deadline : Math.min(job.deadline, now() + job.authorization.budget.maxActiveMs);
    save();
    const expiry = setTimeout(() => controller.abort(), Math.max(0, job.activeUntil - now()));
    let authority;
    try {
      checkLease();
      let result;
      if (manual) {
        const { id, manuscript } = files.loadDraft(job.draft);
        if (id !== job.id || !validAuthoredMagazine(manuscript)) reject();
        result = await produceAuthoredMagazine({
          store, magazineDirectory, scope, binding: job.binding, draft: manuscript, now, checkLease,
        });
      } else result = await runMagazineEditorial({
        store, magazineDirectory, runner, reserveInference, authorization: job.authorization,
        beforeGuardOpen: options.beforeGuardOpen, signal: controller.signal, production: lifecycle(job, checkLease),
      });
      // Shutdown is not an operator cancellation. Leave the last durable
      // transition for recover(), including any unfinished reservation.
      if (stopped || !pending(job)) return;
      const run = job.runs.at(-1);
      if (run && run.phase !== "accepted") {
        const uncertain = run.phase === "uncertain" || job.usage.uncertainCost > 0 || run.cleanupConfirmed === false;
        finish(job, uncertain ? "outcome_unknown" : "held", result.reason ?? "assignment_failed");
        return;
      }
      if (!result.bundle) {
        checkLease(true);
        finish(job, "held", result.reason);
        return;
      }
      checkLease();
      job.status = "preflight";
      save();
      const record = files.stage(job, result);
      job.status = "commit";
      save();
      const event = { editionId: record.editionId, jobId: job.id, signal: controller.signal };
      if (options.beforeHeadSwitch) {
        await Promise.race([
          options.beforeHeadSwitch(event),
          new Promise((_, fail) => controller.signal.addEventListener("abort", () => fail(controller.signal.reason), { once: true })),
        ]);
      }
      checkLease();
      authority = await openMagazineEvidence({ store, scope, knowledge, magazineDirectory, exactScope: true });
      checkLease();
      await files.commit(job, record, result.receipt, authority, now, checkLease);
      // Fence operator actions before yielding for worker teardown or an
      // acknowledgement: a committed publication can no longer be cancelled.
      Object.assign(job, { status: record.kind, editionId: record.editionId, finishedAt: now() });
      await options.afterHeadSwitch?.(event);
      finish(job, record.kind, undefined, record.editionId);
    } catch (error) {
      if (stopped || poisoned || job.status === "cancelled") return;
      if (error instanceof MagazinePause) {
        log("producer_drained", { jobId: job.id, status: job.status, assignments: job.usage.assignments });
        return;
      }
      if (reconcileCommit(job)) return;
      finish(job, now() >= job.activeUntil ? "expired" : "held", "production_interrupted");
    } finally {
      clearTimeout(expiry);
      await authority?.close();
    }
  }

  function pump() {
    if (active || stopped || poisoned) return;
    const job = ledger.jobs.find(item => item.status === "queued");
    if (!job) return;
    const controller = new AbortController();
    active = { job, controller };
    void produce(job, controller).catch(() => {
      poisoned = true;
      log("job_unconfirmed", { jobId: job.id });
    }).finally(() => {
      active = undefined;
      if (stopped) files.close();
      else if (!poisoned) {
        sweep();
        setImmediate(pump);
      }
    });
  }

  function sweep() {
    if (stopped || poisoned) return;
    try { maintenance(); }
    catch { poisoned = true; log("maintenance_unavailable", {}); }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (active) active.controller.abort();
    else files.close();
  }

  try {
    await recover();
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });
    return {
      command,
      start() {
        if (started || stopped) reject();
        started = true;
        timer = setInterval(sweep, 60_000);
        timer.unref();
        setImmediate(pump);
      },
    };
  } catch (error) { stop(); throw error; }
}
