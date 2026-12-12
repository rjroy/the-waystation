import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { startHttpsFixture } from "./https-fixture.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = pathToFileURL(join(root, "src", "server.mjs")).href;
const clientScript = `
  import plugin from ${JSON.stringify(entry)};
  const tools = new Map();
  let sessionLookup = false;
  const ctx = {
    options: JSON.parse(process.env.FIXTURE_OPTIONS ?? "{}"), location: { directory: process.env.FIXTURE_DIR },
    rpc: { async register() {} },
    tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); } },
    session: {
      async get() { sessionLookup = true; throw new Error("UNEXPECTED_SESSION_LOOKUP"); },
      async hook() {},
    },
  };
  let result;
  try {
    await plugin.setup(ctx);
    const work = tools.get("waystation_work");
    if (!work) throw new Error("work tool not registered");
    result = { phase: "work", ...(await work.execute({}, { sessionID: "fixture" })) };
  } catch (error) {
    result = { phase: "setup", error: error.message };
  }
  console.log(JSON.stringify({ ...result, sessionLookup }));
`;

function runClient(env) {
  return new Promise((resolveClient, reject) => {
    const clean = { ...process.env };
    for (const name of Object.keys(clean)) {
      if (name.startsWith("WAYSTATION_") || ["NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "GIT_DIR", "GIT_WORK_TREE"].includes(name)) delete clean[name];
    }
    const child = spawn(process.execPath, ["--input-type=module", "-e", clientScript], {
      cwd: root, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 10000);
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0, `client subprocess failed: ${stderr}`);
        resolveClient(JSON.parse(stdout));
      } catch (error) { reject(error); }
    });
  });
}

function runObservationCli(url, env = {}) {
  return new Promise((resolveClient, reject) => {
    const clean = { ...process.env };
    for (const name of Object.keys(clean)) {
      if (name.startsWith("WAYSTATION_") || ["NODE_OPTIONS", "NODE_EXTRA_CA_CERTS",
        "NODE_TLS_REJECT_UNAUTHORIZED", "GIT_DIR", "GIT_WORK_TREE"].includes(name)) delete clean[name];
    }
    const child = spawn(process.execPath, [
      join(root, "bin", "waystation.mjs"), "observation", "--service-url", url, "--service-project", "alpha",
      "create", "--project", "alpha", "--text", "HTTPS observation",
    ], { cwd: root, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 10000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`CLI terminated by ${signal}: ${stderr}`));
      else resolveClient({ code, stdout, stderr });
    });
  });
}

test("plugin HTTPS transport uses trusted TLS and fails closed", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-https-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  const { url, caFile } = await startHttpsFixture(t, dir, { handler(req, res) {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/v1/observation/create" ? {
        id: "alpha-abc", project: "alpha", name: "HTTPS observation", status: "observation",
        revision: "a".repeat(64), type: "task", parent: null, blocked_by: [], priority: null,
        description: "", notes: "", ready: false,
      } : {
        project: "alpha", inProgress: [],
        ready: [{ id: "alpha-1", name: "HTTPS authority work", priority: null, blocked: false }],
      }));
    });
  } });
  const base = { WAYSTATION_URL: url, WAYSTATION_PROJECT: "alpha", FIXTURE_DIR: dir, WAYSTATION_STORE: join(dir, "decoy") };

  await t.test("URL alone selects service mode and posts the explicit project", async () => {
    const result = await runClient({ ...base, NODE_EXTRA_CA_CERTS: caFile });
    assert.equal(result.phase, "work", JSON.stringify(result));
    assert.equal(result.sessionLookup, false);
    assert.match(result.content, /Project: alpha/);
    assert.match(result.content, /HTTPS authority work/);
    assert.deepEqual(requests, [{ method: "POST", path: "/v1/work", body: { project: "alpha" } }]);
    assert.equal(existsSync(base.WAYSTATION_STORE), false);
  });

  await t.test("missing HTTPS does not use a configured store or connect to a live legacy socket", async () => {
    const socket = join(dir, "legacy.sock");
    let socketConnections = 0;
    const legacy = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ project: "alpha", inProgress: [], ready: [
        { id: "alpha-2", name: "UNIX SOCKET DECOY", priority: null, blocked: false },
      ] }));
    });
    legacy.on("connection", () => { socketConnections++; });
    const ready = once(legacy, "listening");
    legacy.listen(socket);
    await ready;
    try {
      for (const config of [
        {},
        { WAYSTATION_MODE: "local" },
        { WAYSTATION_MODE: "service" },
        { FIXTURE_OPTIONS: JSON.stringify({ store: base.WAYSTATION_STORE }) },
        { WAYSTATION_SOCKET: socket },
        { FIXTURE_OPTIONS: JSON.stringify({ serviceSocket: socket }) },
        { WAYSTATION_URL: url, FIXTURE_OPTIONS: JSON.stringify({ serviceSocket: socket }) },
      ]) {
        const before = requests.length;
        const result = await runClient({ ...base, WAYSTATION_URL: undefined, ...config, NODE_EXTRA_CA_CERTS: caFile });
        const message = result.error ?? result.content;
        assert.match(message, /waystation_url|https|socket|local mode|transport/i, JSON.stringify({ config, result }));
        assert.equal(result.sessionLookup, false, JSON.stringify({ config, result }));
        assert.equal(requests.length, before);
        assert.equal(socketConnections, 0);
        assert.equal(existsSync(base.WAYSTATION_STORE), false);
      }
    } finally {
      await new Promise((done, fail) => legacy.close((error) => error ? fail(error) : done()));
    }
  });

  for (const [name, config] of [
    ["plaintext HTTP", { WAYSTATION_URL: url.replace("https:", "http:") }],
    ["non-HTTPS scheme", { WAYSTATION_URL: url.replace("https:", "ftp:") }],
    ["contradictory local mode", { WAYSTATION_MODE: "local" }],
    ["dual transports", { WAYSTATION_SOCKET: join(dir, "socket") }],
    ["missing explicit project", { WAYSTATION_PROJECT: "" }],
  ]) {
    await t.test(`rejects ${name}`, async () => {
      const before = requests.length;
      const result = await runClient({ ...base, ...config, NODE_EXTRA_CA_CERTS: caFile });
      assert.equal(result.phase, "setup", JSON.stringify(result));
      assert.match(result.error, /url|https|transport|conflict|project|socket/i);
      assert.equal(result.sessionLookup, false);
      assert.equal(requests.length, before);
    });
  }

  for (const socket of ["", "   "]) {
    for (const withUrl of [true, false]) {
      await t.test(`rejects ${socket ? "whitespace" : "blank"} socket ${withUrl ? "with" : "without"} HTTPS URL`, async () => {
        const before = requests.length;
        const result = await runClient({
          ...base, WAYSTATION_URL: withUrl ? url : undefined, WAYSTATION_SOCKET: socket,
          NODE_EXTRA_CA_CERTS: caFile,
        });
        assert.equal(result.phase, "setup", JSON.stringify(result));
        assert.match(result.error, /socket|transport|conflict/i);
        assert.equal(result.sessionLookup, false);
        assert.equal(requests.length, before);
      });
    }
  }

  for (const insecureEnv of [false, true]) {
    await t.test(`untrusted certificate fails without local fallback${insecureEnv ? " even with ambient TLS verification disabled" : ""}`, async () => {
      const before = requests.length;
      const result = await runClient({
        ...base, ...(insecureEnv ? { NODE_TLS_REJECT_UNAUTHORIZED: "0" } : {}),
      });
      if (result.phase === "setup" && insecureEnv) {
        assert.match(result.error, /tls|certificate|verification|NODE_TLS_REJECT_UNAUTHORIZED/i);
      } else {
        assert.equal(result.phase, "work", JSON.stringify(result));
        assert.match(result.content, /cannot read work|failed|error/i);
        assert.match(result.content, /certificate|cert|self.signed|issuer|tls/i);
        assert.doesNotMatch(result.content, /UNEXPECTED_SESSION_LOOKUP|HTTPS authority work/);
      }
      assert.equal(result.sessionLookup, false);
      assert.equal(requests.length, before);
    });
  }

  await t.test("observation write reports untrusted TLS, not an unknown write outcome", async () => {
    const before = requests.length;
    const store = join(dir, "observation-decoy");
    const result = await runObservationCli(url, { WAYSTATION_STORE: store });
    assert.notEqual(result.code, 0, result.stdout);
    assert.match(result.stderr, /certificate|cert|self.signed|issuer|tls/i);
    assert.doesNotMatch(result.stderr, /unknown|re-?read.*retr/i);
    assert.equal(requests.length, before);
    assert.equal(existsSync(store), false);
  });

  await t.test("explicit observation service arguments use verified HTTPS", async () => {
    const before = requests.length;
    const store = join(dir, "observation-decoy");
    const result = await runObservationCli(url, { NODE_EXTRA_CA_CERTS: caFile, WAYSTATION_STORE: store });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).name, "HTTPS observation");
    assert.deepEqual(requests.slice(before), [{
      method: "POST", path: "/v1/observation/create",
      body: { project: "alpha", text: "HTTPS observation" },
    }]);
    assert.equal(existsSync(store), false);
  });
});
