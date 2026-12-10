import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startService } from "../src/service-socket.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const login = "approved@example.test";
const deviceId = "stable-fixture-device";
const ip = "100.101.102.103";
const trustedHeaders = ["X-Forwarded-For", ip, "Tailscale-User-Login", login];

function post(socketPath, path, body, headers = trustedHeaders) {
  return new Promise((done, fail) => {
    const req = request({
      socketPath, path, method: "POST",
      headers: ["Host", "localhost", "Content-Type", "application/json", ...headers],
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        try { done({ status: res.statusCode, body: JSON.parse(rawBody) }); }
        catch {
          fail(new Error(`Non-JSON response: status ${res.statusCode}, body ${JSON.stringify(rawBody)}`));
        }
      });
    });
    req.setTimeout(8000, () => req.destroy(new Error("request timed out")));
    req.on("error", fail);
    req.end(JSON.stringify(body));
  });
}

test("launcher refuses an unset ingress before creating its socket or guard", { timeout: 20000 }, (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-ingress-cli-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, "store");
  const socket = join(dir, "s");
  const repo = join(dir, "repo");
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const key of ["WAYSTATION_SOCKET", "WAYSTATION_INGRESS", "WAYSTATION_TAILSCALE_LOGIN", "WAYSTATION_TAILSCALE_DEVICES",
    "GIT_DIR", "GIT_WORK_TREE", "WAYSTATION_TEST_PAUSE_AT"]) delete env[key];
  mkdirSync(repo);
  function setup(executable, args) {
    const result = spawnSync(executable, args, { cwd: dir, env, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
  }
  setup("git", ["init", "-q", repo]);
  setup(process.execPath, [join(root, "bin/waystation.mjs"), "init"]);
  setup(process.execPath, [join(root, "bin/waystation.mjs"), "register", "alpha", repo]);

  const result = spawnSync(process.execPath, [join(root, "bin/waystation-service.mjs")], {
    cwd: dir, env: { ...env, WAYSTATION_SOCKET: socket }, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, `launcher accepted unset ingress: ${result.stderr}`);
  assert.match(result.stderr, /ingress/i, "startup error should identify the missing ingress configuration");
  assert.equal(existsSync(socket), false, "startup failure must not create a socket");
  assert.equal(existsSync(`${socket}.lock`), false, "startup failure must not create a socket guard");
});

test("tailnet ingress admits only a verified login and device and remains read-only", { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-ingress-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  const repo = join(dir, "repo");
  let server;
  let holder;
  let holderExit;
  t.after(async () => {
    try {
      if (holder) {
        holder.stdin.end();
        await holderExit;
      }
      server?.stopWorkers();
      if (server?.listening) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  mkdirSync(repo);
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const key of ["WAYSTATION_SOCKET", "GIT_DIR", "GIT_WORK_TREE", "WAYSTATION_TEST_PAUSE_AT"]) delete env[key];
  function run(executable, args, input) {
    const result = spawnSync(executable, args, {
      cwd: dir, env, encoding: "utf8", timeout: 10000,
      input: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  run("git", ["init", "-q", repo]);
  run(process.execPath, [join(root, "bin/waystation.mjs"), "init"]);
  run(process.execPath, [join(root, "bin/waystation.mjs"), "register", "alpha", repo]);
  const issue = JSON.parse(run(process.execPath, [join(root, "bin/waystation-issue.mjs"), "create"], {
    project: "alpha", type: "task", name: "Ingress fixture",
  }));
  const recordPath = join(store, "issues", `${issue.id}.md`);
  const before = readFileSync(recordPath);
  let resolvePeer = async () => ({ login, deviceId });
  const lookups = [];
  server = await startService({
    store, socket,
    ingress: {
      mode: "tailscale", login, devices: [deviceId],
      resolvePeer: async (address) => {
        lookups.push(address);
        return resolvePeer(address);
      },
    },
  });

  const work = () => post(socket, "/v1/work", { project: "alpha" });
  const denied = (response) => assert.equal(response.status, 403, JSON.stringify(response.body));

  await t.test("matching peer returns canonical work", async () => {
    lookups.length = 0;
    const response = await work();
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body, {
      project: "alpha", inProgress: [],
      ready: [{ id: issue.id, name: "Ingress fixture", priority: null, blocked: false }],
    });
    assert.deepEqual(lookups, [ip], "resolver must receive the single validated IP");
  });

  for (const [name, headers] of [
    ["missing forwarded address", ["Tailscale-User-Login", login]],
    ["missing login", ["X-Forwarded-For", ip]],
    ["duplicate forwarded address", [...trustedHeaders, "X-Forwarded-For", ip]],
    ["duplicate login", [...trustedHeaders, "Tailscale-User-Login", login]],
    ["forwarded address list", ["X-Forwarded-For", `${ip}, 100.101.102.104`, "Tailscale-User-Login", login]],
    ["address with port", ["X-Forwarded-For", `${ip}:443`, "Tailscale-User-Login", login]],
    ["empty login", ["X-Forwarded-For", ip, "Tailscale-User-Login", ""]],
    ["login list", ["X-Forwarded-For", ip, "Tailscale-User-Login", `${login}, other@example.test`]],
  ]) {
    await t.test(name, async () => {
      lookups.length = 0;
      denied(await post(socket, "/v1/work", { project: "alpha" }, headers));
      assert.deepEqual(lookups, [], "malformed identity headers must not reach the resolver");
    });
  }

  for (const [name, resolver, headers] of [
    ["lookup miss", async () => null, trustedHeaders],
    ["lookup error", async () => { throw new Error("WhoIs unavailable"); }, trustedHeaders],
    ["resolved login mismatch", async () => ({ login: "other@example.test", deviceId }), trustedHeaders],
    ["forwarded login mismatch", async () => ({ login, deviceId }), ["X-Forwarded-For", ip, "Tailscale-User-Login", "other@example.test"]],
    ["device not allowed", async () => ({ login, deviceId: "other-device" }), trustedHeaders],
  ]) {
    await t.test(name, async () => {
      lookups.length = 0;
      resolvePeer = resolver;
      try {
        denied(await post(socket, "/v1/work", { project: "alpha" }, headers));
        assert.deepEqual(lookups, [ip]);
      } finally {
        resolvePeer = async () => ({ login, deviceId });
      }
    });
  }

  await t.test("verified peer cannot claim or mutate", async () => {
    for (const path of ["/v1/issue/claim", "/v1/issue/update"]) {
      const response = await post(socket, path, {
        project: "alpha", id: issue.id, session: "forged-session", name: "changed",
      });
      assert.ok(response.status >= 400, `${path} unexpectedly succeeded`);
    }
    assert.deepEqual(readFileSync(recordPath), before);
  });

  await t.test("denial occurs before dispatch to the contended store worker", async () => {
    const lock = join(dir, ".store.waystation.lock");
    holder = spawn("flock", ["--no-fork", "-x", lock, process.execPath, "-e",
      "process.stdout.write('locked\\n'); process.stdin.resume();"], { stdio: ["pipe", "pipe", "pipe"] });
    holderExit = new Promise((done, fail) => {
      holder.once("error", fail);
      holder.once("close", (code) => code === 0 ? done() : fail(new Error(`lock holder exited: ${code}`)));
    });
    await Promise.race([
      new Promise((done) => holder.stdout.once("data", done)),
      holderExit.then(() => { throw new Error("lock holder exited before acquiring lock"); }),
    ]);
    // The lock stays held through the response. A dispatched work request
    // eventually reports read_failed instead of the required authorization denial.
    denied(await post(socket, "/v1/work", { project: "alpha" }, []));
    assert.deepEqual(readFileSync(recordPath), before);
  });
});
