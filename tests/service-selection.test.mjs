import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startService } from "../src/service-socket.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scope = { project: "alpha", coreId: "core_01J9AK2M7V3N6P8Q4R5S1T0WXY", terminalId: "terminal_01J9AK2M7V3N6P8Q4R5S1T0WXZ" };
const publisherId = "publisher_01J9AK2M7V3N6P8Q4R5S1T0WXA";
const session1 = "ses_01J9AK2M7V3N6P8Q4R5S1T0WXB";
const session2 = "ses_01J9AK2M7V3N6P8Q4R5S1T0WXC";
const longProject = "a".repeat(130);

function post(socketPath, path, body) {
  return new Promise((resolvePromise, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try { resolvePromise({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (error) { reject(error); }
      });
    });
    req.setTimeout(3000, () => req.destroy(new Error("service request timed out")));
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function fixture(t, selection) {
  const dir = mkdtempSync("/tmp/opencode/ws-selection-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  const repo = join(dir, "repo");
  const otherRepo = join(dir, "other-repo");
  const longRepo = join(dir, "long-repo");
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
  for (const key of ["WAYSTATION_URL", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS", "WAYSTATION_SELECTION",
    "GIT_DIR", "GIT_WORK_TREE", "WAYSTATION_TEST_PAUSE_AT"]) delete env[key];
  const run = (executable, args, input) => {
    const result = spawnSync(executable, args, {
      cwd: dir, env, encoding: "utf8", timeout: 10000,
      input: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  mkdirSync(repo);
  mkdirSync(otherRepo);
  mkdirSync(longRepo);
  run("git", ["init", "-q", repo]);
  run("git", ["init", "-q", otherRepo]);
  run("git", ["init", "-q", longRepo]);
  run(process.execPath, [join(root, "bin", "waystation.mjs"), "init"]);
  for (const [project, projectRepo] of [["alpha", repo], ["beta", otherRepo], [longProject, longRepo]]) {
    run(process.execPath, [join(root, "bin", "waystation.mjs"), "register", project, projectRepo]);
  }
  const issue = JSON.parse(run(process.execPath, [join(root, "bin", "waystation-issue.mjs"), "create"], {
    project: "alpha", type: "task", name: "Selection fixture",
  }));
  const record = join(store, "issues", `${issue.id}.md`);
  const before = readFileSync(record);
  server = await startService({ store, socket, ...(selection === undefined ? {} : { selection }) });
  return { socket, issue, record, before };
}

test("selection is opt-in and disabled routes return 404", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  assert.equal((await post(f.socket, "/v1/selection/report", { ...scope, publisherId, sequence: 1, sessionId: session1 })).status, 404);
  assert.equal((await post(f.socket, "/v1/selection/lookup", scope)).status, 404);
  assert.deepEqual(readFileSync(f.record), f.before);
});

test("selection is scoped, ordered, ephemeral, and does not grant claim authority", { timeout: 30000 }, async (t) => {
  let now = 10000;
  const f = await fixture(t, { now: () => now, ttlMs: 1000, maxEntries: 10 });
  const report = (body) => post(f.socket, "/v1/selection/report", body);
  const lookup = (body) => post(f.socket, "/v1/selection/lookup", body);
  const expectSelection = async (key, selection) => {
    const response = await lookup(key);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body, { selection });
  };
  const event = (sequence, sessionId, key = scope) => ({ ...key, publisherId, sequence, sessionId });

  const longScope = {
    ...scope, project: longProject, terminalId: "terminal_01J9AK2M7V3N6P8Q4R5S1T0WXG",
  };
  assert.equal((await report(event(1, session1, longScope))).status, 200);
  await expectSelection(longScope, { ...longScope, sessionId: session1 });
  await expectSelection(scope, null);
  const unknown = await report(event(999, session1, { ...scope, project: "unknown" }));
  assert.ok(unknown.status >= 400, "unregistered project must not be accepted");
  await expectSelection(scope, null);
  assert.equal((await report(event(1, session1))).status, 200);
  await expectSelection(scope, { ...scope, sessionId: session1 });
  await expectSelection({ ...scope, project: "beta" }, null);
  await expectSelection({ ...scope, coreId: "core_01J9AK2M7V3N6P8Q4R5S1T0WXD" }, null);
  await expectSelection({ ...scope, terminalId: "terminal_01J9AK2M7V3N6P8Q4R5S1T0WXE" }, null);

  assert.equal((await report(event(2, session2))).status, 200);
  assert.equal((await report(event(1, session1))).status, 409);
  await expectSelection(scope, { ...scope, sessionId: session2 });
  assert.equal((await report(event(3, null))).status, 200);
  assert.equal((await report(event(2, session2))).status, 409);
  await expectSelection(scope, null);
  assert.equal((await report(event(4, session1))).status, 200);
  const claim = await post(f.socket, "/v1/issue/claim", {
    project: "alpha", id: f.issue.id, session: session1,
  });
  assert.ok(claim.status >= 400, "selection must not authorize claims");
  const betaScope = { ...scope, project: "beta" };
  assert.equal((await report({
    ...betaScope, publisherId: "publisher_01J9AK2M7V3N6P8Q4R5S1T0WXF", sequence: 1, sessionId: session2,
  })).status, 200);
  await expectSelection(scope, null);
  await expectSelection(betaScope, { ...betaScope, sessionId: session2 });
  now += 1001;
  await expectSelection(scope, null);
  await expectSelection(betaScope, null);
  assert.deepEqual(readFileSync(f.record), f.before, "selection and denied claim must not alter canonical authority");
});
