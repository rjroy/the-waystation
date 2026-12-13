import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `${command} terminated by ${result.signal}`);
  return result;
}

function ok(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trimEnd();
}

function fixture(t, { initialCommit = true } = {}) {
  const dir = mkdtempSync("/tmp/opencode/waystation-backup-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, "checkout");
  const remote = join(dir, "remote.git");
  mkdirSync(checkout);
  cpSync(join(source, "bin"), join(checkout, "bin"), { recursive: true });
  cpSync(join(source, "src"), join(checkout, "src"), { recursive: true });
  cpSync(join(source, ".gitignore"), join(checkout, ".gitignore"));
  // A real install resolves declared dependencies (yaml) through node_modules;
  // mirror that so the fixture exercises the same module graph.
  symlinkSync(join(source, "node_modules"), join(checkout, "node_modules"), "dir");
  const store = join(checkout, "data");
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    WAYSTATION_STORE: store,
  };
  const git = (...args) => ok(run("git", args, checkout, env));
  const cli = (command, ...args) => run(process.execPath, [join(checkout, "bin", command), ...args], checkout, env);
  git("init", "-q");
  git("symbolic-ref", "HEAD", "refs/heads/master");
  git("config", "user.name", "Backup Test");
  git("config", "user.email", "backup@example.invalid");
  if (initialCommit) {
    writeFileSync(join(checkout, "tracked.txt"), "initial\n");
    git("add", "tracked.txt");
    git("commit", "-qm", "initial checkout");
  }
  ok(run("git", ["init", "--bare", "-q", remote], dir, env));
  git("remote", "add", "origin", remote);
  ok(cli("waystation.mjs", "init"));
  return { checkout, remote, store, env, git, cli };
}

function remoteRefs(remote, cwd, env) {
  return ok(run("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname) %(objectname)"], cwd, env));
}

function tree(f, commit) {
  const output = f.git("ls-tree", "-r", "--name-only", commit);
  return output ? output.split("\n").sort() : [];
}

function showFile(f, spec) {
  return run("git", ["show", spec], f.checkout, f.env).stdout;
}

function createIssue(f) {
  ok(f.cli("waystation.mjs", "register", "alpha", f.checkout));
  const result = spawnSync(process.execPath, [join(source, "bin", "waystation-issue.mjs"), "create"], {
    cwd: f.checkout, env: f.env, encoding: "utf8",
    input: JSON.stringify({ project: "alpha", type: "task", name: "Backup fixture issue" }),
  });
  assert.ifError(result.error);
  return JSON.parse(ok(result));
}

test("checkpoint commits the live data snapshot on the current branch and preserves unrelated checkout state", (t) => {
  const f = fixture(t);
  const issue = createIssue(f);
  mkdirSync(join(f.store, "proposals"), { recursive: true });
  writeFileSync(join(f.store, "proposals", "one.md"), "first version\n");
  writeFileSync(join(f.store, "proposals", "delete.md"), "to delete\n");
  writeFileSync(join(f.checkout, "tracked.txt"), "staged unrelated\n");
  f.git("add", "tracked.txt");
  writeFileSync(join(f.checkout, "tracked.txt"), "unstaged unrelated\n");
  writeFileSync(join(f.checkout, "untracked.txt"), "untracked unrelated\n");
  const initial = f.git("rev-parse", "HEAD");
  const out = ok(f.cli("waystation-backup.mjs", "checkpoint"));
  assert.match(out, /^Checkpoint [0-9a-f]{7,40}$/);
  const first = f.git("rev-parse", "HEAD");
  assert.notEqual(first, initial);
  assert.equal(f.git("rev-parse", `${first}^`), initial, "the first checkpoint must build on the checkout branch");
  assert.match(f.git("log", "-1", "--format=%s", first), /^waystation data checkpoint \d{4}-/);
  const paths = ["data/epoch", "data/issued-ids.md", "data/workers.md", "data/projects/alpha.md",
    `data/issues/${issue.id}.md`, "data/proposals/one.md", "data/proposals/delete.md"].sort();
  for (const path of paths) {
    assert.ok(tree(f, first).includes(path), `checkpoint tree must track ${path}`);
    assert.equal(showFile(f, `${first}:${path}`), readFileSync(join(f.checkout, path), "utf8"));
  }
  // The checkpoint is path-scoped: unrelated staged checkout state survives.
  assert.ok(f.git("diff", "--cached", "--name-only").split("\n").includes("tracked.txt"),
    "unrelated staged changes must remain staged after a checkpoint");
  assert.equal(f.git("rev-parse", "HEAD"), first);
  assert.equal(readFileSync(join(f.checkout, "tracked.txt"), "utf8"), "unstaged unrelated\n");
  assert.equal(readFileSync(join(f.checkout, "untracked.txt"), "utf8"), "untracked unrelated\n");
  assert.equal(remoteRefs(f.remote, f.checkout, f.env), "", "checkpoint must not push");

  rmSync(join(f.store, "proposals", "delete.md"));
  writeFileSync(join(f.store, "proposals", "one.md"), "second version\n");
  writeFileSync(join(f.store, "proposals", "two.md"), "new file\n");
  ok(f.cli("waystation-backup.mjs", "checkpoint"));
  const second = f.git("rev-parse", "HEAD");
  assert.notEqual(second, first);
  assert.equal(f.git("rev-parse", `${second}^`), first, "checkpoints must chain on the branch");
  const secondPaths = tree(f, second);
  assert.ok(!secondPaths.includes("data/proposals/delete.md"), "deletions must be recorded");
  assert.ok(secondPaths.includes("data/proposals/two.md"));
  assert.equal(showFile(f, `${second}:data/proposals/one.md`), "second version\n");
  assert.equal(showFile(f, `${second}:data/proposals/two.md`), "new file\n");
  assert.equal(readFileSync(join(f.checkout, "tracked.txt"), "utf8"), "unstaged unrelated\n");

  // An unchanged data directory is a clean no-op.
  assert.match(ok(f.cli("waystation-backup.mjs", "checkpoint")), /^No changes to checkpoint$/);
  assert.equal(f.git("rev-parse", "HEAD"), second, "a no-op checkpoint must not create a commit");
});

test("backup uses the explicit store alongside HTTPS but refuses implicit stores and explicit service mode", (t) => {
  const f = fixture(t);
  const backup = join(f.checkout, "bin", "waystation-backup.mjs");
  const invoke = (env, ...args) => run(process.execPath, [backup, ...args], f.checkout, env);
  const push = ["push", "--remote", "origin", "--branch", "backup-test"];
  const snapshot = (path) => readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory()
      ? snapshot(join(path, entry.name))
      : readFileSync(join(path, entry.name)).toString("base64")]);

  assert.match(ok(invoke({ ...f.env, WAYSTATION_MODE: "local" }, "checkpoint")), /^Checkpoint /);
  mkdirSync(join(f.store, "proposals"), { recursive: true });
  writeFileSync(join(f.store, "proposals", "pending.md"), "pending checkpoint\n");
  const beforeStore = snapshot(f.store);
  const head = f.git("rev-parse", "HEAD");
  const index = readFileSync(join(f.checkout, ".git", "index"));
  const journal = join(f.checkout, ".data.waystation-journal");
  assert.equal(existsSync(journal), false);

  const { WAYSTATION_STORE: _store, ...base } = f.env;
  const remote = { ...base, WAYSTATION_URL: "https://127.0.0.1:1" };
  const both = { ...remote, WAYSTATION_STORE: f.store };
  for (const [env, diagnostic] of [
    [remote, /WAYSTATION_STORE/],
    [{ ...remote, WAYSTATION_STORE: "" }, /WAYSTATION_STORE/],
    [{ ...f.env, WAYSTATION_MODE: "service" }, /service/i],
    [{ ...both, WAYSTATION_MODE: "service" }, /service/i],
  ]) {
    for (const args of [["checkpoint"], push]) {
      const result = invoke(env, ...args);
      assert.notEqual(result.status, 0, `unsafe backup ${args[0]} must fail`);
      assert.match(result.stderr, diagnostic);
    }
    assert.equal(f.git("rev-parse", "HEAD"), head);
    assert.deepEqual(readFileSync(join(f.checkout, ".git", "index")), index);
    assert.deepEqual(snapshot(f.store), beforeStore);
    assert.equal(existsSync(journal), false);
    assert.equal(remoteRefs(f.remote, f.checkout, f.env), "");
  }

  assert.match(ok(invoke(both, "checkpoint")), /^Checkpoint /);
  const checkpoint = f.git("rev-parse", "HEAD");
  assert.notEqual(checkpoint, head);
  assert.equal(showFile(f, "HEAD:data/proposals/pending.md"), "pending checkpoint\n");
  ok(invoke(both, ...push));
  assert.equal(remoteRefs(f.remote, f.checkout, f.env), `refs/heads/backup-test ${checkpoint}`);
});

test("checkpoint tracks all data content, including files outside the managed layout", (t) => {
  const f = fixture(t);
  createIssue(f);
  mkdirSync(join(f.store, "scratch"), { recursive: true });
  writeFileSync(join(f.store, "scratch", "notes.md"), "operator content\n");
  ok(f.cli("waystation-backup.mjs", "checkpoint"));
  const head = f.git("rev-parse", "HEAD");
  assert.ok(tree(f, head).includes("data/scratch/notes.md"), "git-native checkpoints track everything under data/");
  assert.equal(showFile(f, `${head}:data/scratch/notes.md`), "operator content\n");
});

test("explicit push publishes HEAD to the named branch and reports rejection without damaging local state", (t) => {
  const f = fixture(t);
  const record = join(f.store, "knowledge", "global", "backup-test.md");
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, "# Backup test\n\nFirst version.\n");
  ok(f.cli("waystation-backup.mjs", "checkpoint"));
  const first = f.git("rev-parse", "HEAD");
  assert.notEqual(f.cli("waystation-backup.mjs", "push").status, 0, "push must require an explicit destination");
  assert.notEqual(f.cli("waystation-backup.mjs", "push", "--remote", "../evil", "--branch", "x").status, 0,
    "push must reject an unsafe remote selector");
  assert.equal(remoteRefs(f.remote, f.checkout, f.env), "");
  ok(f.cli("waystation-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test"));
  assert.equal(remoteRefs(f.remote, f.checkout, f.env), `refs/heads/backup-test ${first}`);

  writeFileSync(record, "# Backup test\n\nSecond version.\n");
  writeFileSync(join(f.checkout, "tracked.txt"), "staged content\n");
  f.git("add", "tracked.txt");
  writeFileSync(join(f.checkout, "tracked.txt"), "unstaged content\n");
  ok(f.cli("waystation-backup.mjs", "checkpoint"));
  const second = f.git("rev-parse", "HEAD");
  assert.notEqual(second, first);
  const head = f.git("rev-parse", "HEAD");
  const index = readFileSync(join(f.checkout, ".git", "index"));
  const status = f.git("status", "--porcelain=v1", "--untracked-files=all");
  const hook = join(f.remote, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho rejected-by-test >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const rejected = f.cli("waystation-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test");
  assert.notEqual(rejected.status, 0, "remote rejection must be reported as failure");
  assert.match(`${rejected.stdout}\n${rejected.stderr}`, /reject|push|fail/i);
  assert.equal(remoteRefs(f.remote, f.checkout, f.env), `refs/heads/backup-test ${first}`,
    "a rejected push must not publish the newer checkpoint");
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.deepEqual(readFileSync(join(f.checkout, ".git", "index")), index);
  assert.equal(f.git("status", "--porcelain=v1", "--untracked-files=all"), status);
  assert.equal(readFileSync(record, "utf8"), "# Backup test\n\nSecond version.\n");
  assert.equal(readFileSync(join(f.checkout, "tracked.txt"), "utf8"), "unstaged content\n");
});

test("push refuses an unborn checkout with an actionable error", (t) => {
  const f = fixture(t, { initialCommit: false });
  const result = f.cli("waystation-backup.mjs", "push", "--remote", "origin", "--branch", "master");
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /checkpoint/i);
  assert.equal(remoteRefs(f.remote, f.checkout, f.env), "");
});

test("an ignored data directory fails the checkpoint loudly instead of silently no-oping", (t) => {
  const f = fixture(t);
  createIssue(f);
  writeFileSync(join(f.checkout, ".git", "info", "exclude"), "/data/\n");
  const before = f.git("rev-parse", "HEAD");
  const result = f.cli("waystation-backup.mjs", "checkpoint");
  assert.notEqual(result.status, 0, "checkpoint must fail when data/ is ignored");
  assert.match(`${result.stdout}\n${result.stderr}`, /ignor/i);
  assert.equal(f.git("rev-parse", "HEAD"), before, "a failed checkpoint must not create a commit");
});

test("checkpoint refuses a corrupt worker roster even when its header is valid", (t) => {
  const f = fixture(t);
  ok(f.cli("waystation-backup.mjs", "checkpoint"));
  const tip = f.git("rev-parse", "HEAD");
  const roster = join(f.store, "workers.md");
  const corrupt = "# Workers\nnot a valid worker record\n";
  writeFileSync(roster, corrupt);
  assert.notEqual(f.cli("waystation-backup.mjs", "checkpoint").status, 0);
  assert.equal(f.git("rev-parse", "HEAD"), tip);
  assert.equal(readFileSync(roster, "utf8"), corrupt);
});

test("inherited GIT_DIR cannot redirect checkpoint objects or refs into another repository", (t) => {
  const f = fixture(t);
  const other = join(dirname(f.checkout), "other");
  mkdirSync(other);
  ok(run("git", ["init", "-q"], other, f.env));
  writeFileSync(join(other, "other.txt"), "unrelated fixture\n");
  ok(run("git", ["add", "other.txt"], other, f.env));
  ok(run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "other"], other, f.env));
  const gitDir = join(other, ".git");
  const beforeRefs = ok(run("git", ["for-each-ref", "--format=%(refname) %(objectname)"], other, f.env));
  const beforeHead = readFileSync(join(gitDir, "HEAD"), "utf8");
  const result = run(process.execPath, [join(f.checkout, "bin", "waystation-backup.mjs"), "checkpoint"], f.checkout, { ...f.env, GIT_DIR: gitDir });
  assert.match(ok(result), /Checkpoint [0-9a-f]/, "checkpoint must succeed against the configured checkout");
  assert.equal(readFileSync(join(gitDir, "HEAD"), "utf8"), beforeHead);
  assert.equal(ok(run("git", ["for-each-ref", "--format=%(refname) %(objectname)"], other, f.env)), beforeRefs,
    "the unrelated repository must not change");
  assert.ok(tree(f, f.git("rev-parse", "HEAD")).includes("data/epoch"),
    "the checkpoint must land in the configured checkout");
});

test("canonical checkpoint waits for the store lock before committing", async (t) => {
  const f = fixture(t);
  const lock = join(f.checkout, ".data.waystation.lock");
  const holder = spawn("flock", ["-x", lock, process.execPath, "-e", "process.stdout.write('locked\\n'); process.stdin.resume()"], {
    cwd: f.checkout, env: f.env, stdio: ["pipe", "pipe", "pipe"],
  });
  const holderExit = once(holder, "exit");
  t.after(() => { holder.stdin.end(); });
  await once(holder.stdout, "data");
  const before = f.git("rev-parse", "HEAD");
  const child = spawn(process.execPath, [join(f.checkout, "bin", "waystation-backup.mjs"), "checkpoint"], {
    cwd: f.checkout, env: f.env, stdio: ["ignore", "pipe", "pipe"],
  });
  let exited = false;
  const childExit = once(child, "exit").then((result) => { exited = true; return result; });
  try {
    await delay(300);
    assert.equal(exited, false, "checkpoint must wait while the lock is held");
    assert.equal(f.git("rev-parse", "HEAD"), before, "no commit may appear while another process holds the lock");
  } finally {
    holder.stdin.end();
    await holderExit;
    const [status, signal] = await childExit;
    assert.equal(signal, null);
    assert.equal(status, 0, "checkpoint should complete after the lock is released");
  }
  assert.ok(f.git("ls-tree", "-r", "--name-only", "HEAD").includes("data/epoch"));
});

test("ordinary source staging tracks the live store but ignores its control files", (t) => {
  const f = fixture(t);
  createIssue(f);
  assert.equal(run("git", ["check-ignore", "-q", ".data.waystation.lock"], f.checkout, f.env).status, 0,
    "control files must stay ignored");
  assert.equal(run("git", ["check-ignore", "-q", "data/epoch"], f.checkout, f.env).status, 1,
    "data/ must be trackable");
  f.git("add", "--all");
  const staged = f.git("diff", "--cached", "--name-only");
  assert.ok(staged.split("\n").includes("data/epoch"), `data content must stage: ${staged}`);
  assert.ok(!staged.split("\n").includes(".data.waystation.lock"), "control files must not stage");
});
