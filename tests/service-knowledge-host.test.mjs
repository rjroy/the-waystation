import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readKnowledgeHostsFile } from "../src/knowledge-host-auth.mjs";
import { startService } from "../src/service-socket.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const session = "ses_fixture_host_caller";
const token = "synthetic-test-host-token";
const authorization = `Waystation-Host fixture-host.${token}`;
const knowledgeHosts = { "fixture-host": createHash("sha256").update(token).digest("hex") };

async function fixture(t, options = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-knowledge-host-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  let server;
  t.after(async () => {
    try {
      if (server) {
        server.stopWorkers();
        server.closeIdleConnections();
        await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") || ["WAYSTATION_URL", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS",
      "WAYSTATION_SELECTION", "WAYSTATION_TEST_PAUSE_AT"].includes(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(dir, "absent-gitconfig");
  function run(program, args, input) {
    const result = spawnSync(program, args, {
      cwd: dir, env, encoding: "utf8", timeout: 10000,
      input: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  const admin = (...args) => run(process.execPath, [join(root, "bin", "waystation.mjs"), ...args]);
  const knowledge = (operation, input) => JSON.parse(run(process.execPath,
    [join(root, "bin", "waystation-knowledge.mjs"), operation], input));
  admin("init");
  const repo = join(dir, "alpha");
  mkdirSync(repo);
  run("git", ["init", "-q", repo]);
  admin("register", "alpha", repo);
  const original = knowledge("add", { session: "fixture", scope: "alpha", path: "guide.md", content: "Original guide" });
  server = await startService({ store, socket, ...options });
  const post = (body, credential, rawBody) => new Promise((done, fail) => {
    const headers = { "content-type": "application/json" };
    if (credential !== undefined) headers.authorization = credential;
    const req = request({ socketPath: socket, path: "/v1/knowledge/host/patch", method: "POST", headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => {
        try { done({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (error) { fail(error); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("service request timed out")));
    req.on("error", fail);
    req.end(rawBody ?? JSON.stringify(body));
  });
  const read = () => knowledge("get", { session: "fixture", scope: "alpha", path: "guide.md" });
  const body = {
    caller: { session, scope: { project: "alpha" } },
    input: { scope: "alpha", path: "guide.md", revision: original.revision, content: "Updated guide" },
  };
  return { original, post, read, body };
}

function denied(response) {
  assert.ok([401, 403].includes(response.status), `expected authorization denial, got ${JSON.stringify(response)}`);
}

test("host patch rejects missing, malformed, and incorrect credentials even with copied caller fields", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { applicationWrite: true, knowledgeHosts });
  for (const credential of [
    undefined, "", "Bearer synthetic-test-host-token", "Waystation-Host fixture-host",
    "Waystation-Host other-host.synthetic-test-host-token", "Waystation-Host fixture-host.wrong-token",
    `Waystation-Host fixture-host.x${token.slice(1)}`,
  ]) {
    denied(await f.post(f.body, credential));
    assert.deepEqual(f.read(), f.original);
  }
});

test("knowledge host verifier file must be owner-private and not a symlink", (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-knowledge-verifier-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hosts.json");
  const link = join(dir, "hosts-link.json");
  writeFileSync(path, JSON.stringify(knowledgeHosts), { mode: 0o600 });
  assert.deepEqual(readKnowledgeHostsFile(path), knowledgeHosts);
  symlinkSync(path, link);
  assert.throws(() => readKnowledgeHostsFile(link), /Invalid or unsafe knowledge hosts file/);
  chmodSync(path, 0o644);
  assert.throws(() => readKnowledgeHostsFile(path), /Invalid or unsafe knowledge hosts file/);
});

test("host patch is disabled without configured hosts, even with application writes enabled", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { applicationWrite: true });
  denied(await f.post(f.body, authorization));
  assert.deepEqual(f.read(), f.original);
});

test("host patch is disabled without explicit application write opt-in", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { knowledgeHosts });
  denied(await f.post(f.body, authorization));
  assert.deepEqual(f.read(), f.original);
});

test("a configured host patches canonical knowledge and stale revisions do not write", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { applicationWrite: true, knowledgeHosts });
  const response = await f.post(f.body, authorization);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const updated = f.read();
  assert.equal(updated.content, "Updated guide");
  assert.notEqual(updated.revision, f.original.revision);
  const stale = await f.post({ ...f.body, input: { ...f.body.input, content: "Stale overwrite" } }, authorization);
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.deepEqual(f.read(), updated);
});

test("host patch rejects malformed UTF-8 JSON without changing canonical knowledge", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { applicationWrite: true, knowledgeHosts });
  const prefix = JSON.stringify({ ...f.body, input: { ...f.body.input, content: "" } });
  const content = prefix.indexOf('"content":""') + '"content":"'.length;
  const raw = Buffer.concat([Buffer.from(prefix.slice(0, content)), Buffer.from([0xc3, 0x28]),
    Buffer.from(prefix.slice(content))]);
  const response = await f.post(f.body, authorization, raw);
  assert.equal(response.status, 400, JSON.stringify(response.body));
  assert.deepEqual(response.body, { error: "invalid_json" });
  assert.deepEqual(f.read(), f.original);
});

test("a configured host cannot patch an unregistered knowledge scope", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { applicationWrite: true, knowledgeHosts });
  const response = await f.post({
    ...f.body, input: { ...f.body.input, scope: "unregistered", content: "Wrong project" },
  }, authorization);
  assert.ok(response.status >= 400, JSON.stringify(response.body));
  assert.deepEqual(f.read(), f.original);
});
