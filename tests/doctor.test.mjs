import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
const issueCli = fileURLToPath(new URL("../bin/waystation-issue.mjs", import.meta.url));
const historyCheck = /continuity|git history/i;
const issueCheck = /issue.*(?:files|reservations)|reservations/i;
const guidance = /\b(?:restore|recover|reconcile|inspect|verify|repair|rerun|consult|fetch|unshallow|reclone)\b|\b(?:use|clone|run) (?:a (?:full|fresh)|`|git\b|waystation\b)/i;

function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  const content = stat.isDirectory()
    ? readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))])
    : readFileSync(path);
  return [stat.mode, stat.mtimeNs, content];
}

function fixture(t) {
  const directory = mkdtempSync("/tmp/opencode/ws-doctor-");
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
    assert.equal(existsSync(directory), false);
  });
  const checkout = join(directory, "checkout");
  const project = join(directory, "project");
  const remote = join(directory, "remote.git");
  const store = join(checkout, "data");
  const env = {
    PATH: process.env.PATH,
    HOME: join(directory, "home"),
    TMPDIR: join(directory, "tmp"),
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_CACHE_HOME: join(directory, "cache"),
    XDG_DATA_HOME: join(directory, "xdg-data"),
    XDG_STATE_HOME: join(directory, "state"),
    XDG_RUNTIME_DIR: join(directory, "run"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    WAYSTATION_MODE: "local",
    WAYSTATION_STORE: store,
  };
  for (const path of [env.HOME, env.TMPDIR, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME,
    env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_RUNTIME_DIR]) {
    mkdirSync(path, { mode: 0o700 });
  }
  function run(program, args, { cwd = project, input, overrides } = {}) {
    const result = spawnSync(program, args, { cwd, input, env: { ...env, ...overrides }, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    return result;
  }
  function success(result) {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return result.stdout;
  }
  mkdirSync(project);
  success(run("git", ["init", "-q", project]));
  success(run("git", ["init", "-q", "-b", "main", checkout]));
  success(run("git", ["init", "-q", "--bare", remote]));
  const git = (...args) => success(run("git", ["-C", checkout, ...args]));
  const admin = (...args) => success(run(process.execPath, [cli, ...args]));
  // Keep background maintenance from setup commits out of the doctor snapshots.
  git("config", "--local", "maintenance.auto", "false");
  git("config", "user.name", "Doctor Test");
  git("config", "user.email", "doctor@example.invalid");
  git("remote", "add", "origin", remote);
  admin("init");
  admin("register", "alpha", project);
  const issueOperation = (operation, request) => JSON.parse(success(run(process.execPath, [issueCli, operation], {
    input: JSON.stringify(request),
  })));
  const create = (fields = {}) => issueOperation("create", { project: "alpha", type: "task", name: "Doctor fixture", ...fields });
  const commitStore = (message) => {
    git("add", "--all", "--", "data");
    git("commit", "-qm", message, "--", "data");
  };
  function doctor(target = checkout) {
    const before = snapshot(target);
    const beforeRemote = snapshot(remote);
    // Invoke from the registered project, not from the store checkout.
    const result = run(process.execPath, [cli, "doctor"], { overrides: { WAYSTATION_STORE: join(target, "data") } });
    assert.deepEqual(snapshot(target), before, "doctor must not change store files, journals, Git index or history");
    assert.deepEqual(snapshot(remote), beforeRemote, "doctor must not push");
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  }
  return { checkout, store, directory, git, run, success, admin, create, issueOperation, commitStore, doctor };
}

function checkLine(output, verdict, check) {
  const marker = new RegExp(`\\b${verdict}\\b`);
  const line = output.split("\n").find((candidate) => marker.test(candidate) && check.test(candidate));
  assert.ok(line, `expected ${verdict} for ${check} in:\n${output}`);
  return line;
}

function actionable(output, subject) {
  assert.match(output, subject);
  assert.match(output, guidance, "expected guidance about what to do next");
}

test("doctor checks the current branch across a rename without touching checkout changes", (t) => {
  const f = fixture(t);
  const issue = f.create();
  f.create({ parent: issue.id });
  f.commitStore("Reserve issues under the old project ID");
  f.git("switch", "--quiet", "--create", "other");
  f.create({ parent: issue.id });
  f.commitStore("Reserve another child only on the other branch");
  f.git("switch", "-q", "main");
  f.admin("rename-project", "alpha", "beta");
  assert.ok(existsSync(join(f.store, "issues", `${issue.id.replace(/^alpha-/, "beta-")}.md`)));

  writeFileSync(join(f.checkout, "staged.txt"), "staged\n");
  f.git("add", "staged.txt");
  writeFileSync(join(f.checkout, "staged.txt"), "unstaged\n");
  writeFileSync(join(f.checkout, "untracked.txt"), "untracked\n");
  const { status, output } = f.doctor();
  assert.equal(status, 0, output);
  for (const check of [/metadata/i, /workers?|roster/i, /project records/i, issueCheck, /canonical/i, historyCheck]) {
    checkLine(output, "PASS", check);
  }
});

for (const { path, data, check, subject } of [
  { path: "epoch", data: "invalid epoch\n", check: /metadata|epoch/i, subject: /\bepoch\b/i },
  { path: "workers.md", data: "# Workers\nnot a worker record\n", check: /workers?|roster/i, subject: /workers\.md/ },
  { path: "projects/alpha.md", data: "broken registration\n", check: /project records/i, subject: /alpha\.md\b/ },
]) {
  test(`doctor reports damaged ${path} with an affected path and next step`, (t) => {
    const f = fixture(t);
    f.create();
    f.commitStore("Healthy baseline");
    writeFileSync(join(f.store, path), data);

    const { status, output } = f.doctor();
    assert.notEqual(status, 0, output);
    checkLine(output, "FAIL", check);
    actionable(output, subject);
  });
}

test("doctor identifies an issue file without a ledger reservation", (t) => {
  const f = fixture(t);
  const parent = f.create();
  const ledger = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledger);
  f.commitStore("Reserve the parent");
  const child = f.create({ parent: parent.id });
  writeFileSync(ledger, beforeChild);

  const { status, output } = f.doctor();
  assert.notEqual(status, 0, output);
  const line = checkLine(output, "FAIL", issueCheck);
  assert.ok(line.includes(child.id), `expected unreserved issue ${child.id} in:\n${output}`);
  assert.match(output, guidance);
});

function assertMissingIssueOwner(f, id) {
  const { status, output } = f.doctor();
  assert.notEqual(status, 0, output);
  const line = checkLine(output, "FAIL", /issue.*(?:files|records|owners|reservations)/i);
  assert.ok(line.includes(id), `expected the affected issue ${id} in:\n${output}`);
  assert.match(output, guidance);
}

test("doctor fails when an issue and its reservation outlive the owner registration", (t) => {
  const f = fixture(t);
  const { id } = f.create();
  f.commitStore("Reserve the issue with its owner registered");
  unlinkSync(join(f.store, "projects", "alpha.md"));

  assertMissingIssueOwner(f, id);
});

test("doctor checks the current owner, not the allocation prefix, after a transfer", (t) => {
  const f = fixture(t);
  const repo = join(f.directory, "destination");
  f.success(f.run("git", ["init", "-q", repo]));
  f.admin("register", "beta", repo);
  const { id } = f.create();
  const transfer = { id, destination: "beta" };
  const { token } = f.issueOperation("transfer-preview", transfer);
  f.issueOperation("transfer-confirm", { ...transfer, token });
  f.commitStore("Save the transferred issue");
  const originalRegistration = join(f.store, "projects", "alpha.md");
  const originalRecord = readFileSync(originalRegistration);
  unlinkSync(originalRegistration);

  const current = f.issueOperation("get", { id });
  assert.equal(current.id, id);
  assert.equal(current.project, "beta");
  const { status, output } = f.doctor();
  assert.equal(status, 0, output);

  writeFileSync(originalRegistration, originalRecord);
  unlinkSync(join(f.store, "projects", "beta.md"));
  assertMissingIssueOwner(f, id);
});

test("doctor reports a noncanonical live reservation after a project rename", (t) => {
  const f = fixture(t);
  const issue = f.create();
  const ledger = join(f.store, "issued-ids.md");
  const beforeRename = readFileSync(ledger);
  f.commitStore("Reserve the issue under the old project ID");
  f.admin("rename-project", "alpha", "beta");
  writeFileSync(ledger, beforeRename);

  const { status, output } = f.doctor();
  assert.notEqual(status, 0, output);
  const line = checkLine(output, "FAIL", /canonical/i);
  assert.ok(line.includes(issue.id) || line.includes("issued-ids.md"), output);
  assert.match(output, guidance);
});

test("doctor finds a rolled-back reservation even when the live store matches HEAD", (t) => {
  const f = fixture(t);
  const parent = f.create();
  f.commitStore("Reserve the parent");
  const child = f.create({ parent: parent.id });
  f.commitStore("Reserve the child");
  assert.ok(f.git("show", "HEAD:data/issued-ids.md").split("\n").includes(`- ${child.id}`));
  f.git("revert", "--no-edit", "HEAD");
  assert.equal(f.git("status", "--porcelain", "--", "data"), "");

  const { status, output } = f.doctor();
  assert.notEqual(status, 0, output);
  checkLine(output, "PASS", issueCheck);
  const line = checkLine(output, "FAIL", historyCheck);
  assert.ok(line.includes(child.id), `expected historical reservation ${child.id} in:\n${output}`);
  assert.match(output, /\b(?:restore|recover|reconcile)\b/i);
});

test("doctor reports incomplete continuity in a shallow checkout", (t) => {
  const f = fixture(t);
  f.create();
  f.commitStore("Reserve the issue");
  f.git("commit", "--allow-empty", "-qm", "A newer commit without ledger changes");
  const shallow = join(f.directory, "shallow");
  f.success(f.run("git", ["clone", "--quiet", "--depth=1", pathToFileURL(f.checkout).href, shallow]));
  assert.ok(existsSync(join(shallow, ".git", "shallow")));

  const { status, output } = f.doctor(shallow);
  assert.notEqual(status, 0, output);
  checkLine(output, "PASS", issueCheck);
  checkLine(output, "INCOMPLETE", historyCheck);
  actionable(output, /\b(?:shallow|unshallow|full (?:git )?(?:clone|history)|complete (?:git )?history)\b/i);
});

test("doctor leaves an interrupted reservation and its valid transaction journal untouched", (t) => {
  const f = fixture(t);
  const parent = f.create();
  const ledgerPath = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledgerPath);
  f.commitStore("Reserve the parent");
  const child = f.create({ parent: parent.id });
  const issueFile = `issues/${child.id}.md`;
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const entry = (path, before) => {
    const after = readFileSync(join(f.store, path));
    return { path, before, after: digest(after), data: after.toString("base64") };
  };
  // Reproduce the on-disk state after the issue is published but before the
  // ledger update. A normal store operation would replay this valid journal.
  writeFileSync(join(f.checkout, ".data.waystation-journal"), JSON.stringify({
    version: 1, entries: [entry(issueFile, null), entry("issued-ids.md", digest(beforeChild))],
  }));
  writeFileSync(ledgerPath, beforeChild);

  const { status, output } = f.doctor();
  assert.notEqual(status, 0, output);
  actionable(output, /journal|transaction/i);
});
