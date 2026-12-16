import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { figure, page, prose } from "./herdr-wick-publication-fixtures.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const initialTime = Date.parse("2026-12-13T12:00:00Z");
const scope = { project: "alpha" };
const versionSetting = "WAYSTATION_WICK_DASHBOARD_PUBLICATION_VERSION";
const v1 = {
  version: 1,
  brief: { text: "Alpha has a dashboard.", refs: ["alpha"] },
  blocks: [{ type: "text", text: "This is the legacy layout.", refs: ["alpha"] }],
};
const v2 = page(prose("fact", "Alpha has a dashboard.", ["alpha"]));
const v2WithFigure = page(
  prose("fact", "Alpha has another dashboard edition.", ["alpha"]),
  { ...figure(), refs: ["alpha"] },
);

// The launcher and daemon run unchanged in the copy. Inject the OpenCode
// responses at the runner's client seam, as in wick-dashboard-runner.test.mjs.
// The alternate runner deliberately skips output parsing so that rejection
// at the daemon's publication boundary is covered independently.
const openCodeFixture = `
  import { appendFileSync, readFileSync } from "node:fs";
  import { createWickOpenCodeRunner as createRunner } from "./wick-opencode-real.mjs";

  const binding = "11111111-1111-4111-8111-111111111111";
  const record = (text) => appendFileSync(process.env.TEST_WICK_PROMPTS, JSON.stringify(text) + "\\n");
  const reply = () => readFileSync(process.env.TEST_WICK_REPLY, "utf8");
  export function createWickOpenCodeRunner() {
    if (process.env.TEST_WICK_SKIP_RUNNER_VALIDATION === "1") {
      return async ({ onGuardBinding }) => {
        await onGuardBinding(binding);
        record("fixture runner returned an unvalidated document");
        return JSON.parse(reply());
      };
    }
    return createRunner({
      discover: async () => ({ url: "http://fixture.invalid" }),
      headers: async () => ({}),
      makeClient: async () => ({
        rpc: () => ({
          identity: async () => ({ binding }),
          open: async () => ({ sessionID: "ses_publication_fixture" }),
          cancel: async () => ({}),
        }),
        session: { prompt: async ({ text }) => record(text) },
        experimental: { session: { wait: async () => {} } },
        message: { list: async ({ type }) => ({
          data: type === "idle"
            ? [{ type: "idle", time: { created: 4 }, outcome: "succeeded" }]
            : [{
              id: "msg_publication_fixture", type: "assistant", time: { created: 2, completed: 3 },
              finish: "stop", content: [{ type: "text", text: reply() }],
            }],
        }) },
      }),
    });
  }
`;

function post(socketPath, route, body) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path: route, method: "POST", headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(5000),
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function until(check, description) {
  const deadline = performance.now() + 8_000;
  do {
    const value = await check();
    if (value) return value;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

function fixture(t) {
  const cwd = mkdtempSync("/tmp/opencode/ws-wick-rollout-");
  const children = new Set();
  t.after(async () => {
    try { await Promise.all([...children].map(({ stop }) => stop())); }
    finally {
      rmSync(cwd, { recursive: true, force: true });
      assert.equal(existsSync(cwd), false, "rollout fixture removed");
    }
  });

  const app = join(cwd, "app");
  const checkout = join(cwd, "alpha");
  const neutral = join(cwd, "neutral");
  const clock = join(cwd, "clock");
  const clockHook = join(cwd, "clock.mjs");
  const reply = join(cwd, "reply.json");
  const prompts = join(cwd, "prompts.jsonl");
  for (const path of [app, neutral]) mkdirSync(path);
  for (const tree of ["bin", "src"]) cpSync(join(repo, tree), join(app, tree), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(app, "node_modules"), "dir");
  renameSync(join(app, "src", "wick-opencode.mjs"), join(app, "src", "wick-opencode-real.mjs"));
  writeFileSync(join(app, "src", "wick-opencode.mjs"), openCodeFixture);
  writeFileSync(clockHook, `
    import { readFileSync } from "node:fs";
    Date.now = () => Number(readFileSync(process.env.TEST_WICK_CLOCK, "utf8"));
  `);
  writeFileSync(clock, String(initialTime));
  writeFileSync(prompts, "");
  const env = {
    PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, XDG_CONFIG_HOME: join(cwd, "config"),
    XDG_CACHE_HOME: join(cwd, "cache"), XDG_DATA_HOME: join(cwd, "data"),
    XDG_STATE_HOME: join(cwd, "state"), XDG_RUNTIME_DIR: cwd,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    WAYSTATION_MODE: "local", WAYSTATION_INGRESS: "local", WAYSTATION_STORE: join(cwd, "store"),
    TEST_WICK_CLOCK: clock, TEST_WICK_PROMPTS: prompts, TEST_WICK_REPLY: reply,
  };
  const run = (file, args) => execFileSync(file, args, { cwd, env, timeout: 10_000 });
  const admin = (...args) => run(process.execPath, [join(app, "bin", "waystation.mjs"), ...args]);
  admin("init");
  run("git", ["init", "-q", checkout]);
  run("git", ["-C", checkout, "remote", "add", "origin", "https://github.com/fixture/alpha.git"]);
  admin("register", "alpha", checkout);

  let socketIndex = 0;
  function launch({ version, enabled = true, skipRunnerValidation = false } = {}) {
    const socket = join(cwd, `socket-${socketIndex++}`);
    const child = spawn(process.execPath, [join(app, "bin", "waystation-service.mjs")], {
      cwd, stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...env, WAYSTATION_SOCKET: socket, NODE_OPTIONS: `--import=${pathToFileURL(clockHook).href}`,
        ...(enabled ? { WAYSTATION_WICK_DASHBOARD: "1", WAYSTATION_WICK_DASHBOARD_DIRECTORY: neutral } : {}),
        ...(version === undefined ? {} : { [versionSetting]: version }),
        ...(skipRunnerValidation ? { TEST_WICK_SKIP_RUNNER_VALIDATION: "1" } : {}),
      },
    });
    let stderr = "";
    let result;
    child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
    child.once("error", (error) => { result = { error }; });
    child.once("close", (code, signal) => { result ??= { code, signal, stderr }; });
    const exited = () => until(() => result, `daemon exit: ${stderr}`);
    const daemon = {
      exited,
      ready: () => until(async () => {
        assert.equal(result, undefined, `daemon exited during startup: ${stderr}`);
        try { return (await post(socket, "/v1/work", scope)).status === 200; }
        catch (error) {
          if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
          return false;
        }
      }, "daemon readiness"),
      async dashboard(operation, fields) {
        const response = await post(socket, `/v1/wick/dashboard/${operation}`, { ...scope, ...fields });
        assert.equal(response.status, 200, `${operation}: ${JSON.stringify(response.body)}\n${stderr}`);
        return response.body;
      },
      async stop() {
        if (!result) child.kill("SIGTERM");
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

  const archive = join(cwd, ".store.dashboard");
  return {
    launch,
    at(time) {
      writeFileSync(`${clock}.next`, String(time));
      renameSync(`${clock}.next`, clock);
    },
    replyWith(document) { writeFileSync(reply, JSON.stringify(document)); },
    prompts: () => readFileSync(prompts, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    bundles: () => readdirSync(archive).filter((name) => /^edition-.*\.json$/.test(name)),
    saved: (id) => JSON.parse(readFileSync(join(archive, `edition-${id}.json`), "utf8")).edition,
  };
}

async function regenerate(daemon, requestId) {
  const admission = await daemon.dashboard("refresh", { requestId, trigger: "manual" });
  assert.equal(admission.status, "started", JSON.stringify(admission));
  return until(async () => {
    const outcome = await daemon.dashboard("wait", { runId: admission.run.id });
    return outcome.status !== "pending" && outcome;
  }, `terminal outcome for ${requestId}`);
}

async function publish(f, daemon, requestId, document, previousEditionId = null) {
  f.replyWith(document);
  const outcome = await regenerate(daemon, requestId);
  assert.equal(outcome.status, "published", JSON.stringify(outcome));
  const edition = f.saved(outcome.editionId);
  const { version } = document;
  assert.deepEqual(edition.document, document);
  assert.deepEqual(
    [edition.schemaVersion, edition.rendererVersion, edition.promptVersion],
    [version, version, version === 2 ? 3 : 2],
  );
  assert.equal(edition.previousEditionId, previousEditionId);
  const prompt = f.prompts().at(-1);
  assert.match(prompt, new RegExp(`\\b(?:v|version["']?\\s*[:=]?\\s*)${version}\\b`, "i"));
  assert.match(prompt, version === 2 ? /\bchildren\b/i : /\bbrief\b/i);
  return edition;
}

test("the production daemon defaults to V1, opts into V2, and replays both with generation off",
  { timeout: 40_000 }, async (t) => {
    const f = fixture(t);
    const defaultDaemon = f.launch();
    await defaultDaemon.ready();
    const legacy = await publish(f, defaultDaemon, "legacy", v1);
    await defaultDaemon.stop();

    f.at(initialTime + 60_000);
    const v2Daemon = f.launch({ version: "2" });
    await v2Daemon.ready();
    const simple = await publish(f, v2Daemon, "v2-text", v2, legacy.id);
    f.at(initialTime + 120_000);
    const illustrated = await publish(f, v2Daemon, "v2-geometry", v2WithFigure, simple.id);
    await v2Daemon.stop();

    const reader = f.launch({ enabled: false });
    await reader.ready();
    const latest = await reader.dashboard("latest");
    assert.equal(latest.available, false);
    assert.deepEqual(latest.edition, illustrated);
    const { editions } = await reader.dashboard("history");
    assert.deepEqual(editions, [illustrated, simple, legacy].map(({ id, publishedAt }) => ({ id, publishedAt })));
    for (const edition of [legacy, simple, illustrated]) {
      assert.deepEqual((await reader.dashboard("edition", { editionId: edition.id })).edition, edition);
    }
    assert.equal((await reader.dashboard("refresh", { requestId: "disabled", trigger: "manual" })).status, "deferred");
    assert.equal(f.prompts().length, 3);
  });

test("the production daemon rejects invalid dashboard publication settings at startup",
  { timeout: 30_000 }, async (t) => {
    const f = fixture(t);
    await Promise.all(["", "3", "02", "preview"].map(async (version) => {
      const result = await f.launch({ version }).exited();
      assert.equal(result.code, 1, `invalid setting ${JSON.stringify(version)}: ${JSON.stringify(result)}`);
      assert.ok(result.stderr.includes(versionSetting), result.stderr);
    }));
  });

for (const [label, version, wrongDocument] of [
  ["default V1", undefined, v2],
  ["explicit V2", "2", v1],
]) {
  test(`${label} does not write an otherwise valid edition of the wrong version`,
    { timeout: 25_000 }, async (t) => {
      const f = fixture(t);
      const daemon = f.launch({ version, skipRunnerValidation: true });
      await daemon.ready();
      f.replyWith(wrongDocument);
      const outcome = await regenerate(daemon, "wrong-version");
      assert.deepEqual(f.prompts(), ["fixture runner returned an unvalidated document"]);
      assert.equal(outcome.status, "failed", JSON.stringify(outcome));
      assert.equal((await daemon.dashboard("latest")).edition, null);
      assert.deepEqual((await daemon.dashboard("history")).editions, []);
      assert.deepEqual(f.bundles(), [], "a rejected document must not leave an unlinked bundle");
    });
}
