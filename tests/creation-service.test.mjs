import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, createServer } from "node:net";
import { basename, delimiter, dirname, join, win32 } from "node:path";
import test from "node:test";
import { fileURLToPath, urlToHttpOptions } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";
import { runIssueOperationLocked } from "../src/issue-store.mjs";
import { encodeProject } from "../src/project-records.mjs";
import { readStoreEpoch, withStoreLock } from "../src/store-init.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";

const cli = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
const adapter = fileURLToPath(new URL("../bin/waystation-herdr.mjs", import.meta.url));
const service = new URL("../src/service-socket.mjs", import.meta.url).href;
const exec = promisify(execFile);
const alphaOrigin = "github.com/example/alpha";
const betaOrigin = "github.com/example/beta";
const windowsRoot = "C:\\Work\\Alpha";
const windowsChild = `${windowsRoot}\\src`;
const windowsHead = `${windowsRoot}\\Src`;

function bounded(promise, milliseconds, message) {
  let timer;
  const deadline = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(message)), milliseconds); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function writeProbeGuard(file, callerDir, log) {
  writeFileSync(file, `
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { fileURLToPath } = require("node:url");
const { win32 } = require("node:path");
const { appendFileSync } = fs;
const caller = ${JSON.stringify(callerDir)};
const windows = ${JSON.stringify(windowsRoot.toLowerCase())};
function check(value) {
  if (value instanceof URL && value.protocol === "file:") value = fileURLToPath(value);
  if (Buffer.isBuffer(value)) value = value.toString();
  const windowsPath = typeof value === "string" && win32.isAbsolute(value) ? win32.normalize(value).toLowerCase() : "";
  if (value === caller || typeof value === "string" &&
      (value.startsWith(caller + "/") || windowsPath === windows || windowsPath.startsWith(windows + win32.sep))) {
    appendFileSync(${JSON.stringify(log)}, value + "\\n");
    throw new Error("The authority inspected a caller checkout");
  }
}
for (const name of ["access", "exists", "lstat", "open", "readdir", "readFile", "readlink", "realpath", "stat"]) {
  for (const [object, key] of [[fs, name], [fs, name + "Sync"], [fs.promises, name]]) {
    const original = object[key];
    if (typeof original !== "function") continue;
    const guarded = function (path, ...args) {
      check(path);
      return original.call(this, path, ...args);
    };
    if (typeof original.native === "function") {
      guarded.native = function (path, ...args) {
        check(path);
        return original.native.call(this, path, ...args);
      };
    }
    object[key] = guarded;
  }
}
syncBuiltinESMExports();
`);
}

function writeHerdr(file) {
  writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const stateFile = process.env.FIXTURE_HERDR_STATE;
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const root = ${JSON.stringify(windowsRoot)};
const alias = state.alias ?? "workstation";
const path = require("node:path").win32;
const normalize = (folder) => {
  const value = path.normalize(folder).replace(/[\\\\]+$/, "");
  return value[0].toUpperCase() + value.slice(1);
};
const command = args.slice(args.indexOf("--") + 1);
const folderArgs = command[3] === "--" ? command.slice(4) : command.slice(3);
if (args[0] === "server" && args[1] === "status") {
  console.log(JSON.stringify({ core: { id: state.localId } }));
} else if (args[0] === "machine" && args[1] === "ls") {
  console.log(JSON.stringify({ machines: [{ name: alias, id: state.remoteId, state: "connected", temporary: state.temporary ?? false }] }));
} else if (args[0] === "exec" && args.includes("--json") && args[args.indexOf("--on") + 1] === alias &&
    folderArgs.length === 1 && ["node", "bun", "node.exe", "bun.exe"].includes(path.basename(command[0])) &&
    command[1] === "-e" && [root, ${JSON.stringify(windowsChild)}, ${JSON.stringify(windowsHead)}].includes(normalize(folderArgs[0]))) {
  const cwd = args.includes("--cwd") ? args[args.indexOf("--cwd") + 1] : null;
  fs.appendFileSync(process.env.FIXTURE_HERDR_PROBES, JSON.stringify({ alias, cwd, folder: folderArgs[0] }) + "\\n");
  const proof = { root, systemId: state.reachedId ?? state.remoteId, origin: state.remoteOrigin };
  if (state.swapAfterProbe) fs.writeFileSync(stateFile, JSON.stringify({ ...state, remoteId: "replacement-core" }));
  console.log(JSON.stringify({
    stdout: state.probeTimedOut ? "" : Buffer.from(JSON.stringify(proof) + "\\n").toString("base64"),
    stderr: "", code: state.probeTimedOut ? 124 : 0, timed_out: state.probeTimedOut === true, truncated: false }));
} else process.exitCode = 2;
`, { mode: 0o755 });
}

function post(tls, action, body) {
  return postJSON(httpsRequest, {
    ...urlToHttpOptions(new URL(`/v1/creation/${action}`, tls.url)), ca: tls.ca, signal: AbortSignal.timeout(5000),
  }, body);
}

function postJSON(request, options, body) {
  return new Promise((done, fail) => {
    const req = request({
      ...options, method: "POST", headers: { "content-type": "application/json", ...options.headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => {
        try { done({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch (error) { fail(error); }
      });
    });
    req.on("error", fail);
    req.end(JSON.stringify(body));
  });
}

function writeFlockGate(file, socket) {
  writeFileSync(file, `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { connect } = require("node:net");
const socket = ${JSON.stringify(socket)};
function flock() {
  const delimiter = ${JSON.stringify(delimiter)};
  const PATH = process.env.PATH.split(delimiter).slice(1).join(delimiter);
  const result = spawnSync("flock", process.argv.slice(2), { env: { ...process.env, PATH }, stdio: [0, 1, 2, 3] });
  process.exitCode = result.status ?? 1;
}
if (!existsSync(socket)) {
  flock();
} else {
  const gate = connect(socket);
  let command = "";
  gate.setEncoding("utf8");
  gate.on("data", chunk => { command += chunk; });
  gate.on("end", () => {
    if (command === "release") flock();
    else process.exitCode = 1;
  });
}
`, { mode: 0o755 });
}

async function holdWorkerLocks(socket) {
  let entered = 0;
  let passNewLocks = false;
  const held = new Map();
  const server = createServer((connection) => {
    const index = ++entered;
    held.set(index, connection);
    connection.on("error", () => connection.destroy());
    connection.once("close", () => held.delete(index));
    if (passNewLocks) connection.end("release");
  });
  server.listen(socket);
  await once(server, "listening");
  let closed;
  return {
    get entered() { return entered; },
    get held() { return held.size; },
    async waitFor(count) {
      // Each gate connection comes from a dispatched worker reaching its store lock.
      while (entered < count) await once(server, "connection", { signal: AbortSignal.timeout(3000) });
    },
    releaseNewLocks() { passNewLocks = true; },
    release(index) {
      const connection = held.get(index);
      assert.ok(connection, `worker lock ${index} is not held`);
      connection.end("release");
    },
    finish(command = "release") {
      if (!closed) {
        closed = new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
        for (const connection of held.values()) {
          if (!connection.writableEnded) connection.end(command);
        }
        closed = bounded(closed, 5000, "worker lock gate did not close");
      }
      return closed;
    },
  };
}

async function fixture(t, {
  applicationWrite = true, observationWrite = false, seedMappings = true, gateWorkerLocks = false, alphaName,
  syntheticRepos = false,
} = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-creation-service-");
  const store = join(dir, "authority-store");
  const caller = join(dir, "caller");
  const socket = join(dir, "s");
  const callerBin = join(dir, "caller-bin");
  const authorityBin = join(dir, "authority-bin");
  const probes = join(dir, "authority-probes.log");
  const remoteProbes = join(dir, "remote-probes.log");
  const stateFile = join(dir, "herdr-state.json");
  const otherStateFile = join(dir, "other-herdr-state.json");
  const mappings = join(store, "creation-checkouts.json");
  const gateSocket = join(dir, "gate");
  let closeRelay, daemon, exited, ready, workerGate;
  const relaySockets = new Set();
  t.after(async () => {
    try {
      await workerGate?.finish();
    } finally {
      try {
        const closed = closeRelay?.();
        for (const socket of relaySockets) socket.destroy();
        if (closed) await bounded(closed, 5000, "creation HTTPS relay did not close");
      } finally {
        try {
          if (daemon) {
            if (daemon.connected) daemon.disconnect();
            let exit;
            try {
              exit = await bounded(exited, 5000, "creation authority did not exit after IPC shutdown");
            } catch (error) {
              daemon.kill("SIGKILL");
              await bounded(exited, 2000, "creation authority did not exit after SIGKILL");
              throw error;
            }
            if (ready) assert.deepEqual(exit, { code: 0, signal: null }, "creation authority must shut down cleanly");
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });
  for (const path of [caller, callerBin, authorityBin]) mkdirSync(path);
  const base = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "no-global-config") };
  const local = { ...base, WAYSTATION_MODE: "local", WAYSTATION_STORE: store };
  const run = (file, args, env = base) => exec(file, args, { cwd: dir, env, timeout: 10000, killSignal: "SIGKILL" });
  await run(process.execPath, [cli, "init"], local);
  async function repo(folder, origin) {
    await run("git", ["init", "-q", folder]);
    await run("git", ["-C", folder, "remote", "add", "origin", `https://${origin}.git`]);
  }
  for (const [project, origin] of [["alpha", alphaOrigin], ["beta", betaOrigin]]) {
    const registered = join(dir, `registered-${project}`);
    const name = project === "alpha" ? alphaName : undefined;
    if (syntheticRepos) {
      writeFileSync(join(store, "projects", `${project}.md`),
        encodeProject({ slug: project, common: join(registered, ".git"), github: origin, name }), { mode: 0o600 });
    } else {
      await repo(registered, origin);
      await run(process.execPath, [cli, "register", project, registered, ...(name ? ["--name", name] : [])], local);
    }
  }
  const alpha = join(caller, "alpha");
  const beta = join(caller, "beta");
  const childFolder = join(alpha, "src");
  if (!syntheticRepos) {
    await repo(alpha, alphaOrigin);
    await repo(beta, betaOrigin);
    mkdirSync(childFolder);
  }
  const alphaRow = { project: "alpha", systemId: "linux-core", folder: alpha };
  const betaRow = { project: "beta", systemId: "linux-core", folder: beta };
  const remoteRow = { project: "alpha", systemId: "windows-core", folder: windowsRoot };
  // Read cases use legacy rows; remember cases start without any saved spaces.
  const stored = seedMappings ? JSON.stringify({ version: 1, checkouts: [
    { ...alphaRow, github: alphaOrigin }, { ...betaRow, github: betaOrigin }, { ...remoteRow, github: alphaOrigin },
  ] }) + "\n" : null;
  if (stored !== null) writeFileSync(mappings, stored, { mode: 0o600 });
  const savedFiles = () => Object.fromEntries(readdirSync(store, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => [entry.name, readFileSync(join(store, entry.name))]));
  const state = (changes = {}, path = stateFile) => writeFileSync(path, JSON.stringify({
    localId: "linux-core", remoteId: "windows-core", remoteOrigin: alphaOrigin, ...changes,
  }));
  state();
  state({ localId: "other-client-core", alias: "windows-at-desk" }, otherStateFile);
  writeHerdr(join(callerBin, "hc"));
  for (const program of ["git", "hc"]) {
    writeFileSync(join(authorityBin, program), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(probes)}, ${JSON.stringify(program)} + "\\n");
process.exitCode = 2;
`, { mode: 0o755 });
  }
  if (gateWorkerLocks) writeFlockGate(join(authorityBin, "flock"), gateSocket);
  const guard = join(dir, "guard.cjs");
  writeProbeGuard(guard, caller, probes);
  daemon = spawn(process.execPath, ["--input-type=module", "-e", `
    import { startService } from ${JSON.stringify(service)};
    const server = await startService({
      store: process.argv[1], socket: process.argv[2],
      applicationWrite: ${applicationWrite}, observationWrite: ${observationWrite},
    });
    if (${gateWorkerLocks}) server.on("request", (req, res) => {
      const id = req.headers["x-fixture-request"];
      if (!id) return;
      const notify = (event) => {
        if (process.connected) process.send({ event, id, replied: res.headersSent }, () => {});
      };
      // These listeners run after the service's own body and cancellation handlers.
      req.once("end", () => {
        res.once("close", () => notify("closed"));
        // Give immediate rejections a turn to send headers before sampling.
        setImmediate(() => {
          if (req.headers["x-fixture-withhold-close"] === "1" && !res.headersSent) {
            // Destroy the real socket, but withhold the response close event
            // so dispatch must notice the destroyed socket itself.
            const emit = res.emit;
            res.emit = function (event, ...args) {
              return event === "close" ? false : emit.call(this, event, ...args);
            };
            req.socket.destroy();
          }
          notify("handled");
        });
      });
    });
    process.once("disconnect", () => {
      server.stopWorkers();
      server.closeIdleConnections();
      server.close((error) => {
        if (error) {
          console.error(error);
          process.exitCode = 1;
        }
      });
    });
    process.send("ready");
  `, store, socket], { cwd: dir, env: { ...base, PATH: `${authorityBin}:${base.PATH}`, NODE_OPTIONS: `--require=${guard}` },
    stdio: ["ignore", "ignore", "inherit", "ipc"] });
  // Parent-initiated IPC disconnect can leave ChildProcess's "close" accounting
  // waiting for IPC EOF even after the child exits. No stdio pipes need draining.
  exited = new Promise((done) => {
    daemon.once("exit", (code, signal) => done({ code, signal }));
    daemon.once("error", (error) => done({ error }));
  });
  await Promise.race([
    once(daemon, "message", { signal: AbortSignal.timeout(10000) }).then(([message]) => assert.equal(message, "ready")),
    exited.then((exit) => assert.fail(`creation authority exited before listening: ${JSON.stringify(exit)}`)),
  ]);
  ready = true;
  const initialFiles = savedFiles();
  const workerEvents = new EventEmitter();
  daemon.on("message", ({ event, id, replied }) => workerEvents.emit(`${event}:${id}`, replied));
  let workerRequestId = 0;
  function beginWorkerRequest(path, body, { withholdClose = false } = {}) {
    assert.equal(gateWorkerLocks, true);
    const id = String(++workerRequestId);
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(6500);
    const handled = once(workerEvents, `handled:${id}`, { signal: timeout }).then(([replied]) => replied);
    const result = postJSON(httpRequest, {
      socketPath: socket, path, agent: false, headers: {
        "x-fixture-request": id, ...(withholdClose ? { "x-fixture-withhold-close": "1" } : {}),
      },
      signal: AbortSignal.any([timeout, controller.signal]),
    }, body);
    // The caller may inspect other requests first while observing this one.
    void result.catch(() => {});
    return {
      handled, result,
      async disconnect() {
        const closed = once(workerEvents, `closed:${id}`, { signal: timeout });
        controller.abort();
        await closed;
      },
    };
  }

  const requests = [];
  let beforeReply;
  // Register the relay's close callback with our ordered, bounded teardown.
  const tls = await startHttpsFixture({ after(close) { closeRelay = close; } }, dir, {
    async handler(req, res) {
      const connection = req.socket;
      if (!relaySockets.has(connection)) {
        relaySockets.add(connection);
        connection.once("close", () => relaySockets.delete(connection));
      }
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const rememberFields = req.url === "/v1/creation/remember" ? req.headers["waystation-creation-fields"] : undefined;
        requests.push({ method: req.method, path: req.url, body: JSON.parse(bytes.toString()),
          ...(rememberFields === undefined ? {} : { rememberFields }) });
        const upstream = httpRequest({
          socketPath: socket, path: req.url, method: req.method, headers: req.headers, agent: false,
          signal: AbortSignal.timeout(6000),
        }, (response) => {
          response.on("error", (error) => res.destroy(error));
          const replacement = beforeReply?.(req.url, response.statusCode);
          if (replacement === false) {
            res.destroy();
            response.destroy();
            return;
          }
          if (replacement) {
            res.writeHead(replacement.status, { "content-type": "application/json" });
            res.end(JSON.stringify(replacement.body));
            response.resume();
            return;
          }
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        });
        upstream.on("error", (error) => res.destroy(error));
        res.once("close", () => upstream.destroy());
        upstream.end(bytes);
      } catch (error) {
        res.destroy(error);
      }
    },
  });
  const decoy = join(dir, "client-must-not-use-store");
  const client = { ...base, PATH: `${callerBin}:${base.PATH}`, FIXTURE_HERDR_STATE: stateFile, FIXTURE_HERDR_PROBES: remoteProbes,
    WAYSTATION_STORE: decoy, NODE_EXTRA_CA_CERTS: tls.caFile };
  const command = (args, project = "alpha") => run(process.execPath, [cli, "creation", ...args], {
    ...client, WAYSTATION_MODE: "service", WAYSTATION_URL: tls.url, WAYSTATION_PROJECT: project,
  });
  const invoke = async (operation, params, project, env = client) => {
    const response = await run(process.execPath, [adapter, JSON.stringify({ url: tls.url, operation, params, project })], env)
      .catch((error) => {
        if (typeof error.code !== "number") throw error;
        return error;
      });
    assert.notEqual(response.stdout, "", `${operation}: ${response.stderr}`);
    const envelope = JSON.parse(response.stdout);
    if (envelope?.ok === true) assert.equal(response.code ?? 0, 0, response.stderr);
    return envelope;
  };
  const noProbesOrFallback = () => {
    assert.equal(existsSync(probes) ? readFileSync(probes, "utf8") : "", "", "authority probed a checkout or Herdr route");
    assert.equal(existsSync(decoy), false, "client touched a local fallback store");
  };
  const noSideEffects = () => {
    noProbesOrFallback();
    assert.deepEqual(savedFiles(), initialFiles, "a rejected or read-only service command modified the mapping");
  };
  return {
    store, tls, requests, command, invoke, state, run, childFolder, alphaRow, betaRow, remoteRow,
    renameProject: (oldId, newId, name) => run(process.execPath,
      [cli, "rename-project", oldId, newId, ...(name === undefined ? [] : ["--name", name])], local),
    savedFiles, noSideEffects, noProbesOrFallback,
    remoteProbes: () => readFileSync(remoteProbes, "utf8").trim().split("\n").map(JSON.parse),
    other: (operation, params, project) => invoke(operation, params, project, { ...client, FIXTURE_HERDR_STATE: otherStateFile }),
    beforeReply(callback) { beforeReply = callback; },
    beginWorkerRequest,
    stopWorkers() { daemon.disconnect(); },
    async holdWorkerLocks() {
      assert.equal(gateWorkerLocks, true);
      assert.equal(workerGate, undefined);
      workerGate = await holdWorkerLocks(gateSocket);
      return workerGate;
    },
  };
}

async function json(result) {
  return JSON.parse((await result).stdout);
}

function ok(reply, result) {
  assert.deepEqual(reply, { ok: true, result });
}

function denied(reply, code) {
  assert.equal(reply?.ok, false, JSON.stringify(reply));
  assert.match(reply.error?.code ?? "", /\S/);
  if (code !== undefined) assert.equal(reply.error.code, code, JSON.stringify(reply));
  assert.match(reply.error?.message ?? "", /\S/);
}

function clientError(result) {
  return assert.rejects(result, (error) => {
    assert.equal(error.code, 1, error.stderr);
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /\S/);
    return true;
  });
}

test("creation CLI and adapter read the real HTTPS authority within the configured project", { timeout: 45000 }, async (t) => {
  const alphaName = "Alpha Studio & Research";
  const f = await fixture(t, { alphaName });
  const sort = ({ checkouts }) => ({ checkouts: [...checkouts].sort((a, b) =>
    a.project.localeCompare(b.project) || a.systemId.localeCompare(b.systemId)) });
  const alpha = { checkouts: [f.alphaRow, f.remoteRow] };
  assert.deepEqual(sort(await json(f.command(["list"]))), alpha);
  assert.deepEqual(await json(f.command(["list"], "beta")), { checkouts: [f.betaRow] });
  const all = await f.invoke("creation.list", {});
  assert.equal(all.ok, true, JSON.stringify(all));
  assert.deepEqual(all.result.projectNames, { alpha: alphaName }, "checkout labels are keyed by canonical project ID");
  ok({ ...all, result: sort(all.result) }, { checkouts: [f.alphaRow, f.remoteRow, f.betaRow] });
  const scoped = await f.invoke("creation.list", {}, "alpha");
  assert.equal(scoped.ok, true, JSON.stringify(scoped));
  assert.deepEqual(scoped.result.projectNames, { alpha: alphaName });
  ok({ ...scoped, result: sort(scoped.result) }, alpha);
  const unnamed = await f.invoke("creation.list", {}, "beta");
  assert.equal(unnamed.ok, true, JSON.stringify(unnamed));
  assert.deepEqual(unnamed.result.checkouts, [f.betaRow]);
  assert.deepEqual(unnamed.result.projectNames ?? {}, {}, "the unnamed scope must not expose other project names");

  const identify = { folder: f.childFolder, machine: null, systemId: "linux-core" };
  const identifyArgs = ["identify", "--folder", identify.folder, "--system-id", identify.systemId];
  assert.deepEqual(await json(f.command(identifyArgs)), { project: "alpha" });
  const beforeIdentify = f.requests.length;
  ok(await f.invoke("creation.identify", identify), { project: "alpha", root: f.alphaRow.folder });
  assert.deepEqual(f.requests.slice(beforeIdentify).map(({ method, path, body }) => ({ method, path, body })), [
    { method: "POST", path: "/v1/creation/identify", body: { repository: alphaOrigin } },
  ], "the Git root is local adapter output, not part of the authority request");
  denied(await f.invoke("creation.identify", identify, "beta"));
  await clientError(f.command(identifyArgs, "beta"));

  const local = { ...f.alphaRow, machine: null };
  const { projectName: _name, ...cliCheckout } = await json(f.command(["resolve", "alpha", "linux-core"]));
  assert.deepEqual(cliCheckout, local);
  ok(await f.invoke("creation.resolve", { project: "alpha", systemId: "linux-core" }, "alpha"),
    { ...local, projectName: alphaName });
  ok(await f.invoke("creation.resolve", { project: "alpha", systemId: "windows-core" }),
    { ...f.remoteRow, machine: "workstation", projectName: alphaName });
  denied(await f.invoke("creation.resolve", { project: "beta", systemId: "linux-core" }, "alpha"));
  await clientError(f.command(["resolve", "beta", "linux-core"]));

  assert.ok(f.requests.some(({ method, path, body }) => method === "POST" && path === "/v1/creation/identify" &&
    body.repository === alphaOrigin), "the client must send its verified canonical Git identity");
  for (const { path, body } of f.requests) {
    assert.ok(path.startsWith("/v1/creation/"), path);
    assert.ok(!Object.hasOwn(body, "folder") && !Object.hasOwn(body, "machine"), JSON.stringify(body));
  }
  f.noSideEffects();
});

test("verified remember and resolve return the current Creation name without an inventory read", { timeout: 45000 }, async t => {
  const f = await fixture(t, { seedMappings: false, alphaName: "First Studio" });
  const target = { systemId: f.alphaRow.systemId, folder: f.alphaRow.folder, machine: null };
  let from = f.requests.length;
  ok(await f.invoke("creation.remember", target), { ...f.alphaRow, projectName: "First Studio" });
  assert.deepEqual(f.requests.slice(from), [{
    method: "POST", path: "/v1/creation/remember",
    body: { repository: alphaOrigin, systemId: target.systemId, folder: target.folder },
    rememberFields: "projectName",
  }]);

  await f.renameProject("alpha", "ap", "Renamed Studio");
  from = f.requests.length;
  const cached = { project: "alpha", systemId: target.systemId, folder: target.folder };
  assert.deepEqual(await f.invoke("creation.resolve", cached, "alpha"), {
    ok: true, requestedProject: "alpha",
    result: { ...target, project: "ap", projectName: "Renamed Studio" },
  });
  assert.deepEqual(f.requests.slice(from), [{
    method: "POST", path: "/v1/creation/resolve", body: cached,
  }], "resolve uses the cached selector and needs no inventory request");
  f.noProbesOrFallback();
});

test("named Creation remember keeps the exact legacy reply unless the adapter opts in", { timeout: 45000 }, async t => {
  const projectName = "Workshop Studio";
  const f = await fixture(t, { seedMappings: false, alphaName: projectName, syntheticRepos: true });
  const { folder, systemId } = f.remoteRow;
  const body = { repository: alphaOrigin, systemId, folder };
  const before = f.savedFiles();
  assert.deepEqual(await post(f.tls, "remember", body), { status: 200, body: f.remoteRow },
    "legacy clients treat any fourth response field as an unknown write outcome");
  const saved = f.savedFiles();
  assert.notDeepEqual(saved, before, "the legacy write persisted the checkout");

  ok(await f.invoke("creation.remember", { folder, systemId, machine: "workstation" }),
    { ...f.remoteRow, projectName });
  const request = { method: "POST", path: "/v1/creation/remember", body };
  assert.deepEqual(f.requests, [request, { ...request, rememberFields: "projectName" }],
    "the modern adapter opts in with a header, not a change to the write body or a follow-up read");
  assert.deepEqual(f.savedFiles(), saved, "the identical modern remember does not change the saved checkout");
  f.noProbesOrFallback();
});

test("large Creation inventory omits optional names without raising the client response limit", { timeout: 45000 }, async t => {
  const f = await fixture(t, { seedMappings: false });
  const limit = 1024 * 1024;
  const records = Array.from({ length: 64 }, (_, index) => {
    const slug = `bulk${index}`;
    return { slug, common: join(f.store, "synthetic", slug), github: `github.com/example/${slug}`,
      name: `${slug} `.padEnd(256, "N") };
  });
  const history = {
    version: 2,
    checkouts: Array.from({ length: 160 }, (_, index) => {
      const { slug, github } = records[index % records.length];
      return { project: slug, github, systemId: `core${index}`, folder: "/" };
    }),
  };
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const fill = "é".repeat(Math.floor((limit - 256 - bytes(history)) / (2 * history.checkouts.length)));
  for (const row of history.checkouts) row.folder += fill;
  const checkouts = history.checkouts.map(({ project, systemId, folder }) => ({ project, systemId, folder }));
  const projectNames = Object.fromEntries(records.map(({ slug, name }) => [slug, name]));
  const oversized = { checkouts, projectNames };
  assert.ok(bytes(history) < limit, "the seeded history fits its own storage limit");
  assert.ok(bytes({ checkouts }) < limit, "the list without names fits the response limit");
  assert.ok(bytes(oversized) > limit, "the optional names alone push the response over the cap");

  // Registrations with pinned GitHub identities need no Git repositories or checkout paths.
  withStoreLock(f.store, () => {
    for (const record of records) {
      writeFileSync(join(f.store, "projects", `${record.slug}.md`), encodeProject(record), { mode: 0o600 });
    }
    writeFileSync(join(f.store, "creation-checkouts-v2.json"), JSON.stringify(history), { mode: 0o600 });
  });
  const listed = await f.invoke("creation.list", {});
  assert.equal(listed.ok, true, JSON.stringify(listed.error));
  assert.deepEqual(listed.result.checkouts, checkouts);
  assert.deepEqual(listed.result.projectNames ?? {}, {});

  let oversizedSent = false;
  f.beforeReply((path, status) => {
    if (path !== "/v1/creation/list" || status !== 200) return;
    oversizedSent = true;
    return { status, body: oversized };
  });
  denied(await f.invoke("creation.list", {}), "service_error");
  assert.equal(oversizedSent, true, "the client rejected an oversized successful response");
  f.noProbesOrFallback();
});

test("430-R4 Herdr adapter resolves an explicit canonical checkout inside its old configured project", { timeout: 45000 }, async (t) => {
  const f = await fixture(t);
  await f.renameProject("alpha", "ap");
  const resolve = (project, systemId, configured) => f.invoke("creation.resolve", { project, systemId }, configured);
  const beta = { ...f.betaRow, machine: null };
  ok(await resolve("beta", beta.systemId, "beta"), beta);
  denied(await resolve("beta", beta.systemId, "alpha"));
  ok(await resolve("ap", f.alphaRow.systemId, "alpha"),
    { ...f.alphaRow, project: "ap", machine: null, projectName: "alpha" });
});

function herdrClients(f) {
  const context = vm.createContext({ URL });
  const config = { command: adapter, args: [], url: f.tls.url, project: "alpha" };
  const api = {
    checking: () => false,
    async exec(file, args) {
      assert.equal(file, adapter);
      const { url, operation, params, project } = JSON.parse(args.at(-1));
      assert.equal(url, f.tls.url);
      const reply = await f.invoke(operation, params, project);
      return { code: 0, stdout: JSON.stringify(reply) };
    },
    closeOverlay() {},
    hc() {},
    home: () => "/fixture/home",
    layout: () => ({
      spaces: { content: { mod: "waystation-creations", props: { part: "spaces", waystationService: config } } },
      sidebar: {}, wick: {},
    }),
    layoutOptions: () => ({}),
    machines() { return []; },
    notify() { assert.fail("The client and detail overlay must not post Herdr notifications"); },
    openOverlay() {},
    panes() { return []; },
    run(command) { assert.fail(`The client and detail overlay must not run Herdr commands: ${command}`); },
    spaces() { return []; },
    shared: () => null,
    setShared() { assert.fail("The client and detail overlay must not publish shared state"); },
    window() { return { platform: "linux" }; },
  };
  let sequence = 0;
  const stubs = new Map(Object.entries({
    herdr: api,
    crypto: { createHash, randomUUID: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}` },
    "gpui-kit": { div() {} },
    "gpui-base": { Button: {}, h_flex() {}, ScrollHandle: { new: () => ({}) }, TextView: {}, v_flex() {} },
    "./sidebar.js": {
      findNode: (root, id) => root[id], PANEL_HEADER: 26, previewArt() {}, previewArtSlot() {},
      sectionIcon() {}, sectionTitle() {}, SidebarPanelHeight: class {},
    },
    "./menus.js": { icon() {} },
    "./observations.js": { displayText: (text) => text },
  }));
  const modules = new Map();
  function moduleFor(name) {
    if (modules.has(name)) return modules.get(name);
    const exports = stubs.get(name);
    let mod;
    if (exports) {
      mod = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      }, { context });
    } else {
      assert.match(name, /^\.\/(?:cached-icons|creation-cli|wick-cli|wick-sidebar|observation-cli)\.js$/);
      const source = new URL(`../herdr/mods/waystation-creations/${name.slice(2)}`, import.meta.url);
      mod = new vm.SourceTextModule(readFileSync(source, "utf8"), { context, identifier: source.href });
    }
    modules.set(name, mod);
    return mod;
  }
  return {
    config, current: () => true,
    async load(name) {
      const mod = moduleFor(`./${name}.js`);
      if (mod.status === "unlinked") await mod.link(moduleFor);
      if (mod.status === "linked") await mod.evaluate();
      return mod.namespace;
    },
  };
}

test("430-R4 Herdr creation client uses canonical inventory and checkout with an old configured project", { timeout: 45000 }, async (t) => {
  const f = await fixture(t);
  const host = herdrClients(f);
  const { registeredProjects, serviceRequest, creationClient } = await host.load("creation-cli");
  const service = host.config;
  const current = () => true;
  const ask = serviceRequest(service, current);
  const client = creationClient(service, current);
  assert.deepEqual(Array.from(await registeredProjects(service, ask)), ["alpha"]);

  await f.renameProject("alpha", "ap");
  assert.deepEqual(Array.from(await registeredProjects(service, ask)), ["ap"]);
  const rows = Array.from((await client.list()).values(), (row) => ({ ...row }));
  assert.deepEqual(rows.sort((a, b) => a.systemId.localeCompare(b.systemId)),
    [{ ...f.alphaRow, project: "ap" }, { ...f.remoteRow, project: "ap" }]);
  const local = rows.find(({ systemId }) => systemId === f.alphaRow.systemId);
  assert.deepEqual({ ...await client.resolve(local) }, { ...local, machine: null });
  await assert.rejects(client.resolve(f.betaRow));
});

test("430-R4 Herdr resolves a cached checkout after rename without a follow-up inventory request", { timeout: 45000 }, async (t) => {
  const f = await fixture(t);
  const host = herdrClients(f);
  const { creationClient } = await host.load("creation-cli");
  const { project: pinnedProject, ...unpinnedConfig } = host.config;
  const unpinned = creationClient(unpinnedConfig, host.current);
  const pinned = creationClient(host.config, host.current);
  const cached = Array.from((await unpinned.list()).values()).find(({ project, systemId }) =>
    project === pinnedProject && systemId === f.alphaRow.systemId);
  assert.deepEqual({ ...cached }, f.alphaRow);
  await f.renameProject("alpha", "ap");

  for (const [scope, client] of [["unpinned", unpinned], ["pinned", pinned]]) {
    await t.test(scope, async () => {
      const from = f.requests.length;
      try {
        assert.deepEqual({ ...await client.resolve(cached) }, { ...f.alphaRow, project: "ap", machine: null });
      } finally {
        assert.deepEqual(f.requests.slice(from), [{
          method: "POST", path: "/v1/creation/resolve",
          body: { project: "alpha", systemId: f.alphaRow.systemId, folder: f.alphaRow.folder },
        }], "the adapter's verified resolve must be the only authority request");
      }
    });
  }
});

test("430-R4 Herdr Wick and Observation clients keep canonical requests within the old configured scope", { timeout: 60000 }, async (t) => {
  const f = await fixture(t, { observationWrite: true });
  const wickState = join(dirname(f.store), `.${basename(f.store)}.wick`);
  mkdirSync(wickState, { mode: 0o700 });
  const epoch = readStoreEpoch(f.store);
  const seed = (project, status, name) => withStoreLock(f.store, () =>
    runIssueOperationLocked(f.store, "create", { project, type: "task", status, name }));
  function recommendation(project) {
    const task = seed(project, "open", `${project} task`);
    const text = `Start with ${task.id}.`;
    writeFileSync(join(wickState, `${project}.json`), JSON.stringify({
      version: 1, epoch, answer: { fingerprint: "0".repeat(64), text }, attempt: null,
    }), { mode: 0o600 });
    return { task, text, note: seed(project, "observation", `${project} observation`) };
  }
  const alpha = recommendation("alpha");
  const beta = recommendation("beta");
  const taskId = alpha.task.id.replace(/^alpha-/, "ap-");
  const noteId = alpha.note.id.replace(/^alpha-/, "ap-");
  await f.renameProject("alpha", "ap");

  const host = herdrClients(f);
  const { wickClient } = await host.load("wick-cli");
  const { observationClient } = await host.load("observation-cli");
  const wick = wickClient(host.config, host.current);
  const observation = observationClient(host.config, host.current);
  const direct = (operation, params, configured = "alpha") => f.invoke(operation, params, configured);

  await t.test("direct adapter dispatch accepts ap and excludes an independently registered beta", async (t) => {
    for (const [operation, selected, foreign] of [
      ["wick.latest", { project: "ap" }, { project: "beta" }],
      ["wick.issue", { project: "ap", id: taskId }, { project: "beta", id: beta.task.id }],
      ["observation.list", { project: "ap" }, { project: "beta" }],
      ["observation.get", { project: "ap", id: noteId }, { project: "beta", id: beta.note.id }],
    ]) {
      await t.test(operation, async () => {
        const canonical = await direct(operation, selected, "ap");
        assert.equal(canonical.ok, true, JSON.stringify(canonical));
        const unrelated = await direct(operation, foreign, "beta");
        assert.equal(unrelated.ok, true, JSON.stringify(unrelated));
        denied(await direct(operation, foreign));
        assert.deepEqual(await direct(operation, selected), canonical);
      });
    }
  });

  await t.test("Wick latest returns the saved recommendation and canonical link", async () => {
    await assert.rejects(wick.latest("beta"));
    const answer = await wick.latest("ap");
    assert.equal(answer?.text, alpha.text);
    assert.deepEqual(Array.from(answer.issueIds), [taskId]);
  });

  await t.test("Wick issue details accept the canonical link", async () => {
    await assert.rejects(wick.issue("beta", beta.task.id));
    const issue = await wick.issue("ap", taskId);
    assert.equal(issue.id, taskId);
    assert.equal(issue.name, alpha.task.name);
  });

  await t.test("Observation overview returns only the canonical project's row", async () => {
    const expected = { id: noteId, project: "ap", name: alpha.note.name };
    const directOverview = await direct("observation.overview", {});
    assert.equal(directOverview.ok, true, JSON.stringify(directOverview));
    assert.equal(directOverview.result.total, 1);
    assert.deepEqual(directOverview.result.observations.map(({ revision, status, ...row }) => row), [expected]);
    const overview = await observation.overview();
    assert.equal(overview.total, 1);
    assert.deepEqual(Array.from(overview.rows, ({ revision, ...row }) => row), [expected]);
  });

  await t.test("Observation list and detail accept the canonical project", async () => {
    await assert.rejects(observation.list("beta"));
    await assert.rejects(observation.get("beta", beta.note.id));
    const list = Array.from(await observation.list("ap"), (row) => ({ ...row }));
    assert.deepEqual(list.map(({ revision, ...row }) => row), [{ id: noteId, name: alpha.note.name }]);
    assert.deepEqual({ ...await observation.get("ap", noteId) }, list[0]);
  });

  await t.test("Observation writes work in the canonical project without permitting unrelated writes", async () => {
    await assert.rejects(observation.create("beta", "Must not be saved"));
    await assert.rejects(observation.patch("beta", beta.note, "Must not change"));
    const foreign = await direct("observation.list", { project: "beta" }, "beta");
    assert.equal(foreign.ok, true, JSON.stringify(foreign));
    assert.deepEqual(foreign.result.observations.map(({ id, name }) => ({ id, name })),
      [{ id: beta.note.id, name: beta.note.name }]);

    const created = await observation.create("ap", "Created after rename");
    assert.match(created.id, /^ap-/);
    const updated = await observation.patch("ap", created, "Edited after rename");
    assert.equal(updated.id, created.id);
    assert.equal(updated.name, "Edited after rename");
    assert.notEqual(updated.revision, created.revision);
  });

  await t.test("Wick detail overlay opens the canonical recommendation without revealing beta", async () => {
    const { WickDetail } = await host.load("wick-sidebar");
    async function open(project) {
      const pending = [];
      const cx = {
        focus_handle: () => ({}),
        notify() {},
        spawn: (work) => pending.push(work(cx)),
        timer: { every: () => ({ cancel() {} }) },
      };
      const detail = new WickDetail({ project, overlay: "fixture", waystationService: host.config }, cx);
      await Promise.all(pending);
      return detail.answer;
    }
    assert.equal(await open("beta"), undefined);
    assert.equal((await open("ap"))?.text, alpha.text);
  });
});

test("the creation authority treats folders as record keys and does not inspect them", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await post(f.tls, "identify", { project: "alpha", repository: alphaOrigin }),
    { status: 200, body: { project: "alpha" } });
  assert.deepEqual(await post(f.tls, "resolve", { project: "alpha", systemId: "linux-core" }),
    { status: 200, body: { ...f.alphaRow, repository: alphaOrigin } });
  for (const [operation, body] of [
    ["identify", { project: "beta", repository: alphaOrigin }],
    ["identify", { project: "alpha", repository: alphaOrigin, folder: f.childFolder, machine: null, systemId: "linux-core" }],
    ["identify", { project: "alpha", folder: f.childFolder, machine: null, systemId: "linux-core" }],
    ["resolve", { project: "alpha", systemId: "linux-core", folder: f.childFolder }],
    ["remember", { project: "alpha", repository: alphaOrigin, systemId: "linux-core", folder: f.childFolder, machine: null }],
    ["remember", { project: "beta", repository: alphaOrigin, systemId: "linux-core", folder: f.childFolder }],
    ["remember", { repository: "github.com/example/unknown", systemId: "linux-core", folder: f.childFolder }],
    ["remember", { repository: alphaOrigin, systemId: "linux-core", folder: "relative/alpha" }],
  ]) {
    const result = await post(f.tls, operation, body);
    assert.ok(result.status >= 400 && result.status < 500, `${operation}: ${JSON.stringify(result)}`);
    assert.ok(!JSON.stringify(result.body).includes(f.childFolder), "error disclosed a caller path");
  }
  f.noSideEffects();
});

test("remember preserves observed directories across clients and resolves using the reopening client's route", { timeout: 45000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false });
  const local = { folder: f.childFolder, machine: null, systemId: "linux-core" };
  const otherLocal = { ...local, folder: f.alphaRow.folder };
  const remote = { folder: windowsChild, machine: "workstation", systemId: "windows-core" };
  const localRow = { ...f.alphaRow, folder: local.folder };
  const remoteRow = { ...f.remoteRow, folder: remote.folder };
  ok(await f.other("creation.list", {}), { checkouts: [] });
  ok(await f.invoke("creation.identify", local), { project: "alpha", root: f.alphaRow.folder });
  ok(await f.other("creation.list", {}), { checkouts: [] });

  denied(await f.invoke("creation.remember", local, "beta"));
  const beforeMismatch = f.requests.filter(({ path }) => path === "/v1/creation/remember").length;
  denied(await f.invoke("creation.remember", { ...local, systemId: "wrong-core" }));
  assert.equal(f.requests.filter(({ path }) => path === "/v1/creation/remember").length, beforeMismatch,
    "a failed client core check must not submit a remembered path");
  f.state({ swapAfterProbe: true });
  denied(await f.invoke("creation.remember", remote));
  assert.equal(f.requests.filter(({ path }) => path === "/v1/creation/remember").length, beforeMismatch,
    "a route changed during client verification must not submit a remembered path");
  f.state({ temporary: true });
  denied(await f.invoke("creation.remember", remote));
  assert.equal(f.requests.filter(({ path }) => path === "/v1/creation/remember").length, beforeMismatch,
    "a temporary route must not publish a persistent Creation");
  f.state();
  f.noSideEffects();

  ok(await f.invoke("creation.remember", local), localRow);
  const first = f.savedFiles();
  assert.notDeepEqual(first, {}, "remember must persist beyond the observing client process");
  ok(await f.invoke("creation.remember", local), localRow);
  assert.deepEqual(f.savedFiles(), first, "repeated observation must be idempotent");
  ok(await f.invoke("creation.remember", otherLocal, "alpha"), f.alphaRow);
  ok(await f.invoke("creation.remember", remote), remoteRow);

  const found = await f.other("creation.list", {});
  assert.equal(found.ok, true, JSON.stringify(found));
  ok({ ...found, result: { checkouts: [...found.result.checkouts].sort((a, b) => a.folder.localeCompare(b.folder)) } },
    { checkouts: [localRow, f.alphaRow, remoteRow].sort((a, b) => a.folder.localeCompare(b.folder)) });
  ok(await f.other("creation.list", {}, "beta"), { checkouts: [] });
  denied(await f.invoke("creation.resolve", { project: "alpha", systemId: "linux-core" }));
  const selector = { project: "alpha", systemId: "linux-core", folder: f.childFolder };
  ok(await f.invoke("creation.resolve", selector), { ...localRow, machine: null });
  assert.deepEqual(await json(f.command(["resolve", "alpha", "linux-core", "--folder", f.childFolder])),
    { ...localRow, machine: null });
  assert.deepEqual(await post(f.tls, "resolve", selector), { status: 200, body: { ...localRow, repository: alphaOrigin } });
  ok(await f.other("creation.resolve", { project: "alpha", systemId: "windows-core" }),
    { ...remoteRow, machine: "windows-at-desk" });
  assert.ok(f.requests.some(({ method, path, body }) => method === "POST" && path === "/v1/creation/remember" &&
    body.folder === remote.folder && body.repository === alphaOrigin && body.systemId === remote.systemId));
  for (const { path, body } of f.requests) {
    if (path === "/v1/creation/remember") {
      assert.ok(Object.keys(body).every((key) => ["repository", "systemId", "folder", "project"].includes(key)),
        JSON.stringify(body));
    }
  }
  f.noProbesOrFallback();
});

test("shared remember merges legacy history into a separate v2 file without changing the rollback file", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const legacyName = "creation-checkouts.json";
  const legacyBytes = f.savedFiles()[legacyName];
  const legacy = JSON.parse(legacyBytes.toString("utf8"));
  assert.equal(legacy.version, 1);
  assert.equal(new Set(legacy.checkouts.map(({ project, systemId }) => `${project}/${systemId}`)).size,
    legacy.checkouts.length, "fixture must satisfy the previous binary's v1 key constraint");
  const local = { ...f.alphaRow, folder: f.childFolder };
  const remote = { ...f.remoteRow, folder: windowsChild };
  ok(await f.invoke("creation.remember", { folder: local.folder, systemId: local.systemId, machine: null }), local);
  const afterFirst = f.savedFiles();
  ok(await f.other("creation.remember", { folder: remote.folder, systemId: remote.systemId, machine: "windows-at-desk" }), remote);
  const afterSecond = f.savedFiles();

  const checkouts = [f.alphaRow, local, f.remoteRow, remote, f.betaRow];
  const sort = (rows) => [...rows].sort((a, b) => a.folder.localeCompare(b.folder));
  const inventory = await f.other("creation.list", {});
  assert.equal(inventory.ok, true, JSON.stringify(inventory));
  assert.deepEqual(sort(inventory.result.checkouts), sort(checkouts));
  assert.deepEqual(afterFirst[legacyName], legacyBytes, "initial v2 seeding must not overwrite rollback data");
  assert.deepEqual(afterSecond[legacyName], legacyBytes, "subsequent shared writes must leave v1 byte-unchanged");
  const newer = Object.entries(afterSecond)
    .filter(([name]) => name !== legacyName)
    .map(([, bytes]) => JSON.parse(bytes.toString("utf8")))
    .filter(({ version }) => version === 2);
  assert.equal(newer.length, 1, "shared history must persist in a separate v2 file");
  assert.deepEqual(sort(newer[0].checkouts), sort(checkouts.map((row) =>
    ({ ...row, github: row.project === "beta" ? betaOrigin : alphaOrigin }))));
  f.noProbesOrFallback();
});

test("the service merges Windows drive and separator variants across clients without folding folder case", { timeout: 35000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false });
  const equivalent = "c:/Work/Alpha/src/";
  const alternate = "C:\\Work/Alpha\\src\\";
  const first = { ...f.remoteRow, folder: windowsChild };
  const distinct = { ...f.remoteRow, folder: windowsHead };
  const options = { project: "alpha", systemId: "windows-core" };
  const observe = (folder, machine) => ({ folder, systemId: options.systemId, machine });
  const remember = (folder) => post(f.tls, "remember", { ...options, folder, repository: alphaOrigin });
  const resolve = (folder) => post(f.tls, "resolve", { ...options, folder });

  ok(await f.invoke("creation.remember", observe(windowsChild, "workstation")), first);
  ok(await f.other("creation.remember", observe(equivalent, "windows-at-desk")), first);
  assert.deepEqual(await remember(alternate), { status: 200, body: first }, "Windows alias matching must happen in the service");
  ok(await f.other("creation.list", {}, "alpha"), { checkouts: [first] });
  for (const folder of [windowsChild, equivalent, alternate]) {
    assert.deepEqual(await resolve(folder), { status: 200, body: { ...first, repository: alphaOrigin } });
  }
  ok(await f.other("creation.resolve", options), { ...first, machine: "windows-at-desk" });
  ok(await f.other("creation.resolve", { ...options, folder: equivalent }), { ...first, machine: "windows-at-desk" });

  ok(await f.other("creation.remember", observe(windowsHead, "windows-at-desk")), distinct);
  const listed = await f.invoke("creation.list", {}, "alpha");
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const sort = (rows) => [...rows].sort((a, b) => a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0);
  assert.deepEqual(sort(listed.result.checkouts), sort([first, distinct]));
  denied(await f.invoke("creation.resolve", options));
  assert.deepEqual(await resolve("c:/Work/Alpha/Src/"), { status: 200, body: { ...distinct, repository: alphaOrigin } });
  ok(await f.invoke("creation.resolve", { ...options, folder: alternate }), { ...first, machine: "workstation" });
  f.noProbesOrFallback();
});

test("remote verification passes the observed folder as data, not as the probe working directory", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  ok(await f.invoke("creation.identify", { folder: windowsChild, machine: "workstation", systemId: "windows-core" }),
    { project: "alpha", root: windowsRoot });
  ok(await f.other("creation.resolve", { project: "alpha", systemId: "windows-core", folder: windowsRoot }),
    { ...f.remoteRow, machine: "windows-at-desk" });
  const probes = f.remoteProbes();
  assert.deepEqual(probes.map(({ alias, folder }) => ({ alias, folder })), [
    { alias: "workstation", folder: windowsChild }, { alias: "windows-at-desk", folder: windowsRoot },
  ]);
  for (const { cwd } of probes) {
    if (cwd === null) continue;
    assert.ok(win32.isAbsolute(cwd), `the remote probe cwd must be absolute: ${cwd}`);
    const relative = win32.relative(windowsRoot, cwd);
    assert.ok(relative === ".." || relative.startsWith(`..${win32.sep}`) || win32.isAbsolute(relative),
      `the remote probe must not launch within ${windowsRoot}: ${cwd}`);
  }
  f.noSideEffects();
});

test("remember requires application writes while creation reads remain available", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { applicationWrite: false });
  const response = await post(f.tls, "remember", {
    project: "alpha", repository: alphaOrigin, systemId: "linux-core", folder: f.childFolder,
  });
  assert.deepEqual(response, { status: 403, body: { error: "write_disabled" } });
  const rejected = await f.invoke("creation.remember", { folder: f.childFolder, machine: null, systemId: "linux-core" }, "alpha");
  denied(rejected);
  ok(await f.invoke("creation.identify", { folder: f.childFolder, machine: null, systemId: "linux-core" }, "alpha"),
    { project: "alpha", root: f.alphaRow.folder });
  ok(await f.invoke("creation.resolve", { project: "alpha", systemId: "linux-core" }), { ...f.alphaRow, machine: null });
  f.noSideEffects();
  denied(rejected, "writes_disabled");
});

test("the adapter distinguishes a rejected project from a transient predispatch verification failure", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false });
  const local = { folder: f.childFolder, machine: null, systemId: "linux-core" };
  const unavailable = await post(f.tls, "remember", {
    project: "beta", folder: local.folder, repository: alphaOrigin, systemId: local.systemId,
  });
  assert.deepEqual(unavailable, { status: 404, body: { error: "project_unavailable" } });
  const rejected = await f.invoke("creation.remember", local, "beta");
  const sent = f.requests.length;
  assert.equal(f.requests.at(-1)?.path, "/v1/creation/remember", "project rejection must come from the real authority");

  f.state({ swapAfterProbe: true });
  const stale = await f.invoke("creation.remember", { folder: windowsChild, machine: "workstation", systemId: "windows-core" });
  assert.equal(f.requests.length, sent, "failed route verification must happen before dispatch");
  f.noSideEffects();

  assert.deepEqual([rejected.error?.code, stale.error?.code], ["unregistered", "verification_failed"],
    JSON.stringify({ rejected, stale }));
  denied(rejected, "unregistered");
  denied(stale, "verification_failed");
});

test("a saturated creation daemon refuses remember before dispatch and accepts it after workers drain", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false, gateWorkerLocks: true });
  const gate = await f.holdWorkerLocks();
  const readers = Promise.allSettled(Array.from({ length: 4 }, () => post(f.tls, "list", { project: "alpha" })));
  const params = { folder: f.childFolder, machine: null, systemId: "linux-core" };
  const remember = () => f.invoke("creation.remember", params, "alpha");
  let refused, busy;
  try {
    await gate.waitFor(4);
    [refused, busy] = await Promise.all([
      post(f.tls, "remember", {
        folder: params.folder, systemId: params.systemId, project: "alpha", repository: alphaOrigin,
      }),
      remember(),
    ]);
    assert.equal(gate.held, 4, "all worker slots must still be held when both remember replies arrive");
    assert.equal(gate.entered, 4, "a refused remember must not reach a worker's store lock");
    f.noSideEffects();
  } finally {
    await gate.finish();
  }
  for (const reader of await readers) {
    assert.deepEqual(reader, { status: "fulfilled", value: { status: 200, body: { checkouts: [] } } });
  }
  f.noSideEffects();

  const expected = { ...f.alphaRow, folder: params.folder };
  ok(await remember(), expected);
  ok(await f.invoke("creation.list", {}, "alpha"), { checkouts: [expected] });
  assert.equal(f.requests.filter(({ path }) => path === "/v1/creation/remember").length, 3,
    "the adapter must not retry on its own");
  f.noProbesOrFallback();
  assert.deepEqual(refused, { status: 503, body: { error: "service_busy" } });
  denied(busy, "service_busy");
});

const creationListPath = "/v1/creation/list";
const alphaScope = { project: "alpha" };
const emptyCreationList = { status: 200, body: { checkouts: [] } };

async function saturateReadWorkers(f) {
  const gate = await f.holdWorkerLocks();
  const active = Array.from({ length: 4 }, () => f.beginWorkerRequest(creationListPath, alphaScope));
  const readers = Promise.allSettled(active.map(({ result }) => result));
  await Promise.all(active.map(({ handled }) => handled));
  await gate.waitFor(4);
  return { gate, readers };
}

test("a short mixed read burst waits when all four service workers are busy", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false, gateWorkerLocks: true, syntheticRepos: true });
  const issue = withStoreLock(f.store, () => runIssueOperationLocked(f.store, "create",
    { ...alphaScope, type: "task", name: "Read burst fixture", description: "Queued issue detail." }));
  const { id, name, priority, status, type, parent, description, notes } = issue;
  const issueScope = { ...alphaScope, id };
  const issueRow = { id, name, priority, status };
  const workRow = { id, name, priority, blocked: false };
  const issueFile = join(f.store, "issues", `${id}.md`);
  const original = readFileSync(issueFile);
  const { gate, readers } = await saturateReadWorkers(f);
  const burst = [
    [creationListPath, alphaScope, emptyCreationList.body],
    ["/v1/creation/identify", { ...alphaScope, repository: alphaOrigin }, alphaScope],
    ["/v1/observation/projects", {}, { projects: ["alpha", "beta"] }],
    ["/v1/observation/list", alphaScope, { observations: [] }],
    ["/v1/wick/latest", alphaScope, { project: "alpha", status: "disabled", answer: null }],
    ["/v1/work", alphaScope, { ...alphaScope, inProgress: [], ready: [workRow] }],
    ["/v1/work/issue", issueScope, { ...workRow, status, description, notes }],
    ["/v1/issue/find", { ...alphaScope, query: name }, { ...alphaScope, issues: [{ ...issueRow, type, parent }], truncated: false }],
    ["/v1/issue/get", issueScope, issue],
    ["/v1/issue/list", alphaScope, { ...alphaScope, issues: [issueRow] }],
  ].map(([path, input, expected]) => ({ path, expected, ...f.beginWorkerRequest(path, input) }));

  await Promise.all(burst.map(async ({ path, handled }) => {
    assert.equal(await handled, false, `${path} must wait rather than reply while workers are held`);
  }));
  const claim = f.beginWorkerRequest("/v1/issue/claim", { ...issueScope, session: "fixture-owner" });
  assert.equal(await claim.handled, true, "a claim must be refused before any worker is released");
  assert.equal((await claim.result).status, 503);
  assert.equal(gate.held, 4);
  assert.equal(gate.entered, 4, "neither the queued reads nor the refused claim may start another worker");
  await gate.finish();

  assert.deepEqual(await readers, Array.from({ length: 4 }, () => ({ status: "fulfilled", value: emptyCreationList })));
  for (const { path, result, expected } of burst) {
    assert.deepEqual(await result, { status: 200, body: expected }, path);
  }
  assert.deepEqual(readFileSync(issueFile), original, "the refused claim must not change the issue");
  f.noSideEffects();
});

test("queued work and issue reads skip destroyed sockets before response close", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false, gateWorkerLocks: true, syntheticRepos: true });
  const { gate, readers } = await saturateReadWorkers(f);
  for (const path of ["/v1/work", "/v1/issue/list", "/v1/issue/find"]) {
    const read = f.beginWorkerRequest(path, alphaScope, { withholdClose: true });
    assert.equal(await read.handled, false, `${path} must queue before its socket is destroyed`);
    await assert.rejects(read.result, { code: "ECONNRESET" });
  }
  const live = f.beginWorkerRequest(creationListPath, alphaScope);
  assert.equal(await live.handled, false, "the live read must queue behind the disconnected reads");

  // Keep three slots held. Only one worker at a time can take queued work,
  // so the live FIFO tail cannot finish before any incorrectly dispatched heads.
  gate.releaseNewLocks();
  gate.release(1);
  assert.deepEqual(await live.result, emptyCreationList);
  assert.equal(gate.entered, 5, "only the live read may reach a worker lock");
  await gate.finish();
  assert.deepEqual(await readers, Array.from({ length: 4 }, () => ({ status: "fulfilled", value: emptyCreationList })));
  f.noSideEffects();
});

test("the service read queue caps pending work, skips a disconnected head in FIFO order, and drains on shutdown",
  { timeout: 30000 }, async (t) => {
    const f = await fixture(t, { seedMappings: false, gateWorkerLocks: true, syntheticRepos: true });
    const { gate, readers } = await saturateReadWorkers(f);
    const pending = [];
    for (let i = 0; i < 12; i++) {
      const read = f.beginWorkerRequest(creationListPath, alphaScope);
      pending.push(read);
      assert.equal(await read.handled, false, `pending read ${i + 1} should not reply yet`);
    }
    const overflow = f.beginWorkerRequest(creationListPath, alphaScope);
    await overflow.handled;
    assert.equal((await overflow.result).status, 503, "the thirteenth pending read must be refused");
    assert.equal(gate.held, 4, "overflow must return before any active read finishes");
    assert.equal(gate.entered, 4, "pending reads must not already have workers");

    const [head, next, ...tail] = pending;
    await head.disconnect();
    await assert.rejects(head.result, { name: "AbortError" });
    const replacement = f.beginWorkerRequest(creationListPath, alphaScope);
    assert.equal(await replacement.handled, false, "the disconnect must free a pending slot");
    tail.push(replacement);
    gate.release(1);
    await gate.waitFor(5);
    gate.release(5);
    assert.deepEqual(await next.result, emptyCreationList, "only the first live queued read should get the free slot");

    f.stopWorkers();
    const stopped = await Promise.all(tail.map(({ result }) => result));
    assert.deepEqual(stopped.map(({ status }) => status), Array(11).fill(503));
    assert.deepEqual((await readers).map(({ value }) => value?.status).sort(), [200, 503, 503, 503]);
    f.noSideEffects();
  });

test("a queued read shares one deadline across queue wait and worker execution", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false, gateWorkerLocks: true, syntheticRepos: true });
  const { readers } = await saturateReadWorkers(f);
  const read = f.beginWorkerRequest("/v1/observation/list", alphaScope);
  assert.equal(await read.handled, false, "a queued read must not be refused immediately");

  // Hold every lock attempt until cleanup. Restarting the 4.5s timer after
  // dispatch would run past the fixture's 6.5s request deadline.
  assert.equal((await read.result).status, 503);
  assert.deepEqual((await readers).map(({ value }) => value?.status), Array(4).fill(503));
  f.noSideEffects();
});

test("a failed remember worker remains unknown after dispatch", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false, gateWorkerLocks: true });
  const gate = await f.holdWorkerLocks();
  const statuses = [];
  f.beforeReply((path, status) => {
    if (path === "/v1/creation/remember") statuses.push(status);
  });
  const remember = f.invoke("creation.remember", { folder: f.childFolder, machine: null, systemId: "linux-core" }, "alpha");
  const result = Promise.allSettled([remember]);
  await gate.waitFor(1);
  await gate.finish("fail");
  const [reply] = await result;
  assert.equal(reply.status, "fulfilled", JSON.stringify(reply));
  assert.equal(gate.entered, 1, "the remember request reached a real worker before it failed");
  assert.deepEqual(statuses, [503], "the daemon must not describe a dispatched worker failure as a refusal");
  denied(reply.value, "write_outcome_unknown");
  f.noSideEffects();
});

test("the adapter does not retry a committed remember when confirmation is replaced", { timeout: 30000 }, async (t) => {
  for (const [name, replacement] of [
    ["lost reply", false],
    ["generic 503", { status: 503, body: { error: "service_unavailable" } }],
  ]) {
    await t.test(name, async (t) => {
      const f = await fixture(t, { seedMappings: false });
      const folder = f.childFolder;
      const expected = { ...f.alphaRow, folder };
      const statuses = [];
      f.beforeReply((path, status) => {
        if (path !== "/v1/creation/remember") return;
        statuses.push(status);
        return replacement;
      });
      const reply = await f.invoke("creation.remember", { folder, machine: null, systemId: "linux-core" }, "alpha");
      assert.deepEqual(statuses, [200], "the relay must replace a real success reply after the authority commits");
      ok(await f.invoke("creation.list", {}, "alpha"), { checkouts: [expected] });
      assert.equal(f.requests.filter(({ path }) => path === "/v1/creation/remember").length, 1,
        "the adapter must not retry an uncertain write");
      denied(reply, "write_outcome_unknown");
      f.noProbesOrFallback();
    });
  }
});

test("the adapter reports a refused connection as unreachable, not as an uncertain remember write", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { seedMappings: false });
  const params = { folder: windowsChild, machine: "workstation", systemId: "windows-core" };
  ok(await f.invoke("creation.identify", params, "alpha"), { project: "alpha", root: windowsRoot });
  const probeCount = f.remoteProbes().length;
  const requests = [...f.requests];
  const { hostname, port } = new URL(f.tls.url);
  assert.equal(hostname, "127.0.0.1");
  await bounded(f.tls.close(), 5000, "creation HTTPS listener did not close");
  const socket = connect({ host: hostname, port: Number(port) });
  try {
    await assert.rejects(bounded(once(socket, "connect"), 2000, "closed loopback listener did not refuse the connection"),
      { code: "ECONNREFUSED" });
  } finally {
    socket.destroy();
  }

  const reply = await f.invoke("creation.remember", params, "alpha");
  assert.ok(f.remoteProbes().slice(probeCount).some(({ alias, folder }) => alias === params.machine && folder === params.folder),
    "the adapter must reach the checkout probe before attempting HTTPS");
  assert.deepEqual(f.requests, requests, "no write can reach the closed listener");
  f.noSideEffects();
  denied(reply, "service_unreachable");
});

test("creation clients fail closed on stale paths, conflicting origins, and changed Herdr routes", { timeout: 45000 }, async (t) => {
  const f = await fixture(t);
  const resolveLocal = () => f.invoke("creation.resolve", { project: "alpha", systemId: "linux-core" }, "alpha");
  const resolveRemote = () => f.invoke("creation.resolve", { project: "alpha", systemId: "windows-core" }, "alpha");
  const identifyLocal = (systemId = "linux-core") => f.invoke("creation.identify",
    { folder: f.childFolder, machine: null, systemId }, "alpha");
  const identifyRemote = () => f.invoke("creation.identify",
    { folder: `${windowsRoot}\\src`, machine: "workstation", systemId: "windows-core" }, "alpha");
  ok(await resolveLocal(), { ...f.alphaRow, machine: null });
  ok(await resolveRemote(), { ...f.remoteRow, machine: "workstation" });
  ok(await identifyRemote(), { project: "alpha", root: windowsRoot });
  denied(await identifyLocal("other-core"));

  const betaRecord = join(f.store, "projects", "beta.md");
  const original = readFileSync(betaRecord, "utf8");
  const duplicate = original.replace(betaOrigin, alphaOrigin);
  assert.notEqual(duplicate, original, "fixture must produce a second pinned registration for the same Git identity");
  writeFileSync(betaRecord, duplicate);
  const collision = await post(f.tls, "identify", { project: "alpha", repository: alphaOrigin });
  assert.deepEqual(collision, { status: 409, body: { error: "repository_ambiguous" } });
  denied(await identifyLocal(), "checkout_changed");
  denied(await f.invoke("creation.remember", { folder: f.childFolder, machine: null, systemId: "linux-core" }, "alpha"));
  denied(await resolveLocal());
  writeFileSync(betaRecord, original);
  ok(await identifyLocal(), { project: "alpha", root: f.alphaRow.folder });

  const alphaRecord = join(f.store, "projects", "alpha.md");
  const registered = readFileSync(alphaRecord, "utf8");
  writeFileSync(alphaRecord, registered.replace(alphaOrigin, "github.com/example/replacement"));
  denied(await resolveLocal());
  writeFileSync(alphaRecord, registered);

  renameSync(f.alphaRow.folder, `${f.alphaRow.folder}-moved`);
  assert.deepEqual(await post(f.tls, "resolve", { project: "alpha", systemId: "linux-core" }),
    { status: 200, body: { ...f.alphaRow, repository: alphaOrigin } },
    "the authority returns the mapping without probing the missing caller checkout");
  denied(await resolveLocal());
  await clientError(f.command(["resolve", "alpha", "linux-core"]));
  renameSync(`${f.alphaRow.folder}-moved`, f.alphaRow.folder);
  await f.run("git", ["-C", f.alphaRow.folder, "remote", "set-url", "origin", `git@github.com:${betaOrigin.slice("github.com/".length)}.git`]);
  denied(await identifyLocal());
  denied(await resolveLocal());

  f.state({ remoteOrigin: betaOrigin });
  denied(await resolveRemote());
  f.state({ remoteId: "reassigned-core" });
  denied(await resolveRemote());
  f.state({ reachedId: "different-core" });
  denied(await resolveRemote());
  const authorityRequestsBeforeWrongCore = f.requests.length;
  denied(await identifyRemote(), "checkout_changed");
  assert.equal(f.requests.length, authorityRequestsBeforeWrongCore, "a probe on the wrong core cannot reach the authority");
  f.state({ temporary: true });
  denied(await resolveRemote());
  f.state({ swapAfterProbe: true });
  denied(await resolveRemote());
  f.state({ swapAfterProbe: true });
  denied(await identifyRemote());
  f.state();
  let changedInFlight = false;
  f.beforeReply((path) => {
    if (path !== "/v1/creation/identify") return;
    changedInFlight = true;
    f.state({ remoteId: "replacement-core" });
  });
  denied(await identifyRemote(), "checkout_changed");
  assert.equal(changedInFlight, true, "fixture must swap the route while HTTPS identification is in flight");
  f.noSideEffects();
});

test("creation identify leaves a registration snapshot race uncertain", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const params = { folder: f.childFolder, machine: null, systemId: "linux-core" };
  let intercepted = false;
  f.beforeReply((path, status) => {
    if (path !== "/v1/creation/identify") return;
    assert.equal(status, 200, "the actual checkout and registered project still match");
    intercepted = true;
    return { status: 409, body: { error: "project_changed" } };
  });
  denied(await f.invoke("creation.identify", params, "alpha"), "service_error");
  assert.equal(intercepted, true, "exercise the authority's snapshot-conflict wire response");
  f.noSideEffects();
});

test("creation identify distinguishes a readable non-GitHub origin from a timed-out probe", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const local = { folder: f.childFolder, machine: null, systemId: "linux-core" };
  const remote = { folder: windowsChild, machine: "workstation", systemId: "windows-core" };
  ok(await f.invoke("creation.identify", local, "alpha"), { project: "alpha", root: f.alphaRow.folder });
  await f.run("git", ["-C", f.alphaRow.folder, "remote", "set-url", "origin", "https://git.example.invalid/team/alpha.git"]);
  const before = f.requests.length;

  denied(await f.invoke("creation.identify", local, "alpha"), "checkout_changed");
  f.state({ probeTimedOut: true });
  denied(await f.invoke("creation.identify", remote, "alpha"), "verification_failed");
  assert.equal(f.requests.length, before, "neither probe result sends an unverified origin to the authority");
  f.noSideEffects();
});
