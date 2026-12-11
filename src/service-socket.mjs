import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { withStoreLockTimeout } from "./store-init.mjs";
import { orderWork, projectRecords, readIssues, storePath } from "./work-query.mjs";
import { workIssue, workRow } from "./work-view.mjs";
import { isCanonicalGitHubRepository } from "./github-repository.mjs";

const maxBody = 16 * 1024;
const workerFile = fileURLToPath(import.meta.url);

function validateSocketPath(socket) {
  if (typeof socket !== "string" || !isAbsolute(socket) || socket.includes("\0") || resolve(socket) !== socket) {
    throw new Error("WAYSTATION_SOCKET must be an absolute, normalized socket path");
  }
  const parent = dirname(socket);
  if (typeof process.getuid !== "function") throw new Error("Socket ownership cannot be verified");
  const root = parse(parent).root;
  const parts = parent.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (let index = -1; index < parts.length; index++) {
    if (index >= 0) current = join(current, parts[index]);
    const stat = lstatSync(current);
    const trustedOwner = stat.uid === process.getuid() || stat.uid === 0;
    const writable = (stat.mode & 0o022) !== 0;
    if (!stat.isDirectory() || stat.isSymbolicLink() || !trustedOwner ||
        (writable && (stat.mode & 0o1000) === 0)) {
      throw new Error("Socket ancestors must be trusted and not writable without sticky protection");
    }
    if (current === parent && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw new Error("Socket parent must be a private, owner-controlled directory");
    }
  }
}

function ensureAbsent(path) {
  try { lstatSync(path); } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("Socket path already exists; remove it only after verifying it is stale");
}

function reply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req, res, callback) {
  let size = 0;
  const chunks = [];
  const timer = setTimeout(() => {
    reply(res, 408, { error: "request_timeout" });
    req.destroy();
  }, 5000);
  const clear = () => clearTimeout(timer);
  req.once("close", clear);
  req.on("error", clear);
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > maxBody) {
      clear();
      reply(res, 413, { error: "body_too_large" });
      req.destroy();
    } else chunks.push(chunk);
  });
  req.once("end", () => {
    clear();
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { reply(res, 400, { error: "invalid_json" }); return; }
    callback(body);
  });
}

function resolveProject(projects, scope) {
  if (scope.project) return projects.some(({ slug }) => slug === scope.project) ? scope.project : null;
  const matches = projects.filter(({ github }) => github === scope.repository);
  return matches.length > 1 ? false : matches[0]?.slug ?? null;
}

function work(store, scope) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, scope);
    if (project === false) return { error: "repository_ambiguous" };
    if (!project) return scope.repository ? { project: null, inProgress: [], ready: [] } : null;
    const result = orderWork(readIssues(store, projects), project);
    return { project: result.project, inProgress: result.inProgress.map(workRow), ready: result.ready.map(workRow) };
  }, 3);
}

function issueWork(store, scope, id) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, scope);
    if (project === false) return { error: "repository_ambiguous" };
    if (!project) return { error: "project_unregistered" };
    if (scope.repository && project !== scope.expectedProject) return { error: "issue_unavailable" };
    const snapshot = orderWork(readIssues(store, projects), project);
    const issue = workIssue(snapshot, store, id);
    return issue ? { issue } : { error: "issue_unavailable" };
  }, 3);
}

function selectionRegistry(options, projects) {
  const { now = Date.now, ttlMs = 30_000, maxEntries = 512 } = options;
  const entries = new Map();
  const identifiers = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const validScope = (body) => typeof body.project === "string" &&
    /^[a-z0-9]+$/.test(body.project) && body.project !== "global" &&
    identifiers(body.coreId) && identifiers(body.terminalId);
  const prune = (time) => {
    for (const [key, entry] of entries) if (time >= entry.expiresAt) entries.delete(key);
  };
  return (route, body) => {
    const report = route === "/v1/selection/report";
    const keys = report
      ? ["project", "coreId", "terminalId", "sessionId", "publisherId", "sequence"]
      : ["project", "coreId", "terminalId"];
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== keys.length || keys.some((key) => !Object.hasOwn(body, key)) ||
        !validScope(body) || (report && (!identifiers(body.publisherId) ||
          !(body.sessionId === null || identifiers(body.sessionId)) ||
          !Number.isSafeInteger(body.sequence) || body.sequence < 0))) {
      return { status: 400, body: { error: "invalid_request" } };
    }
    if (!projects.has(body.project)) return { status: 404, body: { error: "project_unregistered" } };
    const time = now();
    if (!Number.isFinite(time)) return { status: 503, body: { error: "selection_unavailable" } };
    prune(time);
    const key = JSON.stringify([body.coreId, body.terminalId]);
    const current = entries.get(key);
    if (!report) {
      const selection = current?.project === body.project && current.sessionId !== null
        ? { project: current.project, coreId: body.coreId, terminalId: body.terminalId, sessionId: current.sessionId }
        : null;
      return { status: 200, body: { selection } };
    }
    if (current?.publisherId === body.publisherId && body.sequence <= current.sequence) {
      return { status: 409, body: { error: "stale_sequence" } };
    }
    if (!current && entries.size >= maxEntries) return { status: 503, body: { error: "selection_capacity" } };
    entries.set(key, {
      project: body.project, sessionId: body.sessionId, publisherId: body.publisherId,
      sequence: body.sequence, expiresAt: time + ttlMs,
    });
    return { status: 200, body: { ok: true } };
  };
}

function validateSelection(options) {
  if (options === undefined) return;
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some((key) => !["now", "ttlMs", "maxEntries"].includes(key)) ||
      (options.now !== undefined && typeof options.now !== "function") ||
      (options.ttlMs !== undefined && (!Number.isSafeInteger(options.ttlMs) || options.ttlMs < 1 || options.ttlMs > 86_400_000)) ||
      (options.maxEntries !== undefined && (!Number.isSafeInteger(options.maxEntries) || options.maxEntries < 1 || options.maxEntries > 4096))) {
    throw new Error("Invalid selection configuration");
  }
}

// Each bounded worker uses the same lock and recovery path as local callers.
// A separate process keeps synchronous flock and filesystem work off the listener.
function workers(store) {
  const active = new Set();
  let stopping = false;
  function run(operation, scope, id) {
    if (stopping || active.size >= 4) return { promise: Promise.reject(new Error("worker unavailable")), cancel() {} };
    const child = spawn(process.execPath, [workerFile, "--service-worker"], {
      detached: true, stdio: ["ignore", "ignore", "ignore", "ipc", "pipe"],
    });
    let result;
    let failure;
    let cancelled = false;
    const cancel = () => {
      if (cancelled || child.exitCode !== null || child.signalCode !== null) return;
      cancelled = true;
      if (child.pid === undefined) return;
      // flock inherits the worker's process group and must not outlive it.
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    };
    active.add(cancel);
    const timer = setTimeout(cancel, 4500);
    const promise = new Promise((resolvePromise, reject) => {
      child.stdio[4].on("error", (error) => { failure = error; cancel(); });
      child.on("message", (message) => {
        if (message?.type === "ready") {
          child.send({ store, operation, scope, id }, (error) => { if (error) { failure = error; cancel(); } });
        } else if (message?.type === "result") {
          result = message;
          // Disarm only after all locked work has completed.
          child.stdio[4].end("D");
        }
      });
      child.once("error", (error) => { failure = error; });
      child.once("exit", () => child.stdio[4].destroy());
      child.once("close", (code) => {
        clearTimeout(timer);
        active.delete(cancel);
        if (failure || cancelled || code !== 0 || !result?.ok) reject(failure ?? new Error("worker failed or timed out"));
        else resolvePromise(result.value);
      });
    });
    return { promise, cancel };
  }
  return {
    run,
    stop() {
      stopping = true;
      for (const cancel of active) cancel();
    },
  };
}

export async function startService({ store: configuredStore, socket, signal, ingress, selection }) {
  if (ingress !== undefined && (!ingress || typeof ingress !== "object" || Array.isArray(ingress) ||
      !["local", "tailscale"].includes(ingress.mode) || Object.keys(ingress).some((key) => key !== "mode"))) {
    throw new Error("Invalid ingress configuration");
  }
  validateSelection(selection);
  const store = storePath(configuredStore);
  validateSocketPath(socket);
  // Cooperating launchers cannot race each other between the check and bind.
  // A stale guard is deliberately not removed automatically.
  const guard = `${socket}.lock`;
  mkdirSync(guard, { mode: 0o700 });
  let server;
  const pool = workers(store);
  const abort = () => pool.stop();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) throw new Error("Service startup cancelled");
    ensureAbsent(socket);
    const projects = await pool.run("startup").promise;
    const handleSelection = selection === undefined ? null : selectionRegistry(selection, new Set(projects));
    if (signal?.aborted) throw new Error("Service startup cancelled");
    server = createServer({ connectionsCheckingInterval: 1000 }, (req, res) => {
      if (req.method !== "POST") { reply(res, 405, { error: "method_not_allowed" }); return; }
      if (req.url === "/v1/issue/claim") { reply(res, 403, { error: "session_unassociated" }); return; }
      const selectionRoute = req.url === "/v1/selection/report" || req.url === "/v1/selection/lookup";
      const issueRoute = req.url === "/v1/work/issue";
      if (req.url !== "/v1/work" && !issueRoute && !(selectionRoute && handleSelection)) {
        reply(res, 404, { error: "not_found" }); return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
        reply(res, 415, { error: "json_required" }); return;
      }
      readBody(req, res, async (body) => {
        if (selectionRoute) {
          const result = handleSelection(req.url, body);
          reply(res, result.status, result.body);
          return;
        }
        const project = typeof body?.project === "string" && /^[a-z0-9]+$/.test(body.project) && body.project !== "global";
        const repository = isCanonicalGitHubRepository(body?.repository);
        const expectedProject = typeof body?.expectedProject === "string" &&
          /^[a-z0-9]+$/.test(body.expectedProject) && body.expectedProject !== "global";
        const expectedKeys = issueRoute && repository ? 3 : issueRoute ? 2 : 1;
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).length !== expectedKeys || project === repository ||
            (issueRoute && repository && !expectedProject) ||
            (issueRoute && (typeof body.id !== "string" || !/^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(body.id)))) {
          reply(res, 400, { error: "invalid_request" }); return;
        }
        const scope = project ? { project: body.project } :
          issueRoute ? { repository: body.repository, expectedProject: body.expectedProject } : { repository: body.repository };
        const task = pool.run(issueRoute ? "issue" : "work", scope, body.id);
        const cancelOnClose = () => { if (!res.writableFinished) task.cancel(); };
        res.once("close", cancelOnClose);
        try {
          const result = await task.promise;
          if (res.destroyed) return;
          if (result?.error === "repository_ambiguous") reply(res, 409, { error: result.error });
          else if (issueRoute && result.error) reply(res, 404, { error: result.error });
          else if (issueRoute) reply(res, 200, result.issue);
          else if (!result) reply(res, 404, { error: "project_unregistered" });
          else reply(res, 200, result);
        } catch {
          if (!res.destroyed) reply(res, 503, { error: "read_failed" });
        } finally {
          res.off("close", cancelOnClose);
        }
      });
    });
    server.headersTimeout = 5000;
    server.requestTimeout = 10000;
    server.keepAliveTimeout = 1000;
    // Restrict the socket at creation, before the listening callback can run.
    const oldUmask = process.umask();
    process.umask(oldUmask | 0o177);
    try {
      await new Promise((resolvePromise, reject) => {
        server.once("error", reject);
        server.listen(socket, resolvePromise);
      });
    } finally {
      process.umask(oldUmask);
    }
    chmodSync(socket, 0o600);
    if (signal?.aborted) throw new Error("Service startup cancelled");
    server.stopWorkers = () => pool.stop();
    return server;
  } catch (error) {
    pool.stop();
    if (server?.listening) server.close();
    rmdirSync(guard);
    throw error;
  }
  finally {
    signal?.removeEventListener("abort", abort);
    if (server?.listening) server.once("close", () => rmdirSync(guard));
  }
}

if (process.argv[1] === workerFile && process.argv[2] === "--service-worker" && process.send) {
  // The watchdog inherits fd 4, the daemon's dedicated lifetime channel.
  // It is in this worker's process group, so that group cannot be recycled
  // while the watchdog can still signal it.
  const watchdog = spawn(process.execPath, [workerFile, "--service-watchdog", String(process.pid)], {
    stdio: [4, "pipe", "ignore"],
  });
  let completed = false;
  watchdog.once("error", () => { process.exitCode = 1; if (process.connected) process.disconnect(); });
  watchdog.once("close", (code) => {
    if (!completed || code !== 0) process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
  watchdog.stdout.once("data", () => {
    if (process.connected) process.send({ type: "ready" });
  });
  process.once("message", ({ store, operation, scope, id }) => {
    let message;
    try {
      const value = operation === "startup"
        ? withStoreLockTimeout(store, () => projectRecords(store).map(({ slug }) => slug), 3)
        : operation === "work" ? work(store, scope)
          : operation === "issue" ? issueWork(store, scope, id) : (() => { throw new Error("Invalid operation"); })();
      message = { type: "result", ok: true, value };
    } catch {
      message = { type: "result", ok: false };
    }
    completed = true;
    if (process.connected) process.send(message);
  });
}

if (process.argv[1] === workerFile && process.argv[2] === "--service-watchdog") {
  const group = Number(process.argv[3]);
  const terminate = () => { process.kill(-group, "SIGKILL"); };
  let disarmed = false;
  process.stdin.on("data", (bytes) => {
    if (bytes.toString() === "D") {
      disarmed = true;
      process.exit(0);
    } else terminate();
  });
  process.stdin.on("end", () => { if (!disarmed) terminate(); });
  process.stdin.on("error", () => { if (!disarmed) terminate(); });
  setTimeout(terminate, 4500);
  process.stdout.write("ready\n");
}
