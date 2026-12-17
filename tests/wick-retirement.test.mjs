import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runIssueOperationLocked } from "../src/issue-store.mjs";
import { magazineEvidenceAuthority, registerMagazineInvestigation } from "../src/magazine-investigation.mjs";
import { openMagazineStore } from "../src/magazine-store.mjs";
import { startService } from "../src/service-socket.mjs";
import { readStoreEpoch, withStoreLock } from "../src/store-init.mjs";
import { writeWickStateFileLocked } from "../src/wick-state-files.mjs";
import { magazineAddress, magazineBundle, sha256 } from "./herdr-wick-magazine-fixtures.mjs";
import { editionId } from "./herdr-wick-publication-fixtures.mjs";

const admin = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
const project = "alpha";
const pinned = { project };
const runId = "11111111-1111-4111-8111-111111111111";
const retired = { status: 404, body: { error: "not_found" } };
const digest = (value) => sha256(JSON.stringify(value));

function post(socketPath, path, body) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path, method: "POST", headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(5_000),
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

function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-wick-retirement-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  const localArchive = join(dir, ".store.dashboard");
  const trackedArchive = join(store, "dashboard");
  let server;
  t.after(async () => {
    try {
      if (server) {
        server.stopWorkers();
        await new Promise((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      assert.equal(existsSync(dir), false, "retirement fixture removed");
    }
  });
  const env = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: dir,
    XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    WAYSTATION_MODE: "local", WAYSTATION_STORE: store,
  };
  const run = (program, ...args) => execFileSync(program, args, { cwd: dir, env, timeout: 10_000 });
  const checkout = join(dir, project);
  run(process.execPath, admin, "init");
  run("git", "init", "-q", checkout);
  run("git", "-C", checkout, "remote", "add", "origin", `https://github.com/fixture/${project}.git`);
  run(process.execPath, admin, "register", project, checkout);
  return {
    store, localArchive, trackedArchive, epoch: readStoreEpoch(store),
    async start() { server = await startService({ store, socket }); },
    post: (path, body) => post(socket, path, body),
  };
}

test("public Dashboard operations are unregistered and leave a fresh store without an archive",
  { timeout: 20_000 }, async (t) => {
    const f = fixture(t);
    await f.start();
    const calls = {
      latest: pinned,
      refresh: { ...pinned, requestId: "retired", trigger: "manual" },
      wait: { ...pinned, runId },
      history: pinned,
      edition: { ...pinned, editionId },
      investigate: { runId, evidenceToken: "x".repeat(43), tool: "wick_dashboard_tree", input: pinned },
    };
    const replies = await Promise.all(Object.entries(calls).map(async ([operation, input]) => (
      [operation, await f.post(`/v1/wick/dashboard/${operation}`, input)]
    )));
    assert.deepEqual(Object.fromEntries(replies), Object.fromEntries(Object.keys(calls).map((op) => [op, retired])));
    for (const path of [f.localArchive, f.trackedArchive, `${f.localArchive}.lock`]) {
      assert.equal(existsSync(path), false, `Dashboard created ${path}`);
    }
  });

test("Magazine investigation dispatches only to the active run with its capability", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.start();
  const route = "/v1/wick/magazine/investigate";
  const evidenceToken = "x".repeat(43);
  const tool = "wick_dashboard_read";
  const input = { ...pinned, path: "README.md", startLine: 1 };
  const evidence = { ref: "source-fixture", tool, project, path: input.path, excerpt: "Fixture evidence." };
  const calls = [];
  const unregister = registerMagazineInvestigation(f.store, runId, evidenceToken, (...args) => {
    calls.push(args);
    return evidence;
  });
  const body = { runId, evidenceToken, tool, input };
  const denied = { status: 403, body: { error: "investigation_unavailable" } };
  try {
    assert.deepEqual(await f.post(route, body), { status: 200, body: evidence });
    assert.deepEqual(await f.post(route, { ...body, evidenceToken: "y".repeat(43) }), denied, "wrong token");
    assert.deepEqual(await f.post(route, { evidenceToken, tool, input }), denied, "missing run ID");
    assert.deepEqual(await f.post(route, { ...body, project }), denied, "extra top-level project selector");
  } finally {
    unregister();
  }
  assert.deepEqual(await f.post(route, body), denied, "run is no longer active");
  assert.deepEqual(calls, [[tool, input]], "only the authorized request reached the investigation");
});

function seedDashboardArchive(f, dir) {
  const scope = { ...pinned, projects: [project] };
  const lineage = digest([f.epoch, project]);
  const document = { version: 1, brief: { text: "Saved briefing.", refs: [project] }, blocks: [] };
  const evidence = { projects: [{ project }], issues: [], series: [] };
  mkdirSync(dir, { mode: 0o700 });
  const save = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data), { mode: 0o600 });
  if (dir === f.trackedArchive) save("tracking.json", { version: 1, epoch: f.epoch, trackEvidence: true });
  const publishedAt = Date.parse("2020-01-02T00:00:00Z");
  const earlierId = "44444444-4444-4444-8444-444444444444";
  for (const [id, previousEditionId, time] of [[earlierId, null, publishedAt - 60_000], [editionId, earlierId, publishedAt]]) {
    save(`edition-${id}.json`, { lineage, edition: {
      id, runId, previousEditionId, scope, document, evidence, capturedAt: time, publishedAt: time,
      schemaVersion: 1, rendererVersion: 1, promptVersion: 2,
    } });
  }
  save(`head-${lineage}.json`, { id: editionId, runId, publishedAt, key: digest([lineage, [[project, project]]]) });
}

const snapshot = (dir) => existsSync(dir)
  ? Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]))
  : null;

for (const [kind, archive] of [["local", "localArchive"], ["tracked", "trackedArchive"]]) {
  test(`Dashboard-disabled service leaves the saved ${kind} archive unchanged`, { timeout: 20_000 }, async (t) => {
    const f = fixture(t);
    seedDashboardArchive(f, f[archive]);
    const before = [snapshot(f.localArchive), snapshot(f.trackedArchive)];
    await f.start();
    // Leave the service idle long enough for the old startup sweep to see the
    // expired non-head edition. No Dashboard read should be needed to expose pruning.
    await delay(1_000);
    assert.deepEqual([snapshot(f.localArchive), snapshot(f.trackedArchive)], before);
  });
}

test("What's Next and Magazine replay saved content without Dashboard", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  const issue = withStoreLock(f.store, () => {
    const item = runIssueOperationLocked(f.store, "create", { project, type: "task", name: "Fixture work" });
    writeWickStateFileLocked(f.store, `${project}.json`, {
      version: 1, epoch: f.epoch, attempt: null,
      answer: { text: `Review ${item.id}.`, fingerprint: digest(item.id) },
    });
    return item;
  });
  const bundle = magazineBundle({ standalone: true });
  bundle.manifest.scope = { project: null, projects: [project] };
  for (const page of bundle.pages) page.scope = bundle.manifest.scope;
  const scope = bundle.manifest.scope;
  const authority = magazineEvidenceAuthority(f.store, scope, [], undefined, { exactScope: true });
  const files = openMagazineStore(f.store);
  try {
    const { binding, prior } = files.prepare(scope);
    const job = { id: randomUUID(), authorization: { scope }, binding, prior };
    const receipt = { version: 1, binding, dependencies: [] };
    const record = files.stage(job, { bundle, receipt, status: "published" });
    await files.commit(job, record, receipt, authority, () => bundle.manifest.publishedAt, () => {});
  } finally { files.close(); }
  await f.start();
  const latest = await f.post("/v1/wick/latest", pinned);
  assert.equal(latest.status, 200);
  assert.deepEqual(latest.body.answer, { text: `Review ${issue.id}.`, issueIds: [issue.id] });
  const detail = await f.post("/v1/wick/issue", { ...pinned, id: issue.id });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.name, issue.name);
  assert.deepEqual(await f.post("/v1/wick/magazine/manifest", {}), {
    status: 200, body: { scope, manifest: bundle.manifest },
  });
  const cover = bundle.pages[0];
  assert.deepEqual(await f.post("/v1/wick/magazine/page", magazineAddress(cover)), { status: 200, body: cover });
});
