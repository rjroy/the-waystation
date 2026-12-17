import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { validateDashboardDocument } from "./dashboard-document.mjs";
import { dashboardEvidenceBudget } from "./dashboard-evidence.mjs";
import { isDashboardHistoryTool, validInvestigation } from "./dashboard-investigation.mjs";
import { hasDashboardArchive, openDashboardLock } from "./dashboard-store.mjs";
import { uuidPattern } from "./knowledge-transaction.mjs";
import { magazineInvestigationFor } from "./magazine-investigation.mjs";
import { validWickModel } from "./wick-model.mjs";

const log = (event, fields) => console.error(`waystation-dashboard ${JSON.stringify({ event, ...fields })}`);
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const token = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const uuid = (value) => typeof value === "string" && uuidPattern.test(value);
const unavailable = { status: 503, body: { error: "dashboard_unavailable" } };
const denied = { status: 403, body: { error: "investigation_unavailable" } };
const exhausted = { status: 429, body: { error: "investigation_limit" } };
const cleanupBudgetMs = 3000;
const shutdownBudgetMs = cleanupBudgetMs + 500;
const retentionPollMs = 60_000;
const retentionRescanMs = 60 * retentionPollMs;

function validRequest(operation, input, publicationVersion) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  if (Object.hasOwn(input, "project") && (typeof input.project !== "string" ||
      !/^[a-z0-9]{1,252}$/.test(input.project) || input.project === "global")) return false;
  const only = (...keys) => Object.keys(input).every((key) => key === "project" || keys.includes(key));
  switch (operation) {
    case "investigate":
      return !Object.hasOwn(input, "project") && only("runId", "evidenceToken", "tool", "input") &&
        uuid(input.runId) && typeof input.evidenceToken === "string" && /^[\w-]{43}$/.test(input.evidenceToken) &&
        validInvestigation(input.tool, input.input, publicationVersion);
    case "latest": return only("requestId") && (input.requestId === undefined || token(input.requestId));
    case "refresh": return only("requestId", "trigger") && token(input.requestId) && ["open", "manual"].includes(input.trigger);
    case "wait": return only("runId") && uuid(input.runId);
    case "edition": return only("editionId") && uuid(input.editionId);
    case "history": {
      if (!only("date")) return false;
      if (!Object.hasOwn(input, "date")) return true;
      if (typeof input.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return false;
      const date = new Date(`${input.date}T00:00:00Z`);
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === input.date;
    }
    default: return false;
  }
}

function usageCounters(usage) {
  const counts = (source, keys) => Object.fromEntries(keys
    .filter((key) => Number.isSafeInteger(source?.[key]) && source[key] >= 0)
    .map((key) => [key, source[key]]));
  const tokens = counts(usage?.tokens ?? usage,
    ["input", "output", "reasoning", "total", "inputTokens", "outputTokens", "totalTokens"]);
  const cache = counts(usage?.tokens?.cache, ["read", "write"]);
  if (Object.keys(cache).length) tokens.cache = cache;
  const counters = usage?.tokens && Object.keys(tokens).length ? { tokens } : tokens;
  if (Number.isFinite(usage?.cost) && usage.cost >= 0) counters.cost = usage.cost;
  return Object.keys(counters).length ? counters : null;
}

function validateOptions(options) {
  if (options === undefined) return;
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some((key) => !["runner", "clock", "cancel", "model", "freshnessMs", "publicationVersion"].includes(key)) ||
      typeof options.runner !== "function" ||
      (options.clock !== undefined && typeof options.clock !== "function") ||
      (options.cancel !== undefined && typeof options.cancel !== "function") ||
      (options.model !== undefined && !validWickModel(options.model)) ||
      (options.publicationVersion !== undefined && ![1, 2].includes(options.publicationVersion)) ||
      (options.freshnessMs !== undefined && (!Number.isSafeInteger(options.freshnessMs) || options.freshnessMs < 0))) {
    throw new Error("Invalid dashboard configuration");
  }
}

export function dashboardService(store, options, pool, background, maintenance, fallbackModel) {
  validateOptions(options);
  const { runner, clock = Date.now, cancel, freshnessMs = 3_600_000, publicationVersion = 1 } = options ?? {};
  const enabled = !!runner;
  const shutdown = new AbortController();
  let active;
  let retentionTimer;
  let scannedUntil = 0;
  let publicationDueAt = Infinity;
  let retentionRound;

  function perform(operation, input, { worker = pool, fd, ...fields } = {}) {
    const now = options?.clock ? clock() : undefined;
    if (now !== undefined && (!Number.isSafeInteger(now) || now < 0)) throw new Error("Invalid dashboard clock");
    return worker.run(`dashboard/${operation}`, undefined, undefined, { input, now, enabled, ...fields }, undefined, fd);
  }

  function scheduleRetention(delayMs) {
    if (shutdown.signal.aborted) return;
    retentionTimer = setTimeout(() => { void sweepInBackground(); }, delayMs);
    retentionTimer.unref();
  }

  async function sweepInBackground() {
    let delayMs = retentionPollMs;
    try {
      if (shutdown.signal.aborted) return;
      if (!retentionRound) {
        const startedAt = clock();
        if (startedAt < Math.min(scannedUntil, publicationDueAt) || !hasDashboardArchive(store)) return;
        publicationDueAt = Infinity;
        retentionRound = { after: null, nextAt: startedAt + retentionRescanMs, incomplete: false };
      }
      const round = retentionRound;
      const result = await perform("prune", {}, {
        worker: maintenance, after: round.after, reportFailures: true,
      }).promise;
      if (result.failed) log("retention_unavailable", { scope: result.lineage });
      if (result.removed) log("retention_pruned", { scope: result.lineage, editions: result.removed });
      round.nextAt = Math.min(round.nextAt, result.nextAt ?? Infinity);
      round.incomplete ||= !!result.incomplete;
      if (result.more) {
        round.after = result.lineage;
        delayMs = 100;
      } else {
        scannedUntil = round.incomplete ? 0 : round.nextAt;
        retentionRound = undefined;
        if (round.incomplete) delayMs = 100;
      }
    } catch {
      retentionRound = undefined;
      scannedUntil = 0;
      if (!shutdown.signal.aborted) log("retention_unavailable", {});
    } finally { scheduleRetention(delayMs); }
  }

  async function confirm(runId, binding, interruptedAttempt) {
    if (!uuid(binding)) return false;
    const confirmations = [];
    if (cancel) {
      confirmations.push(Promise.resolve().then(() => cancel(runId, binding)).then((confirmed) => {
        if (confirmed !== true) throw new Error("Dashboard recovery did not confirm cleanup");
        return true;
      }));
    }
    if (interruptedAttempt) {
      // The abort race only stops waiting for output. The runner can still
      // confirm cancellation, even if the recovery call fails first.
      confirmations.push(interruptedAttempt.then(
        () => { throw new Error("Missing dashboard cleanup confirmation"); },
        (error) => {
          if (error?.cleanupConfirmed === true) return true;
          throw error;
        },
      ));
    }
    const timeout = new AbortController();
    try {
      return await Promise.race([
        Promise.any(confirmations),
        delay(cleanupBudgetMs, false, { signal: timeout.signal }),
      ]);
    } catch { return false; }
    finally { timeout.abort(); }
  }

  // The capability never enters the ledger, a worker message, or the seed.
  // Reserve one background worker for guard binding and publication.
  async function investigate({ runId, evidenceToken, tool, input }, response) {
    const job = active;
    const session = job?.investigation;
    const live = () => session && job === active && session === job.investigation &&
      !job.controller.signal.aborted && job.id === runId && clock() < job.deadline;
    if (!live() || !timingSafeEqual(Buffer.from(session.token), Buffer.from(evidenceToken))) return denied;
    if (session.calls >= 32 || session.tasks.size >= 3) return exhausted;
    session.calls++;
    const task = perform("investigate", session.selector, { ...session.fields, tool, params: input, publicationVersion });
    session.tasks.add(task);
    response.once("close", task.cancel);
    let outcome = "denied";
    try {
      const { source, context } = await task.promise;
      if (!live() || response.destroyed) return denied;
      const { evidence } = session;
      if (isDashboardHistoryTool(tool, publicationVersion)) {
        if (typeof context !== "string" || source || context.includes(evidenceToken)) return denied;
        const body = { context };
        const cost = bytes(body);
        if (bytes(evidence) + session.contextBytes + cost > dashboardEvidenceBudget) {
          outcome = "exhausted";
          return exhausted;
        }
        session.contextBytes += cost;
        outcome = "issued";
        return { status: 200, body };
      }
      if (!source || JSON.stringify(source).includes(evidenceToken)) return denied;
      const ref = `source-${randomUUID()}`;
      const sources = { ...evidence.sources, [ref]: source };
      if (bytes({ ...evidence, sources }) + session.contextBytes > dashboardEvidenceBudget) {
        outcome = "exhausted";
        return exhausted;
      }
      evidence.sources = sources;
      outcome = "issued";
      return { status: 200, body: { ref, ...source } };
    } catch {
      if (!live()) return denied;
      outcome = "worker_failed";
      return unavailable;
    } finally {
      response.off("close", task.cancel);
      session.tasks.delete(task);
      log("investigate", { runId, tool, outcome });
    }
  }

  async function generate(input, job, fd) {
    const { id: runId, deadline, controller, model } = job;
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), Math.max(0, deadline - clock()));
    timeout.unref();
    const start = performance.now();
    const fields = { runId, fd, worker: background };
    let stage = "capture";
    let publication;
    let cleanup = false;
    let cleanupConfirmed = false;
    let binding;
    let attempt;
    // A guard-backed runner must await this durable acknowledgment before
    // opening a session. A lost acknowledgment never authorizes an open.
    async function onGuardBinding(identity) {
      signal.throwIfAborted();
      if (!uuid(identity) || active !== job || stage !== "inference" || clock() >= deadline) {
        throw new Error("Invalid dashboard guard binding");
      }
      const result = await perform("bind", input, { ...fields, binding: identity }).promise;
      if (result.status !== "bound") throw new Error("Dashboard run no longer eligible");
      binding = identity;
      signal.throwIfAborted();
      if (clock() >= deadline) throw new Error("Dashboard run expired");
    }
    try {
      try {
        const { evidence, capturedAt } = await perform("capture", input, { ...fields, publicationVersion }).promise;
        if (evidence && !signal.aborted && clock() < deadline) {
          stage = "inference";
          log(stage, { runId, publicationVersion, evidenceBytes: bytes(evidence) });
          // Never let a runner mutate the authoritative evidence or retain a
          // mutable reference to the document handed off for publication.
          const interrupted = new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
          const evidenceToken = randomBytes(32).toString("base64url");
          const tasks = new Set();
          job.investigation = { token: evidenceToken, selector: input, fields, evidence, calls: 0, contextBytes: 0, tasks };
          let output;
          try {
            attempt = Promise.resolve().then(() =>
              runner({
                evidence: structuredClone(evidence), evidenceToken, runId, deadline, model, signal, onGuardBinding,
                publicationVersion,
              }));
            output = await Promise.race([attempt, interrupted]);
          } finally {
            delete job.investigation;
            for (const task of tasks) task.cancel();
          }
          signal.throwIfAborted();
          if (cancel && !binding) throw new Error("Missing dashboard guard binding");
          stage = "validation";
          const wrapped = output && Object.hasOwn(output, "document");
          if (wrapped && Object.keys(output).some((key) => !["document", "usage"].includes(key))) {
            throw new Error("Invalid dashboard runner response");
          }
          const document = structuredClone(wrapped ? output.document : output);
          if (document?.version !== publicationVersion) throw new Error("Invalid dashboard document version");
          validateDashboardDocument(document, evidence, { requireRefs: true });
          if (JSON.stringify(document).includes(evidenceToken)) throw new Error("Invalid dashboard output");
          const usage = wrapped ? usageCounters(output.usage) : null;
          publication = { document, evidence, capturedAt, usage, model };
          log("validated", { runId, documentBytes: bytes(document), usage });
        }
      } catch (error) {
        if (stage === "inference") {
          cleanupConfirmed = signal.aborted
            ? await confirm(runId, binding, attempt)
            : !!binding && error?.cleanupConfirmed === true;
          cleanup = !cleanupConfirmed && (signal.aborted || !!binding || error?.code === "WICK_DEFERRED");
        }
        log("failed", { runId, stage, cleanup, cleanupConfirmed });
      }
      // Unconfirmed shutdown leaves the durable run for strict abandonment
      // recovery. Confirmed shutdown must finish under the producer lease.
      if (shutdown.signal.aborted && !cleanupConfirmed) return;
      stage = "publication";
      const result = await perform("finish", input, {
        ...fields, cleanup, publicationVersion, ...(!signal.aborted && clock() < deadline ? publication : {}),
      }).promise;
      publicationDueAt = Math.min(publicationDueAt, result.retentionDueAt ?? Infinity);
      log(result.status, { runId, editionId: result.editionId, elapsedMs: Math.round(performance.now() - start) });
    } catch {
      // runs.json and the committed head, not a lost worker acknowledgment,
      // determine the outcome on the next request.
      if (stage === "publication") publicationDueAt = 0;
      log("unconfirmed", { runId, stage });
    } finally {
      clearTimeout(timeout);
      closeSync(fd);
      if (active === job) active = undefined;
    }
  }

  async function refresh(input) {
    const fd = enabled ? openDashboardLock(store) : undefined;
    let transferred = false;
    try {
      const admission = { fd, freshnessMs, fallbackModel };
      let response = await perform("refresh", input, admission).promise;
      if (response.cleanup) {
        const { runId, binding } = response.cleanup;
        const confirmed = await confirm(runId, binding);
        log("cleanup", { runId, confirmed });
        if (confirmed && !shutdown.signal.aborted) {
          response = await perform("refresh", input, { ...admission, confirmed: response.cleanup }).promise;
        }
      }
      const { status, run, latestEditionId } = response.body;
      log("refresh", { requestId: input.requestId, trigger: input.trigger, scope: response.fingerprint,
        status, runId: run?.id, latestEditionId });
      if (status === "started" && !shutdown.signal.aborted) {
        const job = { ...run, model: response.model, controller: new AbortController() };
        active = job;
        transferred = true;
        job.done = generate(input, job, fd);
      }
      return response;
    } finally {
      if (fd !== undefined && !transferred) closeSync(fd);
    }
  }

  async function wait(input, response) {
    // One absolute budget includes admission and both scope checks. No child
    // process, producer descriptor or store lock is held during the wait.
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 1950);
    const disconnect = () => stop.abort();
    response.once("close", disconnect);
    const signal = AbortSignal.any([stop.signal, shutdown.signal]);
    let task;
    let pending;
    const expired = new Promise((resolve) => signal.addEventListener("abort", () => {
      task?.cancel();
      resolve(pending ?? unavailable);
    }, { once: true }));
    try {
      const local = active?.id === input.runId ? active.done : null;
      task = perform("wait", input);
      const first = await Promise.race([task.promise, expired]);
      if (first.body.status !== "pending" || signal.aborted) return first;
      pending = first;
      task = null;
      const wake = delay(1300, undefined, { signal });
      await Promise.race(local ? [local, wake, expired] : [wake, expired]);
      if (signal.aborted) return pending;
      task = perform("wait", input);
      return await Promise.race([task.promise, expired]);
    } finally {
      clearTimeout(timer);
      response.off("close", disconnect);
      stop.abort();
    }
  }

  return {
    startRetention() {
      try {
        scheduleRetention(hasDashboardArchive(store) ? 100 : retentionPollMs);
      } catch {
        log("retention_unavailable", {});
        scheduleRetention(retentionPollMs);
      }
    },
    async handle(operation, input, response) {
      if (operation === "investigate" && !shutdown.signal.aborted) {
        const magazine = magazineInvestigationFor(store, input);
        if (magazine) {
          try {
            const body = await magazine();
            return body.error ? denied : { status: 200, body };
          } catch { return denied; }
        }
      }
      if (!validRequest(operation, input, publicationVersion)) return { status: 400, body: { error: "invalid_request" } };
      if (shutdown.signal.aborted) return unavailable;
      try {
        if (active && clock() >= active.deadline) active.controller.abort();
        if (operation === "investigate") return await investigate(input, response);
        if (operation === "refresh") return await refresh(input);
        if (operation === "wait") return await wait(input, response);
        return await perform(operation, input).promise;
      } catch {
        log("unavailable", { operation, requestId: input.requestId });
        return unavailable;
      }
    },
    stop() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      clearTimeout(retentionTimer);
      maintenance.stop();
      if (!active) {
        background?.stop();
        return;
      }
      active.controller.abort();
      const limit = setTimeout(() => background.stop(), shutdownBudgetMs);
      const stopBackground = () => {
        clearTimeout(limit);
        background.stop();
      };
      void active.done.then(stopBackground, stopBackground);
    },
  };
}
