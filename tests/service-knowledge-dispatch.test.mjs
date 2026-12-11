import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertOrdinaryWriter, assertReviewWorker } from "../src/knowledge-authority.mjs";
import { assignKnowledgeWorkerLocked, runKnowledgeOperationLocked } from "../src/knowledge-store.mjs";
import { startService } from "../src/service-socket.mjs";
import { withStoreLock } from "../src/store-init.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tokens = { alpha: "synthetic-alpha-token", beta: "synthetic-beta-token" };
const hosts = Object.fromEntries(Object.entries(tokens).map(([id, token]) =>
  [id, createHash("sha256").update(token).digest("hex")]));
const credential = (host) => `Waystation-Host ${host}.${tokens[host]}`;
const identity = (host, session) => `host:${host}:${session}`;
const caller = "ses_dispatch_caller";
const worker = "ses_dispatch_worker";

async function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-dispatch-");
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
  const repo = join(dir, "alpha");
  mkdirSync(repo);
  run("git", ["init", "-q", repo]);
  admin("register", "alpha", repo);
  const locked = (fn) => withStoreLock(store, fn);
  const operation = (name, input) =>
    locked(() => runKnowledgeOperationLocked(store, name, input, { sessionID: "fixture" }));
  const imported = operation("import", { project: "alpha", data: "Source material" });
  const proposal = () => operation("proposal-get", { proposal: imported.id });
  const assign = (session) => locked(() =>
    assignKnowledgeWorkerLocked(store, { proposal: imported.id, role: "curator" }, identity("alpha", session)));
  const fenced = (session) => locked(() => {
    assertReviewWorker(store, session);
    assert.throws(() => assertOrdinaryWriter(store, session), /denied ordinary write authority/);
  });
  server = await startService({ store, socket, applicationWrite: true, knowledgeHosts: hosts });
  const post = (route, input, host = "alpha", session = caller, project = "alpha") => new Promise((done, fail) => {
    const req = request({ socketPath: socket, path: `/v1/knowledge/host/${route}`, method: "POST",
      headers: { "content-type": "application/json", authorization: credential(host) } }, (res) => {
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
  return { imported, proposal, assign, fenced, post };
}

function ok(response) {
  assert.equal(response.status, 200, JSON.stringify(response));
  return response.body;
}

function denied(response) {
  assert.ok(response.status >= 400 && response.body.error !== "not_found", JSON.stringify(response));
}

test("prepare fences both identities without assignment; bind is host-bound and cannot be replayed", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const before = f.proposal();
  const input = { proposal: f.imported.id, role: "curator", workerSession: worker };
  const { reservation } = ok(await f.post("dispatch-prepare", input));
  assert.ok(reservation);
  f.fenced(worker);
  f.fenced(identity("alpha", worker));
  assert.deepEqual(f.proposal(), before);
  denied(await f.post("dispatch-bind", { reservation }, "beta"));
  assert.deepEqual(f.proposal(), before);
  const grant = ok(await f.post("dispatch-bind", { reservation }));
  assert.equal(grant.proposal, input.proposal);
  assert.equal(grant.role, "curator");
  assert.equal(grant.session, identity("alpha", worker));
  assert.equal(f.proposal().assignments.curator.session, grant.session);
  assert.equal(f.proposal().assignments.reviewer, null);
  const bound = f.proposal();
  denied(await f.post("dispatch-bind", { reservation }));
  assert.deepEqual(f.proposal(), bound);
});

test("competing reservations fence both workers, but only the first bind wins", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const other = "ses_dispatch_other";
  const input = { proposal: f.imported.id, role: "curator", workerSession: worker };
  const first = ok(await f.post("dispatch-prepare", input)).reservation;
  const second = ok(await f.post("dispatch-prepare", { ...input, workerSession: other })).reservation;
  assert.ok(first);
  assert.ok(second);
  ok(await f.post("dispatch-bind", { reservation: first }));
  const bound = f.proposal();
  denied(await f.post("dispatch-bind", { reservation: second }));
  assert.deepEqual(f.proposal(), bound);
  f.fenced(other);
  f.fenced(identity("alpha", other));
});

test("dispatch-check authorizes only the current host-qualified grant", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const input = { proposal: f.imported.id, role: "curator", workerSession: worker };
  const { reservation } = ok(await f.post("dispatch-prepare", input));
  const grant = ok(await f.post("dispatch-bind", { reservation }));
  const check = { ...input, generation: grant.generation, revision: grant.revision };
  assert.deepEqual(ok(await f.post("dispatch-check", check)), { current: true });
  denied(await f.post("dispatch-check", check, "beta"));
  denied(await f.post("dispatch-check", { ...check, workerSession: "ses_wrong" }));
  denied(await f.post("dispatch-check", { ...check, generation: grant.generation + 1 }));
  denied(await f.post("dispatch-check", { ...check, revision: "stale" }));
  f.assign("ses_replacement");
  denied(await f.post("dispatch-check", check));
});
