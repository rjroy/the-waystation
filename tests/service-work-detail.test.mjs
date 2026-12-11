import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startService } from "../src/service-socket.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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

async function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-detail-");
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
  for (const key of ["WAYSTATION_URL", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS", "WAYSTATION_SELECTION",
    "GIT_DIR", "GIT_WORK_TREE", "WAYSTATION_TEST_PAUSE_AT"]) delete env[key];
  const run = (executable, args, input) => {
    const result = spawnSync(executable, args, {
      cwd: dir, env, encoding: "utf8", timeout: 10000,
      input: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  };
  for (const project of ["alpha", "beta"]) {
    const repo = join(dir, project);
    mkdirSync(repo);
    run("git", ["init", "-q", repo]);
  }
  run(process.execPath, [join(root, "bin", "waystation.mjs"), "init"]);
  for (const project of ["alpha", "beta"]) {
    run(process.execPath, [join(root, "bin", "waystation.mjs"), "register", project, join(dir, project)]);
  }
  const issue = (operation, input) => JSON.parse(run(process.execPath, [join(root, "bin", "waystation-issue.mjs"), operation], input));
  const create = (fields) => issue("create", { project: "alpha", type: "task", ...fields });
  const description = "# Framed description\n\nUnicode: café.\n<!-- waystation:notes -->\n";
  const notes = "## Notes\n\nA separate note.\n";
  const ready = create({ name: "Ready detail", priority: "P1", description, notes });
  const current = create({ name: "Current detail", description: "In progress.\n", notes: "Current notes.\n" });
  issue("claim-if-ready", { id: current.id, session: "fixture-owner" });
  const closed = create({ name: "Closed secret", description: "Closed detail must stay unavailable." });
  issue("patch", { id: closed.id, revision: closed.revision, changes: { status: "closed" } });
  const blocked = create({ name: "Blocked secret", blocked_by: [current.id], description: "Blocked detail must stay unavailable." });
  const other = issue("create", { project: "beta", type: "task", name: "Other project secret", description: "Beta-only detail." });
  const plainId = "alpha-plain";
  const plainDescription = "# Plain Markdown\n\nText without framing.";
  writeFileSync(join(store, "issues", `${plainId}.md`),
    `---\nid: ${plainId}\nproject: alpha\nstatus: open\nname: Plain detail\n---\n\n${plainDescription}\n`);
  const issuesDir = join(store, "issues");
  const snapshot = () => Object.fromEntries(readdirSync(issuesDir).sort().map((name) => [name, readFileSync(join(issuesDir, name))]));
  const before = snapshot();
  server = await startService({ store, socket });
  return { socket, ready, current, closed, blocked, other, plainId, description, notes, plainDescription, before, snapshot };
}

test("work issue detail exposes only current project work without mutation", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const work = await post(f.socket, "/v1/work", { project: "alpha" });
  assert.equal(work.status, 200);
  assert.ok(work.body.ready.some(({ id }) => id === f.ready.id));
  assert.ok(work.body.inProgress.some(({ id }) => id === f.current.id));
  assert.ok(!work.body.ready.some(({ id }) => id === f.blocked.id));
  const detail = (body) => post(f.socket, "/v1/work/issue", body);
  for (const body of [
    { project: "alpha", id: f.other.id },
    { project: "beta", id: f.ready.id },
    { project: "alpha", id: f.closed.id },
    { project: "alpha", id: f.blocked.id },
    { project: "alpha", id: "alpha-unknown" },
    { project: "unknown", id: f.ready.id },
    { project: "alpha", id: "../projects/alpha" },
    { project: "../alpha", id: f.ready.id },
    { project: "alpha", id: f.ready.id, session: "fixture-owner" },
    { project: "alpha", id: f.ready.id, path: f.ready.id },
  ]) {
    const response = await detail(body);
    assert.ok(response.status >= 400, `unexpected detail for ${JSON.stringify(body)}`);
    assert.doesNotMatch(JSON.stringify(response.body), /Closed detail|Blocked detail|Beta-only detail|Framed description/);
  }
  const claim = await post(f.socket, "/v1/issue/claim", { project: "alpha", id: f.ready.id, session: "fixture-owner" });
  assert.equal(claim.status, 403);
  for (const [id, expected] of [
    [f.ready.id, { id: f.ready.id, name: "Ready detail", priority: "P1", blocked: false, status: "open", description: f.description, notes: f.notes }],
    [f.current.id, { id: f.current.id, name: "Current detail", priority: null, blocked: false, status: "in-progress", description: "In progress.\n", notes: "Current notes.\n" }],
    [f.plainId, { id: f.plainId, name: "Plain detail", priority: null, blocked: false, status: "open", description: f.plainDescription, notes: "" }],
  ]) {
    const response = await detail({ project: "alpha", id });
    assert.equal(response.status, 200, `detail for ${id}: ${JSON.stringify(response.body)}`);
    assert.deepEqual(response.body, expected);
  }
  assert.deepEqual(f.snapshot(), f.before, "read and denied claim must not alter issue records");
});
