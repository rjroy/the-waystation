import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join, dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const service = join(root, "bin", "waystation-service.mjs");

function fixture(t, beforeCleanup = async () => {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-ingress-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  const repo = join(dir, "repo");
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const key of ["WAYSTATION_URL", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS", "WAYSTATION_TAILSCALE_LOGIN",
    "WAYSTATION_TAILSCALE_DEVICES", "GIT_DIR", "GIT_WORK_TREE", "WAYSTATION_TEST_PAUSE_AT"]) delete env[key];
  t.after(async () => {
    try { await beforeCleanup(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  function run(executable, args, input) {
    const result = spawnSync(executable, args, {
      cwd: dir, env, encoding: "utf8", timeout: 10000,
      input: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  mkdirSync(repo);
  run("git", ["init", "-q", repo]);
  run(process.execPath, [join(root, "bin", "waystation.mjs"), "init"]);
  run(process.execPath, [join(root, "bin", "waystation.mjs"), "register", "alpha", repo]);
  const issue = JSON.parse(run(process.execPath, [join(root, "bin", "waystation-issue.mjs"), "create"], {
    project: "alpha", type: "task", name: "Ingress fixture",
  }));
  return { dir, store, socket, env, issue, record: join(store, "issues", `${issue.id}.md`) };
}

function post(socketPath, path, body) {
  return new Promise((done, fail) => {
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        try { done({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch { fail(new Error(`Non-JSON response: status ${res.statusCode}, body ${JSON.stringify(raw)}`)); }
      });
    });
    req.setTimeout(3000, () => req.destroy(new Error("service request timed out")));
    req.on("error", fail);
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

test("tailscale launcher reads work without identity headers and remains read-only", { timeout: 30000 }, async (t) => {
  let child;
  let exited;
  const f = fixture(t, async () => {
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try { await bounded(exited, "service did not stop", 3000); }
    catch (error) {
      child.kill("SIGKILL");
      await bounded(exited, "service did not exit after SIGKILL", 3000);
      throw error;
    }
  });
  const before = readFileSync(f.record);
  child = spawn(process.execPath, [service], {
    cwd: f.dir, env: { ...f.env, WAYSTATION_SOCKET: f.socket, WAYSTATION_INGRESS: "tailscale" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  exited = new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", (code, signal) => done({ code, signal }));
  });
  const work = await bounded((async () => {
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`tailscale launcher exited before becoming ready: ${output}`);
      }
      try { return await post(f.socket, "/v1/work", { project: "alpha" }); }
      catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
        await delay(50);
      }
    }
  })(), "tailscale launcher did not become ready");
  assert.equal(work.status, 200, JSON.stringify(work.body));
  assert.deepEqual(work.body, {
    project: "alpha", inProgress: [],
    ready: [{ id: f.issue.id, name: "Ingress fixture", priority: null, blocked: false }],
  });
  for (const path of ["/v1/issue/claim", "/v1/issue/update"]) {
    const response = await post(f.socket, path, {
      project: "alpha", id: f.issue.id, session: "forged-session", name: "changed",
    });
    assert.ok(response.status >= 400, `${path} unexpectedly succeeded`);
  }
  assert.deepEqual(readFileSync(f.record), before, "remote requests must not mutate canonical authority");
});

test("launcher rejects missing, invalid, and obsolete ingress configuration before binding", { timeout: 30000 }, async (t) => {
  const f = fixture(t);
  for (const [name, extra] of [
    ["unset", {}],
    ["invalid", { WAYSTATION_INGRESS: "invalid" }],
    ["obsolete login", { WAYSTATION_INGRESS: "tailscale", WAYSTATION_TAILSCALE_LOGIN: "approved@example.test" }],
    ["obsolete devices", { WAYSTATION_INGRESS: "tailscale", WAYSTATION_TAILSCALE_DEVICES: "stable-fixture-device" }],
    ["obsolete allowlist", { WAYSTATION_INGRESS: "tailscale", WAYSTATION_TAILSCALE_LOGIN: "approved@example.test",
      WAYSTATION_TAILSCALE_DEVICES: "stable-fixture-device" }],
  ]) {
    await t.test(name, () => {
      const result = spawnSync(process.execPath, [service], {
        cwd: f.dir, env: { ...f.env, WAYSTATION_SOCKET: f.socket, ...extra },
        encoding: "utf8", timeout: 5000, killSignal: "SIGKILL",
      });
      assert.ifError(result.error);
      assert.notEqual(result.status, 0, `${name}: launcher unexpectedly succeeded`);
      assert.match(result.stderr, name.startsWith("obsolete")
        ? /obsolete|unsupported|not supported|no longer|WAYSTATION_TAILSCALE_(LOGIN|DEVICES)/i
        : /ingress/i, `${name}: expected a clear configuration error`);
      assert.equal(existsSync(f.socket), false, `${name}: socket must not be created`);
      assert.equal(existsSync(`${f.socket}.lock`), false, `${name}: socket guard must not be created`);
    });
  }
});
