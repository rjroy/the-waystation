import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { runIssueOperationLocked } from "../src/issue-store.mjs";
import { startService } from "../src/service-socket.mjs";
import { withStoreLock } from "../src/store-init.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "waystation.mjs");
const exec = promisify(execFile);

function stdout(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function fixture(t) {
  const directory = mkdtempSync("/tmp/opencode/ws-issue-cli-");
  let daemon;
  let closeHttps;
  t.after(async () => {
    try {
      try {
        await closeHttps?.();
      } finally {
        if (daemon?.listening) {
          daemon.stopWorkers();
          await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const store = join(directory, "store");
  const env = {
    PATH: process.env.PATH, HOME: directory, WAYSTATION_MODE: "local", WAYSTATION_STORE: store,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  function run(executable, args, cwd = directory) {
    const result = spawnSync(executable, args, { cwd, env, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }

  const admin = (args, cwd) => run(process.execPath, [cli, ...args], cwd);
  stdout(admin(["init"]));
  for (const project of ["alpha", "beta"]) {
    const repo = join(directory, project);
    stdout(run("git", ["init", "-q", repo]));
    stdout(run("git", ["-C", repo, "remote", "add", "origin", `git@github.com:fixture/${project}.git`]));
    stdout(admin(["register", project, repo]));
  }
  const alpha = join(directory, "alpha", "src", "nested");
  mkdirSync(alpha, { recursive: true });
  const issue = (operation, request) => withStoreLock(store, () => runIssueOperationLocked(store, operation, request));
  const create = (name, fields) => issue("create", { project: "alpha", type: "task", name, ...fields });
  async function serve() {
    const socket = join(directory, "service.sock");
    daemon = await startService({ store, socket });
    const https = await startHttpsFixture(t, directory, { socket });
    closeHttps = https.close;
    return https;
  }
  return { directory, store, env, alpha, issue, create, serve };
}

async function endpoint(authority, client) {
  const { url, caFile, close } = await authority.serve();
  const { WAYSTATION_MODE: _local, ...env } = client.env;
  const list = (flags, cwd = client.alpha) => exec(process.execPath, [cli, "issue", "list", ...flags], {
    cwd, env: { ...env, WAYSTATION_URL: url, NODE_EXTRA_CA_CERTS: caFile }, timeout: 10000,
  });
  return { list, close };
}

function fields({ id, priority, status, name }) {
  return { id, priority, status, name };
}

function byId(a, b) {
  return a.id.localeCompare(b.id);
}

test("HTTPS issue list resolves checkout origin and applies the same filters in text and JSON", { timeout: 60000 }, async (t) => {
  const f = fixture(t);
  const client = fixture(t);
  const decoy = client.create("Local decoy that must never be returned", { priority: "P2" });
  const open = Array.from({ length: 21 }, (_, index) => f.create(`Ready to review ${index + 1}`, { priority: "P1" }));
  const blocked = f.create("Waiting on review", { priority: "P2", blocked_by: [open[0].id] });
  const claimed = f.create("Currently reviewing", { priority: "P2" });
  const inProgress = f.issue("claim-if-ready", { id: claimed.id, session: "reviewer" });
  const done = f.create("Review completed", { priority: "P2" });
  const closed = f.issue("patch", { id: done.id, revision: done.revision, changes: { status: "closed" } });
  const candidate = f.create("Moved to another project", { priority: "P2" });
  const { token } = f.issue("transfer-preview", { id: candidate.id, destination: "beta" });
  f.issue("transfer-confirm", { id: candidate.id, destination: "beta", token });
  const moved = f.issue("get", { id: candidate.id });
  const observation = f.create("Untriaged review idea", { status: "observation" });
  const { list, close } = await endpoint(f, client);

  const allRows = [...open, blocked, inProgress, closed, moved, observation];
  for (const [flags, expected] of [
    [[], [...open, blocked, inProgress]],
    [["--status", "in-progress"], [inProgress]],
    [["--status", "closed"], [closed]],
    [["--priority", "P2"], [blocked, inProgress]],
    [["--status", "open", "--priority", "P2"], [blocked]],
    [["--all"], [...open, blocked, inProgress, closed]],
    [["--all", "--status", "closed", "--priority", "P2"], [closed]],
    [["--project", "beta", "--priority", "P2"], [moved]],
  ]) {
    const text = (await list(flags)).stdout;
    assert.ok(!text.includes(decoy.name));
    const lines = text.split("\n");
    for (const row of expected) {
      assert.ok(lines.includes(`${row.id}\t${row.priority}\t${row.status}\t${row.name}`),
        `missing ${row.id} and its columns in ${text}`);
    }
    for (const row of allRows.filter((row) => !expected.includes(row))) {
      assert.ok(!lines.some((line) => line.startsWith(`${row.id}\t`)), `unexpected ${row.id} in ${text}`);
    }

    const json = JSON.parse((await list([...flags, "--json"])).stdout);
    assert.equal(json.project, flags.includes("beta") ? "beta" : "alpha");
    assert.deepEqual(json.issues.map(fields).sort(byId), expected.map(fields).sort(byId), flags.join(" "));
  }

  await close();
  await assert.rejects(list([]), (error) => error.code === 1 && error.stdout === "");
});

test("HTTPS issue list requires explicit project selection when origin detection fails or is ambiguous", async (t) => {
  const f = fixture(t);
  const row = f.create("Only list after explicit selection", { priority: "P2" });
  const { list } = await endpoint(f, f);
  const refusesDiscovery = (diagnostic) => (error) => {
    assert.equal(error.code, 1, error.stderr);
    assert.equal(error.stdout, "");
    assert.match(error.stderr, diagnostic);
    assert.match(error.stderr, /--project\b/);
    return true;
  };
  await assert.rejects(list(["--json"], f.directory), refusesDiscovery(/cannot detect/i));
  // Registration prevents duplicate origins. Simulate authority records with distinct checkouts but the same origin.
  const beta = join(f.store, "projects", "beta.md");
  writeFileSync(beta, readFileSync(beta, "utf8").replace(/^github_repo: .*$/m,
    readFileSync(join(f.store, "projects", "alpha.md"), "utf8").match(/^github_repo: .*$/m)[0]));
  await assert.rejects(list(["--json"]), refusesDiscovery(/ambiguous/i));
  const explicit = JSON.parse((await list(["--project", "alpha", "--json"])).stdout);
  assert.deepEqual(explicit.issues.map(fields), [fields(row)]);
});
