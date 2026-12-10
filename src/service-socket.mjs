import { execFile, spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { withStoreLockTimeout } from "./store-init.mjs";
import { orderWork, projectRecords, readIssues, storePath } from "./work-query.mjs";

const maxBody = 16 * 1024;
const workerFile = fileURLToPath(import.meta.url);

function identityValue(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s,\x00-\x1f\x7f]/.test(value);
}

function tailscalePeer(ip) {
  return new Promise((resolvePromise, reject) => {
    execFile("tailscale", ["whois", "--json", "--proto=tcp", ip], {
      timeout: 3000, maxBuffer: 64 * 1024, killSignal: "SIGKILL", windowsHide: true,
    }, (error, stdout) => {
      if (error) { reject(error); return; }
      try {
        const result = JSON.parse(stdout);
        resolvePromise({ login: result?.UserProfile?.LoginName, deviceId: result?.Node?.StableID });
      } catch (parseError) { reject(parseError); }
    });
  });
}

function admission(ingress) {
  if (ingress === undefined) return null;
  if (!ingress || typeof ingress !== "object" || Array.isArray(ingress)) throw new Error("Invalid ingress configuration");
  if (ingress.mode === "local") {
    if (Object.keys(ingress).some((key) => key !== "mode")) throw new Error("Local ingress cannot configure tailnet identity");
    return null;
  }
  if (ingress.mode !== "tailscale" || !identityValue(ingress.login) ||
      !Array.isArray(ingress.devices) || ingress.devices.length === 0 ||
      ingress.devices.some((device) => !identityValue(device)) ||
      (ingress.resolvePeer !== undefined && typeof ingress.resolvePeer !== "function") ||
      Object.keys(ingress).some((key) => !["mode", "login", "devices", "resolvePeer"].includes(key))) {
    throw new Error("Invalid tailscale ingress configuration");
  }
  const expectedLogin = ingress.login;
  const devices = new Set(ingress.devices);
  const resolvePeer = ingress.resolvePeer ?? tailscalePeer;
  let active = 0;
  return async (req) => {
    const addresses = req.headersDistinct["x-forwarded-for"];
    const logins = req.headersDistinct["tailscale-user-login"];
    if (addresses?.length !== 1 || logins?.length !== 1) return false;
    const ip = addresses[0];
    if (!isIP(ip) || ip.includes("%") || !identityValue(logins[0]) || active >= 4) return false;
    active++;
    try {
      const peer = await resolvePeer(ip);
      return logins[0] === expectedLogin && peer?.login === expectedLogin &&
        typeof peer.deviceId === "string" && devices.has(peer.deviceId);
    } catch {
      return false;
    } finally {
      active--;
    }
  };
}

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

function work(store, project) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    if (!projects.some(({ slug }) => slug === project)) return null;
    const result = orderWork(readIssues(store, projects), project);
    const row = ({ id, name, priority, blocked }) => ({ id, name, priority, blocked });
    return { project: result.project, inProgress: result.inProgress.map(row), ready: result.ready.map(row) };
  }, 3);
}

// Each bounded worker uses the same lock and recovery path as local callers.
// A separate process keeps synchronous flock and filesystem work off the listener.
function workers(store) {
  const active = new Set();
  let stopping = false;
  function run(operation, project) {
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
          child.send({ store, operation, project }, (error) => { if (error) { failure = error; cancel(); } });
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

export async function startService({ store: configuredStore, socket, signal, ingress }) {
  const authorize = admission(ingress);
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
    await pool.run("startup").promise;
    if (signal?.aborted) throw new Error("Service startup cancelled");
    server = createServer({ connectionsCheckingInterval: 1000 }, (req, res) => {
      if (req.method !== "POST") { reply(res, 405, { error: "method_not_allowed" }); return; }
      if (req.url === "/v1/issue/claim") { reply(res, 403, { error: "session_unassociated" }); return; }
      if (req.url !== "/v1/work") { reply(res, 404, { error: "not_found" }); return; }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
        reply(res, 415, { error: "json_required" }); return;
      }
      readBody(req, res, async (body) => {
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).length !== 1 || typeof body.project !== "string" ||
            !/^[a-z0-9]+$/.test(body.project) || body.project === "global") {
          reply(res, 400, { error: "invalid_request" }); return;
        }
        if (authorize) {
          const allowed = await authorize(req);
          if (res.destroyed) return;
          if (!allowed) { reply(res, 403, { error: "ingress_denied" }); return; }
        }
        const task = pool.run("work", body.project);
        const cancelOnClose = () => { if (!res.writableFinished) task.cancel(); };
        res.once("close", cancelOnClose);
        try {
          const result = await task.promise;
          if (res.destroyed) return;
          if (!result) reply(res, 404, { error: "project_unregistered" });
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
  process.once("message", ({ store, operation, project }) => {
    let message;
    try {
      const value = operation === "startup"
        ? withStoreLockTimeout(store, () => { projectRecords(store); return true; }, 3)
        : operation === "work" ? work(store, project) : (() => { throw new Error("Invalid operation"); })();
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
