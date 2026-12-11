import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startService } from "../src/service-socket.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const owner = "ses_fixture_runtime_owner";
const contender = "ses_fixture_runtime_contender";

async function fixture(t, applicationWrite = true) {
  const dir = mkdtempSync("/tmp/opencode/ws-issue-service-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") || ["WAYSTATION_URL", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS",
      "WAYSTATION_SELECTION", "WAYSTATION_TEST_PAUSE_AT"].includes(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(dir, "absent-gitconfig");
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
  function run(executable, args, input) {
    const result = spawnSync(executable, args, {
      cwd: dir, env, encoding: "utf8", timeout: 10000,
      input: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  const admin = (...args) => run(process.execPath, [join(root, "bin", "waystation.mjs"), ...args]);
  const issue = (operation, input) => JSON.parse(run(process.execPath,
    [join(root, "bin", "waystation-issue.mjs"), operation], input));
  admin("init");
  for (const project of ["alpha", "beta"]) {
    const repo = join(dir, project);
    mkdirSync(repo);
    run("git", ["init", "-q", repo]);
    run("git", ["-C", repo, "remote", "add", "origin", `https://github.com/acme/${project}.git`]);
    admin("register", project, repo);
  }
  const alpha = issue("create", { project: "alpha", type: "task", name: "Alpha fixture" });
  const beta = issue("create", { project: "beta", type: "task", name: "Beta private fixture" });
  server = await startService({ store, socket, ...(applicationWrite ? { applicationWrite: true } : {}) });
  const postRaw = (operation, body) => new Promise((done, fail) => {
    const req = request({ socketPath: socket, path: `/v1/issue/${operation}`, method: "POST",
      headers: { "content-type": "application/json" } }, (res) => {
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
    req.end(body);
  });
  const post = (operation, body) => postRaw(operation, JSON.stringify(body));
  return { store, alpha, beta, issue, post, postRaw };
}

function success(response) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

function denied(response) {
  assert.ok(response.status >= 400, `request unexpectedly succeeded: ${JSON.stringify(response.body)}`);
}

function rejected(response, status, error) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.deepEqual(response.body, { error });
}

test("issue operations reject IDs outside the selected project", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const record = join(f.store, "issues", `${f.beta.id}.md`);
  const before = readFileSync(record);
  for (const [operation, args] of [
    ["get", {}], ["claim", {}],
    ["patch", { revision: f.beta.revision, changes: { name: "wrong project" } }],
  ]) {
    const response = await f.post(operation, { project: "alpha", session: owner, id: f.beta.id, ...args });
    rejected(response, 404, "issue_unavailable");
    assert.doesNotMatch(JSON.stringify(response.body), /Beta private fixture/);
  }
  assert.deepEqual(readFileSync(record), before);
});

test("claim requires an associated registered project or repository", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const record = join(f.store, "issues", `${f.alpha.id}.md`);
  const before = readFileSync(record);
  for (const scope of [{}, { project: "unregistered" }, { repository: "github.com/acme/unregistered" }]) {
    denied(await f.post("claim", { ...scope, session: owner, id: f.alpha.id }));
  }
  assert.deepEqual(readFileSync(record), before);
});

test("a claim with valid scope requires a session assertion", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const record = join(f.store, "issues", `${f.alpha.id}.md`);
  const before = readFileSync(record);
  rejected(await f.post("claim", { project: "alpha", id: f.alpha.id }), 403, "session_unassociated");
  assert.deepEqual(readFileSync(record), before);
});

test("trusted callers compete for a claim and takeover invalidates old ownership tokens", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const id = f.alpha.id;
  const results = await Promise.all([owner, contender].map((session) =>
    f.post("claim", { project: "alpha", session, id })));
  assert.equal(results.filter(({ status }) => status === 200).length, 1, JSON.stringify(results));
  rejected(results.find(({ status }) => status !== 200), 409, "claim_conflict");
  const won = results.find(({ status }) => status === 200).body;
  const winner = won.claim.session;
  const loser = winner === owner ? contender : owner;
  assert.ok([owner, contender].includes(winner));
  assert.equal(f.issue("get", { id }).claim.session, winner);
  const old = { epoch: won.claim.epoch, generation: won.claim.generation };
  const record = join(f.store, "issues", `${id}.md`);
  const claimed = readFileSync(record);
  rejected(await f.post("release", { project: "alpha", session: loser, id, ...old }), 409, "claim_conflict");
  assert.deepEqual(readFileSync(record), claimed);
  const taken = success(await f.post("takeover", {
    project: "alpha", session: loser, id, previousSession: winner, ...old,
  }));
  assert.equal(taken.claim.session, loser);
  assert.equal(taken.claim.generation, old.generation + 1);
  const afterTakeover = readFileSync(record);
  rejected(await f.post("release", { project: "alpha", session: winner, id, ...old }), 409, "claim_conflict");
  rejected(await f.post("release", { project: "alpha", session: loser, id, ...old }), 409, "claim_conflict");
  rejected(await f.post("takeover", {
    project: "alpha", session: winner, id, previousSession: loser, ...old,
  }), 409, "claim_conflict");
  assert.deepEqual(readFileSync(record), afterTakeover);
  assert.deepEqual(f.issue("get", { id }).claim, taken.claim);
  const released = success(await f.post("release", {
    project: "alpha", session: loser, id, epoch: taken.claim.epoch, generation: taken.claim.generation,
  }));
  assert.equal(released.claim, null);
  assert.equal(released.status, "open");
  assert.equal(f.issue("get", { id }).claim, null);
});

test("a trusted caller can take over a claim with a legacy owner session", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const id = f.alpha.id;
  const legacy = f.issue("claim-if-ready", { id, session: "runner:123" });
  const taken = success(await f.post("takeover", {
    project: "alpha", session: contender, id, previousSession: "runner:123",
    epoch: legacy.claim.epoch, generation: legacy.claim.generation,
  }));
  assert.equal(taken.claim.session, contender);
  assert.equal(taken.claim.epoch, legacy.claim.epoch);
  assert.equal(taken.claim.generation, legacy.claim.generation + 1);
  assert.deepEqual(f.issue("get", { id }).claim, taken.claim);
});

test("create and patch use canonical authority and reject stale revisions", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const created = success(await f.post("create", {
    project: "alpha", session: owner, type: "task", name: "Created over service",
  }));
  assert.equal(created.project, "alpha");
  assert.equal(f.issue("get", { id: created.id }).name, created.name);
  const patched = success(await f.post("patch", {
    project: "alpha", session: owner, id: created.id, revision: created.revision, changes: { name: "Patched" },
  }));
  assert.equal(patched.name, "Patched");
  assert.notEqual(patched.revision, created.revision);
  const record = join(f.store, "issues", `${created.id}.md`);
  const beforeStale = readFileSync(record);
  rejected(await f.post("patch", {
    project: "alpha", session: contender, id: created.id, revision: created.revision, changes: { name: "Stale" },
  }), 409, "revision_conflict");
  assert.deepEqual(readFileSync(record), beforeStale);
  assert.equal(f.issue("get", { id: created.id }).name, "Patched");
  const read = success(await f.post("get", { repository: "github.com/acme/alpha",
    expectedProject: "alpha", session: owner, id: created.id }));
  assert.equal(read.revision, patched.revision);
});

test("non-finite numeric patch values are rejected before worker serialization", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const issue = f.issue("create", { project: "alpha", type: "task", name: "Priority fixture", priority: "P1" });
  const record = join(f.store, "issues", `${issue.id}.md`);
  const before = readFileSync(record);
  const body = `{"project":"alpha","session":${JSON.stringify(owner)},"id":${JSON.stringify(issue.id)},` +
    `"revision":${JSON.stringify(issue.revision)},"changes":{"priority":1e400}}`;
  rejected(await f.postRaw("patch", body), 400, "invalid_request");
  assert.deepEqual(readFileSync(record), before);
  assert.equal(f.issue("get", { id: issue.id }).priority, "P1");
});

test("create rejects a non-string parent before canonical allocation", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const issues = join(f.store, "issues");
  const snapshot = () => ({
    ledger: readFileSync(join(f.store, "issued-ids.md")),
    issues: readdirSync(issues).sort().map((name) => [name, readFileSync(join(issues, name))]),
  });
  const before = snapshot();
  rejected(await f.post("create", {
    project: "alpha", session: owner, type: "task", name: "Invalid parent", parent: { toString: null },
  }), 400, "invalid_request");
  assert.deepEqual(snapshot(), before);
});

test("without application write opt-in the service cannot change issues", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, false);
  const record = join(f.store, "issues", `${f.alpha.id}.md`);
  const before = readFileSync(record);
  for (const [operation, args] of [
    ["claim", { id: f.alpha.id }],
    ["patch", { id: f.alpha.id, revision: f.alpha.revision, changes: { name: "not allowed" } }],
    ["create", { type: "task", name: "not allowed" }],
  ]) rejected(await f.post(operation, { project: "alpha", session: owner, ...args }), 403,
    operation === "claim" ? "session_unassociated" : "write_disabled");
  assert.deepEqual(readFileSync(record), before);
});
