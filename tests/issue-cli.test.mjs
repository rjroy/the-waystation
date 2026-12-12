import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { startService } from "../src/service-socket.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "waystation.mjs");
const issueCli = join(root, "bin", "waystation-issue.mjs");
const exec = promisify(execFile);

function stdout(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function fixture(t, { githubOrigins = false } = {}) {
  const directory = mkdtempSync("/tmp/opencode/ws-issue-cli-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const env = {
    ...process.env, WAYSTATION_MODE: "local", WAYSTATION_STORE: store,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  for (const key of ["WAYSTATION_SOCKET", "WAYSTATION_URL", "WAYSTATION_PROJECT", "WAYSTATION_TEST_PAUSE_AT",
    "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"]) delete env[key];

  function run(executable, args, { cwd = directory, input } = {}) {
    const result = spawnSync(executable, args, { cwd, env, input, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }

  const admin = (args, cwd) => run(process.execPath, [cli, ...args], { cwd });
  stdout(admin(["init"]));
  for (const project of ["alpha", "beta"]) {
    const repo = join(directory, project);
    stdout(run("git", ["init", "-q", repo]));
    if (githubOrigins) stdout(run("git", ["-C", repo, "remote", "add", "origin", `git@github.com:fixture/${project}.git`]));
    stdout(admin(["register", project, repo]));
  }
  const alpha = join(directory, "alpha", "src", "nested");
  mkdirSync(alpha, { recursive: true });
  const issue = (operation, request) => JSON.parse(stdout(run(process.execPath, [issueCli, operation],
    { input: JSON.stringify(request) })));
  const list = (args = [], cwd = alpha) => admin(["issue", "list", ...args], cwd);
  const create = (name, fields) => issue("create", { project: "alpha", type: "task", name, ...fields });
  return { directory, store, env, alpha, admin, list, issue, create };
}

function fields({ id, priority, status, name }) {
  return { id, priority, status, name };
}

function byId(a, b) {
  return a.id.localeCompare(b.id);
}

test("issue list discovers the project from a subdirectory and applies the same filters in text and JSON", (t) => {
  const f = fixture(t);
  const open = f.create("Ready to review", { priority: "P1" });
  const blocked = f.create("Waiting on review", { priority: "P2", blocked_by: [open.id] });
  const claimed = f.create("Currently reviewing", { priority: "P2" });
  const inProgress = f.issue("claim-if-ready", { id: claimed.id, session: "reviewer" });
  const done = f.create("Review completed", { priority: "P2" });
  const closed = f.issue("patch", { id: done.id, revision: done.revision, changes: { status: "closed" } });
  const candidate = f.create("Moved to another project", { priority: "P2" });
  const { token } = f.issue("transfer-preview", { id: candidate.id, destination: "beta" });
  f.issue("transfer-confirm", { id: candidate.id, destination: "beta", token });
  const moved = f.issue("get", { id: candidate.id });
  const observation = JSON.parse(stdout(f.admin(["observation", "create", "--project", "alpha",
    "--text", "Untriaged review idea"])));

  const allRows = [open, blocked, inProgress, closed, moved, observation];
  for (const [flags, expected] of [
    [[], [open, blocked, inProgress]],
    [["--status", "in-progress"], [inProgress]],
    [["--status", "closed"], [closed]],
    [["--priority", "P2"], [blocked, inProgress]],
    [["--all"], [open, blocked, inProgress, closed]],
    [["--all", "--status", "closed", "--priority", "P2"], [closed]],
    [["--project", "beta", "--priority", "P2"], [moved]],
  ]) {
    const text = stdout(f.list(flags));
    const lines = text.split("\n");
    for (const row of expected) {
      const line = lines.find((entry) => entry.includes(row.id) && entry.includes(row.name));
      assert.ok(line, `missing ${row.id} and its title in ${text}`);
      assert.ok(line.includes(row.priority), `missing ${row.priority} in ${line}`);
      assert.ok(line.includes(row.status), `missing ${row.status} in ${line}`);
    }
    for (const row of allRows.filter((row) => !expected.includes(row))) {
      assert.ok(!text.includes(row.id) && !text.includes(row.name), `unexpected ${row.id} in ${text}`);
    }

    const json = JSON.parse(stdout(f.list([...flags, "--json"])));
    assert.deepEqual(json.issues.map(fields).sort(byId), expected.map(fields).sort(byId), flags.join(" "));
  }

  const json = JSON.parse(stdout(f.admin(["observation", "list", "--project", "alpha"])));
  assert.deepEqual(json.observations.map(({ id }) => id), [observation.id]);
});

test("issue list requires explicit project selection when directory detection fails or is ambiguous", (t) => {
  const f = fixture(t);
  const row = f.create("Only list after explicit selection", { priority: "P2" });
  const unregistered = f.list(["--json"], f.directory);
  assert.notEqual(unregistered.status, 0, unregistered.stdout);
  assert.equal(unregistered.stdout, "");
  assert.match(unregistered.stderr, /--project\b/);
  const explicit = JSON.parse(stdout(f.list(["--project", "alpha", "--json"], f.directory)));
  assert.deepEqual(explicit.issues.map(fields), [fields(row)]);

  // Registration rejects duplicate checkouts; simulate conflicting records in the isolated store.
  const projects = join(f.store, "projects");
  const record = readFileSync(join(projects, "alpha.md"), "utf8");
  writeFileSync(join(projects, "alias.md"), record.replace('slug: "alpha"', 'slug: "alias"'));
  const ambiguous = f.list(["--json"]);
  assert.notEqual(ambiguous.status, 0, ambiguous.stdout);
  assert.equal(ambiguous.stdout, "");
  assert.match(ambiguous.stderr, /ambiguous|multiple|conflict/i);
  assert.match(ambiguous.stderr, /--project\b/);
});

test("service issue list resolves checkout origin and lists the authority's full filtered project", { timeout: 60000 }, async (t) => {
  const authority = fixture(t, { githubOrigins: true });
  const local = fixture(t, { githubOrigins: true });
  local.create("Local decoy that must never be returned", { priority: "P2" });
  const open = Array.from({ length: 21 }, (_, index) => authority.create(`Authority open task ${index + 1}`, { priority: "P3" }));
  const blocked = authority.create("Authority blocked task", { priority: "P2", blocked_by: [open[0].id] });
  const claimed = authority.create("Authority claimed task", { priority: "P2" });
  const inProgress = authority.issue("claim-if-ready", { id: claimed.id, session: "reviewer" });
  const done = authority.create("Authority completed task", { priority: "P2" });
  const closed = authority.issue("patch", { id: done.id, revision: done.revision, changes: { status: "closed" } });
  const beta = authority.create("Authority beta task", { project: "beta", priority: "P2" });
  const socket = join(authority.directory, "service.sock");
  const daemon = await startService({ store: authority.store, socket });

  // The client checkout is not the authority's registered path, but both have the same origin.
  const env = { ...local.env, WAYSTATION_MODE: "service", WAYSTATION_SOCKET: socket };
  const list = (flags) => exec(process.execPath, [cli, "issue", "list", "--json", ...flags],
    { cwd: local.alpha, env, timeout: 10000 });
  try {
    for (const [flags, project, expected] of [
      [[], "alpha", [...open, blocked, inProgress]],
      [["--priority", "P2"], "alpha", [blocked, inProgress]],
      [["--status", "open", "--priority", "P2"], "alpha", [blocked]],
      [["--all"], "alpha", [...open, blocked, inProgress, closed]],
      [["--project", "beta"], "beta", [beta]],
    ]) {
      const result = JSON.parse((await list(flags)).stdout);
      assert.equal(result.project, project);
      assert.deepEqual(result.issues.map(fields).sort(byId), expected.map(fields).sort(byId), flags.join(" "));
    }
  } finally {
    daemon.stopWorkers();
    await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
  }
  await assert.rejects(list([]), (error) => error.code === 1 && error.stdout === "");
});
