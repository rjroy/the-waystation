import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { startHttpsFixture } from "./https-fixture.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
const model = "openai/gpt-6.2-sol#high";
const project = { project: "alpha" };

const recordingRunner = `
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const host = process.env.TEST_WICK_HOST;
export function createWickOpenCodeRunner() {
  return async ({ project, checkout, model, signal }) => {
    signal?.throwIfAborted();
    if (!checkout) throw new Error("Unexpected non-periodic Wick dispatch");
    appendFileSync(join(host, "events"), JSON.stringify({ event: "periodic", pid: process.pid, project, checkout, model }) + "\\n");
    while (existsSync(join(host, "stall-periodic"))) await delay(20, undefined, { signal });
    return "Review the fixture work using " + model + ".";
  };
}
`;

// Park the admission worker at IPC boundaries. Before delivery it cannot hold
// the store lock; when it returns its result the lock is already released.
const admissionHook = `
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const host = process.env.TEST_WICK_HOST;
if (process.argv[2] === "--service-worker" && process.send) {
  const emit = process.emit;
  const send = process.send;
  let admitting;
  function park(stage, resume) {
    const event = "periodic-" + stage + "-admission";
    const gate = join(host, event);
    if (!existsSync(gate)) return false;
    appendFileSync(join(host, "events"), JSON.stringify({ event }) + "\\n");
    function poll() {
      if (!process.connected) return;
      if (existsSync(gate)) setTimeout(poll, 10);
      else resume();
    }
    poll();
    return true;
  }
  process.emit = function (event, ...args) {
    if (event === "message") {
      admitting = args[0].operation === "wick-begin";
      if (admitting && park("before", () => emit.call(this, event, ...args))) return true;
    }
    return emit.call(this, event, ...args);
  };
  process.send = function (message, ...args) {
    if (admitting && message.type === "result" && message.ok &&
        park("after", () => send.call(this, message, ...args))) return true;
    return send.call(this, message, ...args);
  };
}
`;

function post(socketPath, path, body) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path, method: "POST", headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(5000),
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function until(read, description, timeout = 8000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

function fixture(t, { openCodeUrl, secondProject = false } = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-wick-daemon-");
  const children = new Set();
  const listeners = [];
  t.after(async () => {
    try {
      await Promise.all([...children].map((daemon) => daemon.stop()).concat(listeners.map((close) => close())));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      assert.ok(!existsSync(dir), `Fixture directory was not removed: ${dir}`);
    }
  });
  const copy = join(dir, "app");
  const host = join(dir, "host");
  const checkout = join(dir, "repo");
  const hook = join(dir, "admission.mjs");
  const events = join(host, "events");
  for (const path of [copy, host]) mkdirSync(path);
  for (const tree of ["bin", "src"]) cpSync(join(source, tree), join(copy, tree), { recursive: true });
  cpSync(join(source, "package.json"), join(copy, "package.json"));
  symlinkSync(join(source, "node_modules"), join(copy, "node_modules"), "dir");
  writeFileSync(events, "");
  const env = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: dir,
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    WAYSTATION_STORE: join(dir, "store"), WAYSTATION_MODE: "local", WAYSTATION_INGRESS: "local",
    TEST_WICK_HOST: host,
  };
  if (openCodeUrl) {
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: openCodeUrl, pid: process.pid }));
  } else {
    writeFileSync(join(copy, "src", "wick-opencode.mjs"), recordingRunner);
    writeFileSync(hook, admissionHook);
    env.NODE_OPTIONS = `--import=${pathToFileURL(hook).href}`;
  }
  function run(file, args, input) {
    return execFileSync(file, args, {
      cwd: dir, env, timeout: 10_000, encoding: "utf8",
      input: input === undefined ? undefined : JSON.stringify(input),
    });
  }
  const admin = (...args) => run(process.execPath, [join(copy, "bin", "waystation.mjs"), ...args]);
  admin("init");
  function register(slug, path) {
    run("git", ["init", "-q", path]);
    run("git", ["-C", path, "remote", "add", "origin", `https://github.com/fixture/${slug}.git`]);
    admin("register", slug, path);
    run(process.execPath, [join(copy, "bin", "waystation-issue.mjs"), "create"], {
      project: slug, type: "task", name: "Review fixture work",
    });
  }
  register("alpha", checkout);
  if (secondProject) register("beta", join(dir, "beta"));

  function launch(name, {
    periodic = false, environmentModel = model, applicationWrite = false, observationWrite = false,
  } = {}) {
    const socket = join(dir, `${name}.sock`);
    const child = spawn(process.execPath, [join(copy, "bin", "waystation-service.mjs")], {
      cwd: dir, stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...env, WAYSTATION_SOCKET: socket,
        ...(environmentModel === null ? {} : { WAYSTATION_WICK_MODEL: environmentModel }),
        ...(applicationWrite ? { WAYSTATION_APPLICATION_WRITE: "1" } : {}),
        ...(observationWrite ? { WAYSTATION_OBSERVATION_WRITE: "1" } : {}),
        ...(periodic ? { WAYSTATION_WICK: "1" } : {}),
      },
    });
    let stderr = "";
    let result;
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { result = { error }; });
    child.once("close", (code, signal) => { result ??= { code, signal, stderr }; });
    const exited = () => until(() => result, `${name} to exit:\n${stderr}`, 4000);
    const daemon = {
      pid: child.pid,
      exited,
      ready: () => until(async () => {
        assert.equal(result, undefined, `${name} exited at startup: ${stderr}`);
        try {
          const health = await post(socket, "/v1/work", project);
          assert.equal(health.status, 200, JSON.stringify(health.body));
          return health;
        } catch (error) {
          if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
          return null;
        }
      }, `${name} to serve /v1/work`),
      post: (route, params) => post(socket, route, params),
      async herdrSettings() {
        const { url, caFile } = await startHttpsFixture({ after: (close) => listeners.push(close) }, dir, { socket });
        return async (action, params) => {
          const request = { url, operation: `settings.${action}`, params };
          const { stdout } = await exec(process.execPath, [join(copy, "bin", "waystation-herdr.mjs"), JSON.stringify(request)], {
            cwd: dir,
            env: { ...env, NODE_EXTRA_CA_CERTS: caFile, WAYSTATION_URL: "not-an-origin", WAYSTATION_PROJECT: "ambient" },
            timeout: 8_000, killSignal: "SIGKILL",
          });
          return JSON.parse(stdout);
        };
      },
      async stop(signal = "SIGTERM") {
        if (!result) child.kill(signal);
        try { return await exited(); }
        catch (error) {
          child.kill("SIGKILL");
          await exited();
          throw error;
        }
      },
    };
    children.add(daemon);
    return daemon;
  }
  return {
    checkout, launch,
    control(name, enabled) {
      const path = join(host, name);
      if (enabled) writeFileSync(path, "");
      else rmSync(path, { force: true });
    },
    events: () => readFileSync(events, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line)),
  };
}

function assertWickModel(reply, expected, canWrite) {
  assert.equal(reply?.ok, true, JSON.stringify(reply));
  assert.equal(reply.result?.wickModel, expected);
  assert.equal(reply.result?.canWrite, canWrite);
}

test("Herdr can read effective Wick settings over HTTPS and only the application write gate permits valid saves",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    const saved = "fixture-provider/shared-model#balanced";
    const readOnly = f.launch("settings-read-only", { environmentModel: null, observationWrite: true });
    await readOnly.ready();
    const read = await readOnly.herdrSettings();
    assertWickModel(await read("get", {}), "openai/gpt-6.2-sol#medium", false);
    const blocked = await read("update", { wickModel: saved });
    assert.equal(blocked?.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.error?.code, "writes_disabled");
    const denied = await readOnly.post("/v1/settings/update", { wickModel: saved });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assertWickModel(await read("get", {}), "openai/gpt-6.2-sol#medium", false);
    await readOnly.stop();

    const writer = f.launch("settings-writer", { applicationWrite: true });
    await writer.ready();
    const write = await writer.herdrSettings();
    assertWickModel(await write("get", {}), model, true);
    const malformed = ["no-provider", "fixture/model#with spaces", `fixture/${"x".repeat(250)}`];
    const invalid = await write("update", { wickModel: malformed[0] });
    assert.equal(invalid?.ok, false, JSON.stringify(invalid));
    assertWickModel(await write("get", {}), model, true);
    assertWickModel(await write("update", { wickModel: saved }), saved, true);
    for (const wickModel of malformed) {
      const rejected = await writer.post("/v1/settings/update", { wickModel });
      assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
    }
    assertWickModel(await write("get", {}), saved, true);
    await writer.stop();

    const restarted = f.launch("settings-restarted", { environmentModel: "fixture-provider/restart-env#new" });
    await restarted.ready();
    const afterRestart = await restarted.herdrSettings();
    assertWickModel(await afterRestart("get", {}), saved, false);
    assert.deepEqual(f.events(), [], "settings reads and writes must not invoke Wick");
  });

test("a Wick model save affects later periodic runs without replacing active work", { timeout: 40_000 }, async (t) => {
  const f = fixture(t, { secondProject: true });
  const saved = "fixture-provider/future-model#deep";
  f.control("stall-periodic", true);
  const daemon = f.launch("settings-live", { periodic: true, applicationWrite: true });
  await daemon.ready();
  const settings = await daemon.herdrSettings();
  const calls = () => f.events().filter(({ event }) => event === "periodic");
  const first = await until(() => calls()[0], "first periodic model call");
  assert.equal(first.model, model);

  assertWickModel(await settings("get", {}), model, true);
  assertWickModel(await settings("update", { wickModel: saved }), saved, true);
  assert.deepEqual(calls(), [first], "opening and saving Settings must not replace the active run");

  f.control("stall-periodic", false);
  const later = await until(() => calls()[1], "a later periodic model call");
  assert.notEqual(later.project, first.project, "save must not rerun the same project snapshot");
  assert.equal(later.model, saved);
  for (const call of [first, later]) {
    await until(async () => {
      const result = await daemon.post("/v1/wick/latest", { project: call.project });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.answer?.text === `Review the fixture work using ${call.model}.`;
    }, `a recommendation for ${call.project} using ${call.model}`);
  }
  assert.deepEqual(calls(), [first, later]);
});

test("periodic Wick uses the model in effect at locked begin, not at dispatch or inference",
  { timeout: 30_000 }, async (t) => {
    const f = fixture(t);
    const stages = [["before", "fixture-provider/at-admission#deep"], ["after", "fixture-provider/after-admission#balanced"]];
    for (const [stage] of stages) f.control(`periodic-${stage}-admission`, true);
    const daemon = f.launch("periodic-admission", { periodic: true, applicationWrite: true });
    await daemon.ready();
    for (const [stage, wickModel] of stages) {
      const event = `periodic-${stage}-admission`;
      try {
        await until(() => f.events().find((entry) => entry.event === event), event);
        assert.ok(!f.events().some((entry) => entry.event === "periodic"), "inference has not begun");
        const saved = await daemon.post("/v1/settings/update", { wickModel });
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.equal(saved.body.wickModel, wickModel);
      } finally {
        f.control(event, false);
      }
    }
    const call = await until(() => f.events().find(({ event }) => event === "periodic"), "periodic inference");
    assert.equal(call.model, stages[0][1]);
  });

test("only one daemon can produce periodic Wick recommendations for a store", { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  f.control("stall-periodic", true);
  const producer = f.launch("producer", { periodic: true });
  await producer.ready();
  assert.deepEqual(await until(() => f.events().find(({ event }) => event === "periodic"), "periodic inference"), {
    event: "periodic", pid: producer.pid, project: "alpha", checkout: f.checkout, model,
  });

  const excluded = await f.launch("excluded", { periodic: true }).exited();
  assert.equal(excluded.code, 1, excluded.stderr);
  assert.match(excluded.stderr, /Wick producer lock/i);

  const reader = f.launch("reader");
  await reader.ready();
  assert.equal(f.events().filter(({ event }) => event === "periodic").length, 1);
});

test("SIGTERM interrupts periodic Wick's active turn and closes the protected session before exit",
  { timeout: 30_000 }, async (t) => {
    // Keep the real runner, client, deadlines, and scheduler. Only the remote
    // endpoint is a fixture; its wait never succeeds before cancellation.
    const version = JSON.parse(readFileSync(join(source, "package.json"))).dependencies["@opencode/client"];
    const sessionID = "ses_periodic_fixture";
    let waiting;
    const closed = [];
    const host = createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      const path = req.url.split("?")[0];
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (path === "/api/info") res.end(JSON.stringify({ pid: process.pid, version }));
      else if (path === "/api/rpc/waystation-wick/open") res.end(JSON.stringify({ output: { sessionID } }));
      else if (path === `/api/session/${sessionID}/prompt`) res.end("{}");
      else if (path === `/api/experimental/session/${sessionID}/wait`) waiting = res;
      else if (path === "/api/rpc/waystation-wick/close") {
        closed.push(JSON.parse(Buffer.concat(chunks)).input);
        res.end(JSON.stringify({ output: {} }));
      } else res.writeHead(404).end();
    });
    t.after(async () => {
      const done = once(host, "close");
      host.close();
      host.closeAllConnections();
      await done;
    });
    host.listen(0, "127.0.0.1");
    await once(host, "listening");
    const f = fixture(t, { openCodeUrl: `http://127.0.0.1:${host.address().port}` });
    const daemon = f.launch("periodic", { periodic: true });
    await daemon.ready();
    await until(() => waiting, "periodic session wait");
    assert.equal(waiting.destroyed, false);
    assert.deepEqual(closed, []);
    const stopped = await daemon.stop("SIGTERM");
    assert.equal(stopped.signal, null, stopped.stderr);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.match(stopped.stderr, /"event":"cancelled"/);
    assert.deepEqual(closed, [{ sessionID }]);
    await until(() => waiting.destroyed, "the stalled session wait to disconnect");
  });
