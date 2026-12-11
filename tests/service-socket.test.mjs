import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
const issueCli = join(root, "bin", "waystation-issue.mjs");
const service = join(root, "bin", "waystation-service.mjs");

function command(directory, env, executable, args, input) {
  const result = spawnSync(executable, args, {
    cwd: directory, env, input: input === undefined ? undefined : JSON.stringify(input),
    encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
  return result.stdout;
}

function post(socketPath, path, body, timeout = 2000) {
  return new Promise((resolvePromise, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolvePromise({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch (error) { reject(error); }
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error("service request timed out")));
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function bounded(promise, message, milliseconds = 5000) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(milliseconds, undefined, { signal: controller.signal }).then(() => { throw new Error(message); }),
    ]);
  } finally {
    controller.abort();
  }
}

test("socket service reads canonical project work and refuses unassociated claims", { timeout: 30000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ws-"));
  const store = join(directory, "store");
  const socket = join(directory, "s");
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local", WAYSTATION_INGRESS: "local" };
  delete env.WAYSTATION_TAILSCALE_LOGIN;
  delete env.WAYSTATION_TAILSCALE_DEVICES;
  delete env.WAYSTATION_SOCKET;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.WAYSTATION_TEST_PAUSE_AT;
  const run = (executable, args, input) => command(directory, env, executable, args, input);
  const issue = (operation, input) => JSON.parse(run(process.execPath, [issueCli, operation], input));
  let child;
  let exited;
  t.after(async () => {
    try {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        try {
          await bounded(exited, "service did not stop", 3000);
        } catch (error) {
          child.kill("SIGKILL");
          await bounded(exited, "service did not exit after SIGKILL", 3000);
          throw error;
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  run("git", ["init", "-q", repo]);
  run(process.execPath, [admin, "init"]);
  run(process.execPath, [admin, "register", "alpha", repo]);
  const ready = issue("create", { project: "alpha", type: "task", name: "Socket ready work", priority: "P1" });
  const current = issue("create", { project: "alpha", type: "task", name: "Socket current work" });
  issue("claim-if-ready", { id: current.id, session: "fixture-owner" });
  const issuePath = join(store, "issues", `${ready.id}.md`);
  const before = readFileSync(issuePath);

  // No arguments: the service launcher must consume these environment defaults.
  child = spawn(process.execPath, [service], {
    cwd: directory, env: { ...env, WAYSTATION_SOCKET: socket }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  exited = new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolvePromise({ code, signal }));
  });
  const startup = async () => {
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`service launcher exited before becoming ready:\n${output}`);
      }
      try { return await post(socket, "/v1/work", { project: "alpha" }); }
      catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
        await delay(50);
      }
    }
  };
  const work = await bounded(startup(), "service socket startup timed out");
  assert.equal(work.status, 200, JSON.stringify(work.body));
  assert.equal(work.body.project, "alpha");
  assert.deepEqual(work.body.ready, [{ id: ready.id, name: "Socket ready work", priority: "P1", blocked: false }]);
  assert.deepEqual(work.body.inProgress, [{ id: current.id, name: "Socket current work", priority: null, blocked: false }]);

  const unknown = await post(socket, "/v1/work", { project: "unregistered" });
  assert.ok(unknown.status >= 400, `unregistered project unexpectedly succeeded: ${JSON.stringify(unknown.body)}`);
  const claim = await post(socket, "/v1/issue/claim", {
    project: "alpha", session: "forged-session", id: ready.id,
  });
  assert.ok(claim.status >= 400, `unassociated claim unexpectedly succeeded: ${JSON.stringify(claim.body)}`);
  assert.deepEqual(readFileSync(issuePath), before, "unassociated claim must not mutate canonical authority");
});

// These fixtures use the same initialized authority and local issue CLI as the
// main contract, but each process and socket belongs to one disposable test.
function serviceFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "ws-"));
  const store = join(directory, "store");
  const repo = join(directory, "repo");
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local", WAYSTATION_INGRESS: "local" };
  delete env.WAYSTATION_TAILSCALE_LOGIN;
  delete env.WAYSTATION_TAILSCALE_DEVICES;
  delete env.WAYSTATION_SOCKET;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.WAYSTATION_TEST_PAUSE_AT;
  let serviceProcess;
  let serviceExit;
  let holder;
  let holderExit;
  const sockets = new Set();
  t.after(async () => {
    try {
      for (const socket of sockets) socket.destroy();
      if (holder) {
        holder.stdin.end();
        try { await bounded(holderExit, "lock holder did not exit", 3000); }
        catch (error) {
          holder.kill("SIGKILL");
          await bounded(holderExit, "lock holder did not exit after SIGKILL", 3000);
          throw error;
        }
      }
      if (serviceProcess) {
        if (serviceProcess.exitCode === null && serviceProcess.signalCode === null) serviceProcess.kill("SIGTERM");
        try { await bounded(serviceExit, "service did not exit", 3000); }
        catch (error) {
          serviceProcess.kill("SIGKILL");
          await bounded(serviceExit, "service did not exit after SIGKILL", 3000);
          throw error;
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  mkdirSync(repo);
  const run = (executable, args, input) => command(directory, env, executable, args, input);
  run("git", ["init", "-q", repo]);
  run(process.execPath, [admin, "init"]);
  run(process.execPath, [admin, "register", "alpha", repo]);
  const issue = JSON.parse(run(process.execPath, [issueCli, "create"], {
    project: "alpha", type: "task", name: "Lock fixture",
  }));
  const recordPath = join(store, "issues", `${issue.id}.md`);
  let output = "";
  const start = (socket) => {
    serviceProcess = spawn(process.execPath, [service], {
      cwd: directory, env: { ...env, WAYSTATION_SOCKET: socket }, stdio: ["ignore", "pipe", "pipe"],
    });
    serviceProcess.stdout.on("data", (chunk) => { output += chunk; });
    serviceProcess.stderr.on("data", (chunk) => { output += chunk; });
    serviceExit = new Promise((ok, fail) => {
      serviceProcess.once("error", fail);
      serviceProcess.once("close", (code, signal) => ok({ code, signal }));
    });
    return serviceExit;
  };
  const ready = async (socket) => {
    await bounded((async () => {
      for (;;) {
        if (serviceProcess.exitCode !== null || serviceProcess.signalCode !== null) {
          throw new Error(`service exited during startup:\n${output}`);
        }
        try {
          const response = await post(socket, "/v1/work", { project: "alpha" });
          assert.equal(response.status, 200);
          return;
        } catch (error) {
          if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
          await delay(50);
        }
      }
    })(), "service startup timed out");
  };
  const holdLock = async () => {
    const lock = join(directory, ".store.waystation.lock");
    holder = spawn("flock", ["--no-fork", "-x", lock, process.execPath, "-e",
      "process.stdout.write('locked\\n'); process.stdin.resume();"], {
      cwd: directory, env, stdio: ["pipe", "pipe", "pipe"],
    });
    let errors = "";
    holder.stderr.on("data", (chunk) => { errors += chunk; });
    holderExit = new Promise((ok, fail) => {
      holder.once("error", fail);
      holder.once("close", (code, signal) => ok({ code, signal }));
    });
    await bounded(Promise.race([
      new Promise((ok) => holder.stdout.once("data", ok)),
      holderExit.then((result) => { throw new Error(`lock holder exited: ${JSON.stringify(result)} ${errors}`); }),
    ]), "lock holder did not become ready");
  };
  return {
    directory, recordPath, start, ready, holdLock, sockets,
    get output() { return output; },
    get pid() { return serviceProcess.pid; },
    killService() { return serviceProcess.kill("SIGKILL"); },
  };
}

test("contended work times out without stalling unrelated requests or mutating authority", { timeout: 25000 }, async (t) => {
  const f = serviceFixture(t);
  const socket = join(f.directory, "s");
  f.start(socket);
  await f.ready(socket);
  const before = readFileSync(f.recordPath);
  await f.holdLock();
  // Allow the first connection to reach the listener before the independent
  // request. The lock itself is held until cleanup, not released on a timer.
  const pending = post(socket, "/v1/work", { project: "alpha" }, 8000)
    .then((value) => ({ value }), (error) => ({ error }));
  await delay(200);
  const unrelated = await bounded(post(socket, "/not-a-route", {}), "unrelated request stalled", 4000);
  assert.ok(unrelated.status >= 400, "unknown route must fail");
  const result = await bounded(pending, "work lock wait must be bounded", 7000);
  assert.ifError(result.error);
  assert.ok(result.value.status >= 400, "contended work must report a failure");
  assert.deepEqual(readFileSync(f.recordPath), before, "contended read must not mutate the authority record");
});

test("socket parent under a writable non-sticky ancestor is rejected", { timeout: 20000 }, async (t) => {
  const f = serviceFixture(t);
  const unsafe = join(f.directory, "unsafe");
  const parent = join(unsafe, "private");
  mkdirSync(unsafe);
  chmodSync(unsafe, 0o777);
  mkdirSync(parent, { mode: 0o700 });
  const result = await bounded(f.start(join(parent, "s")), "service accepted unsafe socket ancestry", 4000);
  assert.notEqual(result.code, 0, `unsafe socket ancestry must fail: ${f.output}`);
});

test("incomplete HTTP headers are closed near the service header deadline", { timeout: 25000 }, async (t) => {
  const f = serviceFixture(t);
  const path = join(f.directory, "s");
  f.start(path);
  await f.ready(path);
  const socket = createConnection({ path });
  f.sockets.add(socket);
  const closed = new Promise((ok, fail) => {
    socket.once("connect", () => socket.write("POST /v1/work HTTP/1.1\r\nHost: local\r\nX-Partial:"));
    socket.once("error", fail);
    socket.once("close", ok);
    // Drain a possible HTTP timeout response so the peer can close cleanly.
    socket.resume();
  });
  await bounded(closed, "incomplete headers remained open beyond the header deadline", 10000);
});

// Linux process start time prevents a recycled PID from being mistaken for one
// of this test's disposable processes.
function processInfo(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    return { pid, state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), start: fields[19], args };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}

function children(pid) {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/)
      .filter(Boolean).map(Number);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return [];
    throw error;
  }
}

function alive(identity) {
  const current = processInfo(identity.pid);
  return current && current.start === identity.start && current.state !== "Z";
}

async function until(check, message, milliseconds) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(20);
  }
  throw new Error(message);
}

test("abrupt daemon death cancels its contended worker and lock waiter", {
  skip: process.platform !== "linux" && "Linux /proc process inspection required",
  timeout: 20000,
}, async (t) => {
  const f = serviceFixture(t);
  const socket = join(f.directory, "s");
  const exited = f.start(socket);
  await f.ready(socket);
  await f.holdLock();
  const daemon = processInfo(f.pid);
  assert.ok(daemon && daemon.args.includes(service), "expected the test's own service process");
  const lockPath = join(f.directory, ".store.waystation.lock");
  const lockStat = statSync(lockPath);
  let worker;
  let waiter;
  const pending = post(socket, "/v1/work", { project: "alpha" }, 8000).catch(() => null);
  try {
    ({ worker, waiter } = await until(() => {
      for (const pid of children(daemon.pid)) {
        const candidate = processInfo(pid);
        if (!candidate || candidate.parent !== daemon.pid || candidate.group !== candidate.pid ||
            !candidate.args.includes("--service-worker") ||
            !candidate.args.includes(join(root, "src", "service-socket.mjs"))) continue;
        for (const child of children(candidate.pid)) {
          const flock = processInfo(child);
          if (!flock || flock.parent !== candidate.pid || flock.group !== candidate.pid ||
              !flock.args[0]?.endsWith("flock") || !flock.args.includes("3")) continue;
          try {
            const fd = statSync(`/proc/${flock.pid}/fd/3`);
            if (fd.dev === lockStat.dev && fd.ino === lockStat.ino) return { worker: candidate, waiter: flock };
          } catch (error) {
            if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
          }
        }
      }
      return null;
    }, "worker did not enter contention on the fixture's canonical lock", 1500));

    assert.ok(alive(daemon), "fixture daemon exited unexpectedly");
    assert.equal(f.killService(), true, "could not kill fixture daemon");
    await bounded(exited, "killed daemon did not exit", 1000);
    await until(() => !alive(worker) && !alive(waiter),
      "worker or flock waiter survived abrupt daemon death", 1200);
    await bounded(pending, "client did not observe daemon death", 1000);
  } finally {
    // Never signal an orphan by PID: it may have exited and been recycled.
    // The production worker has its own bounded flock wait, so leave the
    // fixture lock held while waiting for both observed processes to exit.
    if (worker && waiter) {
      await until(() => !alive(worker) && !alive(waiter), "orphan cleanup timed out", 5000);
    }
  }
});
