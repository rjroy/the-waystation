import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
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
const minute = 60_000;
const initialTime = Date.parse("2026-12-13T12:00:00Z");
const model = "openai/gpt-6.2-sol#high";
const project = { project: "alpha" };
const originalGuard = "11111111-1111-4111-8111-111111111111";
const differentGuard = "22222222-2222-4222-8222-222222222222";

// This module replaces only the copied OpenCode adapter. The active marker models
// a separate host session that survives the service process which opened it.
const recordingRunner = `
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const host = process.env.TEST_WICK_HOST;
const guardId = process.env.TEST_WICK_GUARD;
const file = (name) => join(host, name);
const activePath = file("active-" + guardId);
function record(event, fields) {
  appendFileSync(file("events"), JSON.stringify({ event, pid: process.pid, ...fields }) + "\\n");
}
function activeRun() {
  try { return readFileSync(activePath, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

export function createWickOpenCodeRunner() {
  const run = async (input) => {
    const { dashboardDirectory, runId, deadline, model, signal, onGuardBinding } = input;
    signal?.throwIfAborted();
    if (input.checkout !== undefined) {
      record("periodic", { project: input.project, checkout: input.checkout, model });
      while (existsSync(file("stall-periodic"))) await delay(20, undefined, { signal });
      return "Review the fixture work using " + model + ".";
    }
    record("dashboard", { dashboardDirectory, runId, deadline, model });
    await onGuardBinding?.(guardId);
    writeFileSync(activePath, runId, { flag: "wx" });
    record("host-open", { runId, guardId });
    try {
      while (existsSync(file("stall"))) await delay(20, undefined, { signal });
      if (existsSync(file("defer-after-cleanup"))) {
        await run.cancelDashboard({ dashboardDirectory, runId, binding: guardId });
        throw Object.assign(new Error("Fixture guard rejected the dashboard configuration"), {
          code: "WICK_DEFERRED", cleanupConfirmed: true,
        });
      }
      return {
        version: 1,
        brief: { text: "Briefing for " + runId, refs: ["alpha"] },
        blocks: [{ type: "text", text: "Fixture dashboard text.", refs: ["alpha"] }],
      };
    } catch (error) {
      if (!signal?.aborted || !existsSync(file("confirm-on-abort"))) throw error;
      // Like the real runner, clean up asynchronously outside the aborted turn
      // and reject with the turn's original abort reason, not a deferred error.
      await delay(25);
      await run.cancelDashboard({ dashboardDirectory, runId, binding: guardId });
      throw Object.assign(signal.reason, { cleanupConfirmed: true });
    } finally {
      if (activeRun() === runId) rmSync(activePath);
    }
  };
  run.cancelDashboard = async ({ dashboardDirectory, runId, signal, binding }) => {
    signal?.throwIfAborted();
    record("cancel-attempt", { dashboardDirectory, runId, guardId, binding });
    if (binding !== undefined && binding !== guardId) {
      record("cancel-unconfirmed", { runId, guardId });
      throw new Error("Fixture guard identity did not match the original binding");
    }
    if (existsSync(file("unavailable"))) {
      record("cancel-unconfirmed", { runId });
      throw new Error("Fixture host did not confirm cleanup");
    }
    const active = activeRun();
    if (active !== null && active !== runId) throw new Error("Cancel targeted the wrong run");
    // An unbound cancellation of an unknown ID would succeed on the wrong host.
    if (active === runId) rmSync(activePath);
    record("cancel-confirmed", { runId });
  };
  return run;
}
`;

const clockHook = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
const RealDate = Date;
const clock = process.env.TEST_WICK_CLOCK;
const now = () => Number(fs.readFileSync(clock, "utf8"));
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now()])); }
  static now() { return now(); }
};

// Pause the logical clock at the gap after syncing a temporary head and before
// renaming it. Other fsync calls, including the preceding bundle, are untouched.
const sync = fs.fsyncSync;
const host = process.env.TEST_WICK_HOST;
const dashboardDir = process.env.TEST_WICK_DASHBOARD_STORE;
const fault = join(host, "expire-head");
fs.fsyncSync = (fd) => {
  sync(fd);
  if (!fs.existsSync(fault)) return;
  const path = fs.readlinkSync("/proc/self/fd/" + fd);
  if (!path.startsWith(dashboardDir + "/") || !path.endsWith(".tmp")) return;
  const target = JSON.parse(fs.readFileSync(fault, "utf8"));
  const value = JSON.parse(fs.readFileSync(path, "utf8"));
  if (value.runId !== target.id || !value.key || !value.id) return;
  fs.writeFileSync(clock + ".fault", String(target.deadline + 1));
  fs.renameSync(clock + ".fault", clock);
  fs.unlinkSync(fault);
  fs.appendFileSync(join(host, "events"), JSON.stringify({ event: "head-sync-expired", runId: target.id }) + "\\n");
};
syncBuiltinESMExports();

// Park only the selected admission worker at its IPC boundaries. Before the
// request is delivered it cannot hold the store lock; by the time it sends its
// result the lock has been released, but the daemon cannot start inference yet.
if (process.argv[2] === "--service-worker" && process.send) {
  const emit = process.emit;
  const send = process.send;
  let consumer;
  function park(stage, resume) {
    const event = consumer + "-" + stage + "-admission";
    const gate = join(host, event);
    if (!fs.existsSync(gate)) return false;
    fs.appendFileSync(join(host, "events"), JSON.stringify({ event }) + "\\n");
    function poll() {
      if (!process.connected) return;
      if (fs.existsSync(gate)) setTimeout(poll, 10);
      else resume();
    }
    poll();
    return true;
  }
  process.emit = function (event, ...args) {
    if (event === "message") {
      const { operation } = args[0];
      consumer = operation === "wick-begin" ? "periodic" : operation === "dashboard/refresh" ? "dashboard" : null;
      if (consumer && park("before", () => emit.call(this, event, ...args))) return true;
    }
    return emit.call(this, event, ...args);
  };
  process.send = function (message, ...args) {
    if (consumer && message.type === "result" && message.ok &&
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
  const directory = join(dir, "neutral");
  const clock = join(dir, "clock");
  const hook = join(dir, "clock.mjs");
  const events = join(host, "events");
  for (const path of [copy, host, directory]) mkdirSync(path);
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
    TEST_WICK_CLOCK: clock, TEST_WICK_HOST: host,
    TEST_WICK_DASHBOARD_STORE: join(dir, ".store.dashboard"),
  };
  if (openCodeUrl) {
    const state = join(env.XDG_STATE_HOME, "opencode");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "service.json"), JSON.stringify({ url: openCodeUrl, pid: process.pid }));
  } else {
    writeFileSync(join(copy, "src", "wick-opencode.mjs"), recordingRunner);
    writeFileSync(hook, clockHook);
    writeFileSync(clock, String(initialTime));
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
    periodic = false, dashboard = true, freshnessMs, guardId = originalGuard,
    environmentModel = model, applicationWrite = false, observationWrite = false,
  } = {}) {
    const socket = join(dir, `${name}.sock`);
    const child = spawn(process.execPath, [join(copy, "bin", "waystation-service.mjs")], {
      cwd: dir, stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...env, WAYSTATION_SOCKET: socket, TEST_WICK_GUARD: guardId,
        ...(environmentModel === null ? {} : { WAYSTATION_WICK_MODEL: environmentModel }),
        ...(applicationWrite ? { WAYSTATION_APPLICATION_WRITE: "1" } : {}),
        ...(observationWrite ? { WAYSTATION_OBSERVATION_WRITE: "1" } : {}),
        ...(periodic ? { WAYSTATION_WICK: "1" } : {}),
        ...(dashboard ? { WAYSTATION_WICK_DASHBOARD: "1", WAYSTATION_WICK_DASHBOARD_DIRECTORY: directory } : {}),
        ...(freshnessMs === undefined ? {} : { WAYSTATION_WICK_DASHBOARD_FRESHNESS_MS: String(freshnessMs) }),
      },
    });
    let stderr = "";
    let result;
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { result = { error }; });
    child.once("close", (code, signal) => { result ??= { code, signal, stderr }; });
    const exited = () => until(() => result, `${name} to exit:\n${stderr}`, 4000);
    const raw = (operation, params) => post(socket, `/v1/wick/dashboard/${operation}`, params);
    const ok = async (operation, params) => {
      const response = await raw(operation, params);
      assert.equal(response.status, 200, `${name} ${operation}: ${JSON.stringify(response.body)}\n${stderr}`);
      return response.body;
    };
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
      refresh: (requestId, trigger = "open") => ok("refresh", { ...project, requestId, trigger }),
      latest: (requestId) => ok("latest", { ...project, requestId }),
      wait: (run) => ok("wait", { ...project, runId: run.id }),
      history: (date) => ok("history", { ...project, date }),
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
    directory, checkout, launch,
    setTime(time) {
      writeFileSync(`${clock}.next`, String(time));
      renameSync(`${clock}.next`, clock);
    },
    control(name, enabled) {
      const path = join(host, name);
      if (enabled) writeFileSync(path, "");
      else rmSync(path, { force: true });
    },
    expireBeforeHeadRename(run) { writeFileSync(join(host, "expire-head"), JSON.stringify(run)); },
    active(guardId = originalGuard) {
      try { return readFileSync(join(host, `active-${guardId}`), "utf8"); }
      catch (error) { if (error.code !== "ENOENT") throw error; return null; }
    },
    events: () => readFileSync(events, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line)),
  };
}

function started(response, time) {
  assert.equal(response.status, "started", JSON.stringify(response));
  assert.ok(typeof response.run?.id === "string" && response.run.id.length > 0);
  assert.equal(response.run.deadline, time + 5 * minute);
  return response.run;
}

async function published(daemon, run) {
  const result = await until(async () => {
    const state = await daemon.wait(run);
    return state.status === "pending" ? null : state;
  }, `run ${run.id} to publish`);
  assert.equal(result.status, "published", JSON.stringify(result));
  const { edition } = await daemon.latest();
  assert.equal(edition?.id, result.editionId);
  return edition;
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
    const readOnly = f.launch("settings-read-only", {
      dashboard: false, environmentModel: null, observationWrite: true,
    });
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

    const writer = f.launch("settings-writer", { dashboard: false, applicationWrite: true });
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
    assert.equal((await writer.refresh("generation-still-disabled", "manual")).status, "deferred");
    await writer.stop();

    const restarted = f.launch("settings-restarted", {
      dashboard: false, environmentModel: "fixture-provider/restart-env#new",
    });
    await restarted.ready();
    const afterRestart = await restarted.herdrSettings();
    assertWickModel(await afterRestart("get", {}), saved, false);
    assert.deepEqual(f.events(), [], "settings reads and writes must not invoke Wick");
  });

test("a Wick model save affects later periodic and dashboard runs without replacing active work",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t, { secondProject: true });
    const saved = "fixture-provider/future-model#deep";
    f.control("stall", true);
    f.control("stall-periodic", true);
    const daemon = f.launch("settings-live", { periodic: true, applicationWrite: true });
    await daemon.ready();
    const settings = await daemon.herdrSettings();
    const calls = (event) => f.events().filter((entry) => entry.event === event);
    const firstPeriodic = await until(() => calls("periodic")[0], "first periodic model call");
    assert.equal(firstPeriodic.model, model);

    const firstDashboard = started(await daemon.refresh("before-model-save", "manual"), initialTime);
    await until(() => f.events().some(({ event, runId }) => event === "host-open" && runId === firstDashboard.id),
      "the original dashboard run to enter inference");
    const before = f.events();
    assertWickModel(await settings("get", {}), model, true);
    assertWickModel(await settings("update", { wickModel: saved }), saved, true);
    assert.deepEqual(f.events(), before, "opening and saving Settings must not start or cancel inference");
    assert.equal(f.active(), firstDashboard.id, "the dashboard run must remain active");

    f.control("stall", false);
    f.control("stall-periodic", false);
    assert.equal((await published(daemon, firstDashboard)).model, model);
    const laterPeriodic = await until(() => calls("periodic")[1], "a later periodic model call");
    assert.notEqual(laterPeriodic.project, firstPeriodic.project, "save must not rerun the same project snapshot");
    assert.equal(laterPeriodic.model, saved);
    for (const call of [firstPeriodic, laterPeriodic]) {
      await until(async () => {
        const result = await daemon.post("/v1/wick/latest", { project: call.project });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        return result.body.answer?.text === `Review the fixture work using ${call.model}.`;
      }, `a recommendation for ${call.project} using ${call.model}`);
    }
    assert.deepEqual(calls("periodic"), [firstPeriodic, laterPeriodic]);
    assert.deepEqual(calls("dashboard").map(({ runId }) => runId), [firstDashboard.id]);

    const later = initialTime + 2 * minute;
    f.setTime(later);
    const nextDashboard = started(await daemon.refresh("after-model-save", "manual"), later);
    assert.equal((await published(daemon, nextDashboard)).model, saved);
    assert.deepEqual(calls("dashboard").map(({ runId, model }) => [runId, model]), [
      [firstDashboard.id, model],
      [nextDashboard.id, saved],
    ]);
  });

const admissionModel = "fixture-provider/at-admission#deep";
const laterModel = "fixture-provider/after-admission#balanced";

function admissionFixture(t, consumer) {
  const f = fixture(t);
  f.control(`${consumer}-before-admission`, true);
  f.control(`${consumer}-after-admission`, true);
  return f;
}

async function saveAcrossAdmission(f, daemon, consumer) {
  for (const [stage, wickModel] of [["before", admissionModel], ["after", laterModel]]) {
    const event = `${consumer}-${stage}-admission`;
    try {
      await until(() => f.events().find((entry) => entry.event === event), event);
      assert.equal(f.events().some((entry) => entry.event === consumer), false, "inference has not begun");
      const saved = await daemon.post("/v1/settings/update", { wickModel });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.wickModel, wickModel);
    } finally {
      f.control(event, false);
    }
  }
}

test("periodic Wick uses the model in effect at locked begin, not at dispatch or inference",
  { timeout: 30_000 }, async (t) => {
    const f = admissionFixture(t, "periodic");
    const daemon = f.launch("periodic-admission", { periodic: true, dashboard: false, applicationWrite: true });
    await daemon.ready();
    await saveAcrossAdmission(f, daemon, "periodic");

    const call = await until(() => f.events().find(({ event }) => event === "periodic"), "periodic inference");
    assert.equal(call.model, admissionModel);
  });

test("Dashboard uses the model in effect at locked refresh admission, not at dispatch or inference",
  { timeout: 30_000 }, async (t) => {
    const f = admissionFixture(t, "dashboard");
    const daemon = f.launch("dashboard-admission", { applicationWrite: true });
    await daemon.ready();
    const [response] = await Promise.all([
      daemon.refresh("dashboard-admission", "manual"),
      saveAcrossAdmission(f, daemon, "dashboard"),
    ]);

    const run = started(response, initialTime);
    const edition = await published(daemon, run);
    assert.equal(f.events().find(({ event, runId }) => event === "dashboard" && runId === run.id)?.model, admissionModel);
    assert.equal(edition.model, admissionModel);
  });

test("daemon flags share the Wick model but keep periodic exclusion independent of dashboard joins",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    f.control("stall", true);
    const both = f.launch("both", { periodic: true, freshnessMs: 2 * minute });
    await both.ready();
    const dashboard = f.launch("dashboard", { freshnessMs: 2 * minute });
    await dashboard.ready();
    assert.notEqual(both.pid, dashboard.pid);
    const periodic = await until(() => f.events().find(({ event }) => event === "periodic"), "periodic inference");
    assert.deepEqual(periodic, {
      event: "periodic", pid: both.pid, project: "alpha", checkout: f.checkout, model,
    });
    assert.equal(f.events().filter(({ event }) => event === "dashboard").length, 0);

    const excluded = f.launch("excluded", { periodic: true, dashboard: false });
    const exclusion = await excluded.exited();
    assert.equal(exclusion.code, 1, exclusion.stderr);
    assert.match(exclusion.stderr, /Wick producer lock/i);

    const race = await Promise.all([both.refresh("race-open"), dashboard.refresh("race-manual", "manual")]);
    assert.deepEqual(race.map(({ status }) => status).sort(), ["joined", "started"]);
    const run = started(race.find(({ status }) => status === "started"), initialTime);
    assert.deepEqual(race.find(({ status }) => status === "joined").run, run);
    await until(() => f.events().find(({ event }) => event === "host-open"), "one dashboard host session");
    assert.deepEqual(f.events().filter(({ event }) => event === "dashboard"), [{
      event: "dashboard", pid: race[0].status === "started" ? both.pid : dashboard.pid,
      runId: run.id, deadline: run.deadline, dashboardDirectory: f.directory, model,
    }]);

    f.control("stall", false);
    const first = await published(dashboard, run);
    assert.equal((await dashboard.refresh("fresh-open")).status, "fresh");
    const later = initialTime + 2 * minute + 1000;
    f.setTime(later);
    const next = started(await dashboard.refresh("past-configured-freshness"), later);
    assert.notEqual((await published(both, next)).id, first.id);
    assert.deepEqual(f.events().filter(({ event }) => event === "dashboard").at(-1), {
      event: "dashboard", pid: dashboard.pid, runId: next.id, deadline: next.deadline,
      dashboardDirectory: f.directory, model,
    });
    assert.equal(f.events().filter(({ event, pid }) => event === "periodic" && pid === dashboard.pid).length, 0);
  });

test("SIGKILL recovery cannot accept unknown-run cleanup from a different guard",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    const producer = f.launch("producer");
    await producer.ready();
    const first = started(await producer.refresh("save", "manual"), initialTime);
    const saved = await published(producer, first);
    const crashTime = initialTime + 2 * minute;
    f.setTime(crashTime);
    f.control("stall", true);
    f.control("unavailable", true);
    const crashed = started(await producer.refresh("crash", "manual"), crashTime);
    await until(() => f.events().find(({ event, runId }) => event === "host-open" && runId === crashed.id),
      "the producer to enter stalled inference");
    assert.equal((await producer.stop("SIGKILL")).signal, "SIGKILL");
    assert.equal(f.active(), crashed.id, "process death did not clean up the remote session");

    // Even the original deadline passing is not a substitute for host confirmation.
    const recoveryTime = crashed.deadline + minute;
    f.setTime(recoveryTime);
    f.control("stall", false);
    f.control("unavailable", false);
    // Both hosts accept the same neutral path. The replacement must match the
    // guard instance, not just that path or a successful cancel of an unknown ID.
    const wrongHost = f.launch("wrong-host", { guardId: differentGuard });
    await wrongHost.ready();
    assert.deepEqual((await wrongHost.latest()).edition, saved);
    assert.equal((await wrongHost.refresh("wrong-guard", "manual")).status, "deferred");
    assert.equal(f.active(), crashed.id);
    assert.equal(f.active(differentGuard), null);
    assert.deepEqual(f.events().filter(({ event }) => event === "dashboard").map(({ runId }) => runId),
      [first.id, crashed.id], "the foreign guard cannot admit overlapping inference");
    await wrongHost.stop();

    f.control("unavailable", true);
    const replacement = f.launch("replacement");
    await replacement.ready();
    assert.deepEqual((await replacement.latest()).edition, saved);
    assert.equal((await replacement.refresh("cleanup-unavailable", "manual")).status, "deferred");
    assert.deepEqual((await replacement.latest()).edition, saved);
    assert.equal(f.active(), crashed.id);
    const before = f.events();
    assert.deepEqual(before.filter(({ event }) => event === "dashboard").map(({ runId }) => runId), [first.id, crashed.id]);
    assert.ok(before.some(({ event, runId }) => event === "cancel-unconfirmed" && runId === crashed.id));
    assert.equal(before.some(({ event, runId }) => event === "cancel-confirmed" && runId === crashed.id), false);

    f.control("unavailable", false);
    const next = started(await replacement.refresh("cleanup-confirmed", "manual"), recoveryTime);
    assert.notEqual(next.id, crashed.id);
    const savedAfter = await published(replacement, next);
    const events = f.events();
    const confirmIndex = events.findIndex(({ event, runId }) => event === "cancel-confirmed" && runId === crashed.id);
    const modelIndex = events.findIndex(({ event, runId }) => event === "dashboard" && runId === next.id);
    assert.ok(confirmIndex >= 0 && modelIndex > confirmIndex, JSON.stringify(events));
    assert.ok(events.some(({ event, runId, dashboardDirectory, pid, binding }) => event === "cancel-attempt" &&
      runId === crashed.id && dashboardDirectory === f.directory && pid === replacement.pid &&
      binding === originalGuard), "recovery must use the durable pre-open guard identity");
    const history = await replacement.history(new Date(initialTime).toISOString().slice(0, 10));
    assert.deepEqual(history.editions.map(({ id }) => id).sort(), [saved.id, savedAfter.id].sort());
  });

test("fresh open retires a dead manual run and fences its guard without refreshing the page",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    const producer = f.launch("producer");
    await producer.ready();
    const saved = await published(producer, started(await producer.refresh("save", "manual"), initialTime));
    const later = initialTime + 2 * minute;
    f.setTime(later);
    f.control("stall", true);
    const requestId = "dead-manual";
    const crashed = started(await producer.refresh(requestId, "manual"), later);
    await until(() => f.events().find(({ event, runId }) => event === "host-open" && runId === crashed.id),
      "stalled manual inference");
    assert.equal((await producer.stop("SIGKILL")).signal, "SIGKILL");

    const replacement = f.launch("replacement");
    await replacement.ready();
    assert.equal((await replacement.refresh("fresh-open")).status, "fresh");
    const latest = await replacement.latest(requestId);
    assert.deepEqual(latest.edition, saved);
    assert.equal(latest.run, null);
    assert.equal(latest.outcome.status, "failed");
    assert.equal((await replacement.wait(crashed)).status, "failed");
    assert.equal(f.active(), null, "freshness must not bypass cleanup of an abandoned run");
    assert.ok(f.events().some(({ event, runId }) => event === "cancel-confirmed" && runId === crashed.id));
    assert.equal((await replacement.refresh(requestId, "manual")).status, "deferred",
      "the old request cannot join the dead run or be reused for a new one");
    assert.equal(f.events().filter(({ event }) => event === "dashboard").length, 2);
  });

test("discovering an abandonment hours after expiry does not restart cooldown or request retention",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    f.control("stall", true);
    const producer = f.launch("producer");
    await producer.ready();
    const requestId = "old-abandoned-request";
    const crashed = started(await producer.refresh(requestId), initialTime);
    await until(() => f.events().find(({ event, runId }) => event === "host-open" && runId === crashed.id),
      "stalled inference from the old request");
    assert.equal((await producer.stop("SIGKILL")).signal, "SIGKILL");
    const later = crashed.deadline + 3 * 60 * minute;
    f.setTime(later);
    f.control("stall", false);
    const replacement = f.launch("replacement");
    await replacement.ready();

    const response = await replacement.refresh("open-hours-later");
    const old = await replacement.latest(requestId);
    assert.deepEqual({ refresh: response.status, oldRequest: old.outcome.status }, {
      refresh: "started", oldRequest: "unknown",
    });
    await published(replacement, started(response, later));
    assert.ok(f.events().some(({ event, runId }) => event === "cancel-confirmed" && runId === crashed.id));
  });

test("a run expiring during the temporary head fsync never replaces the committed edition",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    const daemon = f.launch("producer");
    await daemon.ready();
    const saved = await published(daemon, started(await daemon.refresh("save", "manual"), initialTime));
    const later = initialTime + 2 * minute;
    f.setTime(later);
    f.control("stall", true);
    const requestId = "expired-before-head-rename";
    const expiring = started(await daemon.refresh(requestId, "manual"), later);
    await until(() => f.events().find(({ event, runId }) => event === "host-open" && runId === expiring.id),
      "inference before the publication fault");
    f.expireBeforeHeadRename(expiring);
    f.control("stall", false);
    await until(() => f.events().find(({ event, runId }) => event === "head-sync-expired" && runId === expiring.id),
      "clock advance after fsync and before the head rename");

    const latest = await daemon.latest(requestId);
    assert.deepEqual(latest.edition, saved, "the durable head must still point to the old edition");
    assert.equal(latest.run, null);
    assert.ok(["failed", "stale"].includes(latest.outcome.status));
    const date = new Date(initialTime).toISOString().slice(0, 10);
    assert.deepEqual((await daemon.history(date)).editions.map(({ id }) => id), [saved.id]);
  });

test("a deferred runner error with confirmed cleanup does not fence a restarted guard",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    const producer = f.launch("producer");
    await producer.ready();
    const saved = await published(producer, started(await producer.refresh("save", "manual"), initialTime));
    const later = initialTime + 2 * minute;
    f.setTime(later);
    f.control("defer-after-cleanup", true);
    const requestId = "rejected-configuration";
    const rejected = started(await producer.refresh(requestId, "manual"), later);
    await until(async () => (await producer.wait(rejected)).status === "failed", "failed configuration outcome");
    assert.deepEqual((await producer.latest(requestId)).edition, saved);
    assert.equal(f.active(), null);
    assert.ok(f.events().some(({ event, runId, pid }) =>
      event === "cancel-confirmed" && runId === rejected.id && pid === producer.pid));
    await producer.stop();

    f.control("defer-after-cleanup", false);
    const recoveryTime = later + 2 * minute;
    f.setTime(recoveryTime);
    const replacement = f.launch("replacement", { guardId: differentGuard });
    await replacement.ready();
    const latest = await replacement.latest(requestId);
    assert.equal(latest.outcome.status, "failed");
    assert.deepEqual(latest.edition, saved);
    const next = started(await replacement.refresh("new-guard", "manual"), recoveryTime);
    assert.notEqual((await published(replacement, next)).id, saved.id);
    assert.equal(f.events().some(({ event, runId, pid }) =>
      event === "cancel-attempt" && runId === rejected.id && pid === replacement.pid), false,
    "confirmed cleanup must not require another cancellation from the new guard");
  });

test("SIGTERM interrupts periodic Wick's active turn and closes the protected session before exit",
  { timeout: 30_000 }, async (t) => {
    // Keep the real runner, OpenCode client, deadlines and poll scheduler. Only
    // the remote endpoint is a fixture; wait never succeeds before cancellation.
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
    const daemon = f.launch("periodic", { periodic: true, dashboard: false });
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

test("graceful SIGTERM persists confirmed cancellation before a restart with a new guard",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    const producer = f.launch("producer");
    await producer.ready();
    const saved = await published(producer, started(await producer.refresh("save", "manual"), initialTime));
    const later = initialTime + 2 * minute;
    f.setTime(later);
    f.control("stall", true);
    f.control("confirm-on-abort", true);
    const requestId = "interrupted-by-sigterm";
    const interrupted = started(await producer.refresh(requestId, "manual"), later);
    await until(() => f.events().find(({ event, runId }) => event === "host-open" && runId === interrupted.id),
      "inference to be stalled before SIGTERM");
    const stopped = await producer.stop("SIGTERM");
    assert.equal(stopped.signal, null, stopped.stderr);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.equal(f.active(), null);
    assert.ok(f.events().some(({ event, runId, pid }) =>
      event === "cancel-confirmed" && runId === interrupted.id && pid === producer.pid));

    f.control("stall", false);
    f.control("confirm-on-abort", false);
    const recoveryTime = later + 2 * minute;
    f.setTime(recoveryTime);
    const replacement = f.launch("replacement", { guardId: differentGuard });
    await replacement.ready();
    const latest = await replacement.latest(requestId);
    assert.equal(latest.run, null);
    assert.equal(latest.outcome.status, "failed");
    assert.deepEqual(latest.edition, saved);
    const next = started(await replacement.refresh("after-graceful-stop", "manual"), recoveryTime);
    const updated = await published(replacement, next);
    assert.deepEqual((await replacement.history(new Date(initialTime).toISOString().slice(0, 10)))
      .editions.map(({ id }) => id).sort(), [saved.id, updated.id].sort());
  });
