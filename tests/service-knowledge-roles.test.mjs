import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assignKnowledgeWorkerLocked, runKnowledgeOperationLocked } from "../src/knowledge-store.mjs";
import { startService } from "../src/service-socket.mjs";
import { withStoreLock } from "../src/store-init.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tokens = { alpha: "synthetic-alpha-token", beta: "synthetic-beta-token" };
const hosts = Object.fromEntries(Object.entries(tokens).map(([id, token]) =>
  [id, createHash("sha256").update(token).digest("hex")]));
const credential = (host) => `Waystation-Host ${host}.${tokens[host]}`;
const curator = "ses_curator_fixture";
const reviewer = "ses_reviewer_fixture";
const identity = (host, session) => `host:${host}:${session}`;

async function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-knowledge-roles-");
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
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "absent-gitconfig") };
  for (const key of Object.keys(env)) {
    if ((key.startsWith("GIT_") && !["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"].includes(key)) ||
        ["WAYSTATION_URL", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS", "WAYSTATION_SELECTION",
          "WAYSTATION_TEST_PAUSE_AT"].includes(key)) delete env[key];
  }
  function run(program, args) {
    const result = spawnSync(program, args, { cwd: dir, env, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  const admin = (...args) => run(process.execPath, [join(root, "bin", "waystation.mjs"), ...args]);
  admin("init");
  for (const project of ["alpha", "beta"]) {
    const repo = join(dir, project);
    mkdirSync(repo);
    run("git", ["init", "-q", repo]);
    admin("register", project, repo);
  }
  const locked = (fn) => withStoreLock(store, fn);
  const operation = (name, input, session = "fixture") =>
    locked(() => runKnowledgeOperationLocked(store, name, input, { sessionID: session }));
  const original = operation("add", { scope: "alpha", path: "guide.md", content: "Original guide" });
  const imported = operation("import", { project: "alpha", data: "Source material" });
  const assign = (role, host, session) => locked(() =>
    assignKnowledgeWorkerLocked(store, { proposal: imported.id, role }, identity(host, session)));
  const read = () => operation("get", { scope: "alpha", path: "guide.md" });
  const proposal = () => operation("proposal-get", { proposal: imported.id });
  server = await startService({ store, socket, applicationWrite: true, knowledgeHosts: hosts });
  const post = (route, session, input, auth = credential("alpha"), project = "alpha") => new Promise((done, fail) => {
    const headers = { "content-type": "application/json" };
    if (auth !== null) headers.authorization = auth;
    const req = request({ socketPath: socket, path: `/v1/knowledge/host/${route}`, method: "POST", headers }, (res) => {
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
    req.end(JSON.stringify({ caller: { session, scope: { project } }, input }));
  });
  const change = { operation: "patch", scope: "alpha", path: "guide.md",
    revision: original.revision, content: "Reviewed guide" };
  return { original, imported, assign, operation, read, proposal, post, change, server, socket, store };
}

function ok(response) {
  assert.equal(response.status, 200, JSON.stringify(response));
}

function denied(response) {
  assert.ok(response.status >= 400 && response.body.error !== "not_found", JSON.stringify(response));
}

test("protected import persists source and proposal-get observes it", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const response = await f.post("import", "ses_import_fixture", { project: "alpha", data: "New source" });
  ok(response);
  const result = response.body;
  const read = await f.post("proposal-get", "ses_import_fixture", { proposal: result.id });
  ok(read);
  assert.equal(read.body.original, "New source");
  assert.equal(read.body.status, "pending");
  assert.deepEqual(f.read(), f.original);
});

test("protected proposal-get reads only the active project's proposal", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const input = { proposal: f.imported.id };
  denied(await f.post("proposal-get", curator, input, null));
  denied(await f.post("proposal-get", curator, input, credential("alpha"), "beta"));
  const response = await f.post("proposal-get", curator, input);
  ok(response);
  assert.equal(response.body.original, "Source material");
  assert.deepEqual(f.read(), f.original);
});

test("only assigned host curator stages, without publishing", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const grant = f.assign("curator", "alpha", curator);
  const input = { proposal: f.imported.id, generation: grant.generation, revision: grant.revision, changes: [f.change] };
  const before = f.proposal();
  for (const [session, auth, project] of [
    [curator, credential("beta"), "alpha"], ["ses_wrong_fixture", credential("alpha"), "alpha"],
    [curator, null, "alpha"], [curator, credential("alpha"), "beta"],
  ]) {
    denied(await f.post("proposal-edit", session, input, auth, project));
    assert.deepEqual(f.proposal(), before);
    assert.deepEqual(f.read(), f.original);
  }
  denied(await f.post("proposal-edit", curator, { ...input, generation: grant.generation + 1 }));
  assert.deepEqual(f.proposal(), before);
  const staged = await f.post("proposal-edit", curator, input);
  ok(staged);
  const stored = f.proposal();
  assert.equal(stored.candidates.length, 1);
  assert.equal(stored.candidates[0].author, identity("alpha", curator));
  assert.equal(stored.candidates[0].changes[0].content, f.change.content);
  assert.deepEqual(f.read(), f.original);
});

test("only independent assigned reviewer accepts the exact current candidate", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const curatorGrant = f.assign("curator", "alpha", curator);
  f.operation("proposal-edit", { proposal: f.imported.id, generation: curatorGrant.generation,
    revision: curatorGrant.revision, changes: [f.change] }, identity("alpha", curator));
  const grant = f.assign("reviewer", "alpha", reviewer);
  const input = { proposal: f.imported.id, generation: grant.generation, revision: grant.revision };
  const before = f.proposal();
  for (const [session, auth, project] of [
    [reviewer, credential("beta"), "alpha"], ["ses_wrong_fixture", credential("alpha"), "alpha"],
    [reviewer, null, "alpha"], [reviewer, credential("alpha"), "beta"],
  ]) {
    denied(await f.post("accept", session, input, auth, project));
    assert.deepEqual(f.proposal(), before);
    assert.deepEqual(f.read(), f.original);
  }
  denied(await f.post("accept", reviewer, { ...input, revision: curatorGrant.revision }));
  assert.deepEqual(f.proposal(), before);
  ok(await f.post("accept", reviewer, input));
  assert.equal(f.read().content, f.change.content);
  assert.equal(f.proposal().status, "accepted");
});

test("protected reviewer can reject a stored candidate", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const curatorGrant = f.assign("curator", "alpha", curator);
  f.operation("proposal-edit", { proposal: f.imported.id, generation: curatorGrant.generation,
    revision: curatorGrant.revision, changes: [f.change] }, identity("alpha", curator));
  const grant = f.assign("reviewer", "alpha", reviewer);
  const input = { proposal: f.imported.id, generation: grant.generation, revision: grant.revision, reason: "Needs revision" };
  const before = f.proposal();
  denied(await f.post("reject", reviewer, input, credential("beta")));
  assert.deepEqual(f.proposal(), before);
  ok(await f.post("reject", reviewer, input));
  assert.equal(f.proposal().status, "rejected");
  assert.deepEqual(f.read(), f.original);
});

test("heavy protected requests are bounded without blocking ordinary reads and release their slots", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const held = [];
  async function holdImport() {
    let serverSocket;
    const connected = new Promise((resolve) => f.server.once("connection", (socket) => {
      serverSocket = socket;
      resolve();
    }));
    const req = request({
      socketPath: f.socket, path: "/v1/knowledge/host/import", method: "POST",
      headers: { authorization: credential("alpha"), "content-type": "application/json",
        "content-length": String(1024 * 1024), expect: "100-continue" },
    });
    held.push(req);
    const continued = new Promise((resolve, reject) => {
      req.once("continue", resolve);
      req.once("response", (res) => reject(new Error(`held import rejected with ${res.statusCode}`)));
      req.once("error", reject);
    });
    req.flushHeaders();
    await Promise.all([connected, continued]);
    req.write('{"caller":');
    return serverSocket;
  }
  const files = () => readdirSync(join(f.store, "proposals")).sort();
  const originalFiles = files();
  try {
    const sockets = [await holdImport(), await holdImport()];
    const busy = await f.post("import", "ses_import_fixture", { project: "alpha", data: "Must not persist" });
    assert.equal(busy.status, 503, JSON.stringify(busy));
    assert.deepEqual(busy.body, { error: "service_busy" });
    assert.deepEqual(files(), originalFiles);
    const read = await new Promise((resolve, reject) => {
      const req = request({ socketPath: f.socket, path: "/v1/knowledge/get", method: "POST",
        headers: { "content-type": "application/json" } }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
          catch (error) { reject(error); }
        });
      });
      req.setTimeout(5000, () => req.destroy(new Error("ordinary read timed out")));
      req.on("error", reject);
      req.end(JSON.stringify({ scope: "alpha", path: "guide.md" }));
    });
    ok(read);
    assert.equal(read.body.content, f.original.content);
    const closed = sockets.map((socket) => new Promise((resolve) => socket.once("close", resolve)));
    for (const req of held) req.destroy();
    await Promise.all(closed);
    const recovered = await f.post("import", "ses_import_fixture", { project: "alpha", data: "After release" });
    ok(recovered);
    assert.equal(files().length, originalFiles.length + 1);
  } finally {
    for (const req of held) req.destroy();
  }
});
