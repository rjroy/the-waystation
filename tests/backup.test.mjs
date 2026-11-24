import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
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

function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/projman-backup-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, "checkout");
  const remote = join(dir, "remote.git");
  mkdirSync(checkout);
  cpSync(join(source, "bin"), join(checkout, "bin"), { recursive: true });
  cpSync(join(source, "src"), join(checkout, "src"), { recursive: true });
  cpSync(join(source, ".gitignore"), join(checkout, ".gitignore"));
  const store = join(checkout, "data");
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    PROJMAN_STORE: store,
  };
  const git = (...args) => ok(run("git", args, checkout, env));
  const cli = (command, ...args) => run(process.execPath, [join(checkout, "bin", command), ...args], checkout, env);
  git("init", "-q");
  git("config", "user.name", "Backup Test");
  git("config", "user.email", "backup@example.invalid");
  writeFileSync(join(checkout, "tracked.txt"), "initial\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "initial checkout");
  ok(run("git", ["init", "--bare", "-q", remote], dir, env));
  git("remote", "add", "origin", remote);
  ok(cli("projman.mjs", "init"));
  return { checkout, remote, store, env, git, cli };
}

function refs(f) {
  const output = f.git("for-each-ref", "--format=%(refname) %(objectname)");
  return new Map(output ? output.split("\n").map((line) => line.split(" ")) : []);
}

function changedRef(before, after) {
  const changed = [...after].filter(([name, value]) => before.get(name) !== value);
  assert.equal(changed.length, 1, `expected exactly one updated backup ref: ${JSON.stringify(changed)}`);
  assert.match(changed[0][0], /^refs\//);
  return changed[0];
}

function tree(f, commit) {
  const output = f.git("ls-tree", "-r", "--name-only", commit);
  return output ? output.split("\n").sort() : [];
}

function files(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map((entry) => {
    const child = join(path, entry.name);
    return [entry.name, entry.isDirectory() ? files(child) : readFileSync(child)];
  }));
}

function createIssue(f) {
  ok(f.cli("projman.mjs", "register", "alpha", f.checkout));
  const result = spawnSync(process.execPath, [join(source, "bin", "projman-issue.mjs"), "create"], {
    cwd: f.checkout, env: f.env, encoding: "utf8",
    input: JSON.stringify({ project: "alpha", type: "task", name: "Backup fixture issue" }),
  });
  assert.ifError(result.error);
  return JSON.parse(ok(result));
}

test("checkpoints contain only the exact data snapshot, preserve checkout state, and never push by default", (t) => {
  const f = fixture(t);
  const issue = createIssue(f);
  mkdirSync(join(f.store, "proposals"));
  writeFileSync(join(f.store, "proposals", "one.md"), "first version\n");
  writeFileSync(join(f.store, "proposals", "delete.md"), "to delete\n");
  writeFileSync(join(f.checkout, "tracked.txt"), "staged unrelated\n");
  f.git("add", "tracked.txt");
  writeFileSync(join(f.checkout, "tracked.txt"), "unstaged unrelated\n");
  writeFileSync(join(f.checkout, "untracked.txt"), "untracked unrelated\n");
  const head = f.git("rev-parse", "HEAD");
  const index = readFileSync(join(f.checkout, ".git", "index"));
  const status = f.git("status", "--porcelain=v1", "--untracked-files=all");
  const before = refs(f);
  const backupExists = existsSync(join(f.checkout, "bin", "projman-backup.mjs"));
  if (backupExists) ok(f.cli("projman-backup.mjs", "checkpoint"));
  const observed = run("git", ["rev-parse", "--verify", "refs/projman/backup^{commit}"], f.checkout, f.env);
  assert.equal(observed.status, 0, `checkpoint must create refs/projman/backup pointing to a commit:\n${observed.stderr}`);
  const [ref, first] = changedRef(before, refs(f));
  assert.equal(ref, "refs/projman/backup");
  const paths = ["data/epoch", "data/issued-ids.md", "data/workers.md", "data/projects/alpha.md",
    `data/issues/${issue.id}.md`, "data/proposals/one.md", "data/proposals/delete.md"].sort();
  assert.deepEqual(tree(f, first), paths);
  for (const path of paths) {
    const blob = run("git", ["show", `${first}:${path}`], f.checkout, f.env);
    assert.equal(blob.status, 0, blob.stderr);
    assert.equal(blob.stdout, readFileSync(join(f.checkout, path), "utf8"));
  }
  assert.equal(f.git("rev-list", "--count", first), "1", "backup ancestry must not include checkout commits");
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.deepEqual(readFileSync(join(f.checkout, ".git", "index")), index);
  assert.equal(f.git("status", "--porcelain=v1", "--untracked-files=all"), status);
  assert.equal(ok(run("git", ["--git-dir", f.remote, "for-each-ref", "--format=%(refname)"], f.checkout, f.env)), "", "checkpoint must not push");

  rmSync(join(f.store, "proposals", "delete.md"));
  writeFileSync(join(f.store, "proposals", "one.md"), "second version\n");
  writeFileSync(join(f.store, "proposals", "two.md"), "new file\n");
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const second = refs(f).get(ref);
  assert.ok(second && second !== first, "second checkpoint must update the same backup ref");
  assert.equal(f.git("rev-parse", `${second}^`), first);
  assert.deepEqual(tree(f, second), paths.filter((path) => !path.endsWith("delete.md")).concat("data/proposals/two.md").sort());
  assert.equal(f.git("show", `${second}:data/proposals/one.md`), "second version");
  assert.equal(f.git("show", `${second}:data/proposals/two.md`), "new file");
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.deepEqual(readFileSync(join(f.checkout, ".git", "index")), index);
  assert.equal(readFileSync(join(f.checkout, "tracked.txt"), "utf8"), "unstaged unrelated\n");
  assert.equal(readFileSync(join(f.checkout, "untracked.txt"), "utf8"), "untracked unrelated\n");
});

test("explicit push targets the requested local remote and reports rejection without damaging local state", {
  skip: !existsSync(join(source, "bin", "projman-backup.mjs")) && "backup CLI not yet available",
}, (t) => {
  const f = fixture(t);
  const record = join(f.store, "knowledge", "global", "backup-test.md");
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, "# Backup test\n\nFirst version.\n");
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const first = f.git("rev-parse", "refs/projman/backup");
  const missingDestination = f.cli("projman-backup.mjs", "push");
  assert.notEqual(missingDestination.status, 0, "push must require an explicit destination");
  assert.equal(ok(run("git", ["--git-dir", f.remote, "for-each-ref", "--format=%(refname)"], f.checkout, f.env)), "");
  ok(f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test"));
  assert.equal(ok(run("git", ["--git-dir", f.remote, "rev-parse", "refs/heads/backup-test"], f.checkout, f.env)), first);

  writeFileSync(record, "# Backup test\n\nSecond version.\n");
  writeFileSync(join(f.checkout, "tracked.txt"), "staged content\n");
  f.git("add", "tracked.txt");
  writeFileSync(join(f.checkout, "tracked.txt"), "unstaged content\n");
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const second = f.git("rev-parse", "refs/projman/backup");
  assert.notEqual(second, first);
  const head = f.git("rev-parse", "HEAD");
  const index = readFileSync(join(f.checkout, ".git", "index"));
  const status = f.git("status", "--porcelain=v1", "--untracked-files=all");
  const hook = join(f.remote, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho rejected-by-test >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const rejected = f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test");
  assert.notEqual(rejected.status, 0, "remote rejection must be reported as failure");
  assert.match(`${rejected.stdout}\n${rejected.stderr}`, /reject|push|fail/i);
  assert.equal(ok(run("git", ["--git-dir", f.remote, "rev-parse", "refs/heads/backup-test"], f.checkout, f.env)), first);
  assert.equal(f.git("rev-parse", "refs/projman/backup"), second);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.deepEqual(readFileSync(join(f.checkout, ".git", "index")), index);
  assert.equal(f.git("status", "--porcelain=v1", "--untracked-files=all"), status);
  assert.equal(readFileSync(record, "utf8"), "# Backup test\n\nSecond version.\n");
  assert.equal(readFileSync(join(f.checkout, "tracked.txt"), "utf8"), "unstaged content\n");
});

test("replacement refs cannot hide foreign raw backup ancestry from checkpoint or push", (t) => {
  const f = fixture(t);
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const valid = f.git("rev-parse", "refs/projman/backup");
  const foreign = f.git("commit-tree", f.git("rev-parse", "HEAD^{tree}"), "-p", f.git("rev-parse", "HEAD"), "-m", "Projman managed backup v1");
  f.git("update-ref", "refs/projman/backup", foreign, valid);
  f.git("replace", foreign, valid);
  assert.equal(f.git("rev-list", "--count", foreign), "1", "fixture replacement must mask the foreign history");
  const raw = ok(run("git", ["rev-list", "--count", foreign], f.checkout, { ...f.env, GIT_NO_REPLACE_OBJECTS: "1" }));
  assert.equal(raw, "2");
  assert.notEqual(f.cli("projman-backup.mjs", "checkpoint").status, 0, "foreign raw ancestry must be refused");
  assert.equal(f.git("rev-parse", "refs/projman/backup"), foreign);
  assert.notEqual(f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test").status, 0);
  assert.equal(ok(run("git", ["--git-dir", f.remote, "for-each-ref", "--format=%(refname)"], f.checkout, f.env)), "");
});

test("grafted traversal cannot hide a foreign raw parent from checkpoint or push", (t) => {
  const f = fixture(t);
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const valid = f.git("rev-parse", "refs/projman/backup");
  const head = f.git("rev-parse", "HEAD");
  const foreign = f.git("commit-tree", f.git("rev-parse", `${valid}^{tree}`), "-p", head, "-m", "Projman managed backup v1");
  f.git("update-ref", "refs/projman/backup", foreign, valid);
  writeFileSync(join(f.checkout, ".git", "info", "grafts"), `${foreign}\n`);
  assert.match(f.git("cat-file", "-p", foreign), new RegExp(`^parent ${head}$`, "m"), "fixture commit must have a raw foreign parent");
  assert.equal(f.git("rev-list", "--count", foreign), "1", "fixture graft must hide the parent from traversal");
  assert.notEqual(f.cli("projman-backup.mjs", "checkpoint").status, 0);
  assert.equal(f.git("rev-parse", "refs/projman/backup"), foreign);
  assert.notEqual(f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test").status, 0);
  assert.equal(ok(run("git", ["--git-dir", f.remote, "for-each-ref", "--format=%(refname)"], f.checkout, f.env)), "");
});

test("push refuses an active grafts file even when backup ancestry is clean", (t) => {
  const f = fixture(t);
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const tip = f.git("rev-parse", "refs/projman/backup");
  const head = f.git("rev-parse", "HEAD");
  writeFileSync(join(f.checkout, ".git", "info", "grafts"), `${head}\n`);
  assert.notEqual(f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test").status, 0);
  assert.equal(f.git("rev-parse", "refs/projman/backup"), tip);
  assert.equal(ok(run("git", ["--git-dir", f.remote, "for-each-ref", "--format=%(refname)"], f.checkout, f.env)), "");
});

test("push cannot confuse a verified object ID with an equally named local branch", (t) => {
  const f = fixture(t);
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const verified = f.git("rev-parse", "refs/projman/backup");
  const unrelated = f.git("rev-parse", "HEAD");
  assert.notEqual(verified, unrelated);
  f.git("update-ref", `refs/heads/${verified}`, unrelated);
  const pushed = f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test");
  const remoteRefs = ok(run("git", ["--git-dir", f.remote, "for-each-ref", "--format=%(refname) %(objectname)"], f.checkout, f.env));
  if (pushed.status === 0) {
    assert.equal(remoteRefs, `refs/heads/backup-test ${verified}`, "successful push must publish the verified object, not the similarly named branch");
  } else {
    assert.equal(remoteRefs, "", "a refused ambiguous push must not publish another object");
  }
  assert.equal(f.git("rev-parse", "refs/projman/backup"), verified);
});

test("push refuses a remote with multiple push destinations before publishing anywhere", (t) => {
  const f = fixture(t);
  const secondRemote = join(dirname(f.remote), "second.git");
  ok(run("git", ["init", "--bare", "-q", secondRemote], f.checkout, f.env));
  f.git("remote", "set-url", "--add", "--push", "origin", f.remote);
  f.git("remote", "set-url", "--add", "--push", "origin", secondRemote);
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  assert.notEqual(f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test").status, 0);
  for (const remote of [f.remote, secondRemote]) {
    assert.equal(ok(run("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname)"], f.checkout, f.env)), "", `unexpected publication to ${remote}`);
  }
});

test("push does not publish annotated tags despite inherited followTags", (t) => {
  const f = fixture(t);
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  f.git("tag", "-a", "private-test-tag", "refs/projman/backup", "-m", "test-only tag");
  f.git("config", "push.followTags", "true");
  ok(f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test"));
  const published = ok(run("git", ["--git-dir", f.remote, "for-each-ref", "--format=%(refname)"], f.checkout, f.env));
  assert.equal(published, "refs/heads/backup-test");
});

for (const invalid of ["issues/nested/private.md", "proposals/nested/private.md", "knowledge/private.md"]) {
  test(`checkpoint does not include unmanaged ${invalid}`, (t) => {
    const f = fixture(t);
    const path = join(f.store, invalid);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "test-owned unmanaged content\n");
    const result = f.cli("projman-backup.mjs", "checkpoint");
    if (result.status === 0) {
      assert.ok(!tree(f, "refs/projman/backup").includes(`data/${invalid}`), "unmanaged content must not be backed up");
    } else {
      assert.equal(refs(f).has("refs/projman/backup"), false, "refusal must not update the backup ref");
    }
  });
}

test("checkpoint retains managed direct issues and proposals and scoped knowledge", (t) => {
  const f = fixture(t);
  const issue = createIssue(f);
  const paths = [`issues/${issue.id}.md`, "proposals/example.md", "knowledge/global/guides/example.md"];
  for (const path of paths.slice(1)) {
    mkdirSync(dirname(join(f.store, path)), { recursive: true });
    writeFileSync(join(f.store, path), `fixture ${path}\n`);
  }
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const backedUp = tree(f, "refs/projman/backup");
  for (const path of paths) assert.ok(backedUp.includes(`data/${path}`), `missing managed ${path}`);
});

test("inherited GIT_DIR cannot redirect backup objects or refs into another repository", (t) => {
  const f = fixture(t);
  const other = join(dirname(f.checkout), "other");
  mkdirSync(other);
  ok(run("git", ["init", "-q"], other, f.env));
  writeFileSync(join(other, "other.txt"), "unrelated fixture\n");
  ok(run("git", ["add", "other.txt"], other, f.env));
  ok(run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "other"], other, f.env));
  const gitDir = join(other, ".git");
  const beforeObjects = files(join(gitDir, "objects"));
  const beforeRefs = ok(run("git", ["for-each-ref", "--format=%(refname) %(objectname)"], other, f.env));
  const result = run(process.execPath, [join(f.checkout, "bin", "projman-backup.mjs"), "checkpoint"], f.checkout, { ...f.env, GIT_DIR: gitDir });
  assert.deepEqual(files(join(gitDir, "objects")), beforeObjects, "unrelated repository objects must not change");
  assert.equal(ok(run("git", ["for-each-ref", "--format=%(refname) %(objectname)"], other, f.env)), beforeRefs);
  if (result.status === 0) assert.ok(refs(f).has("refs/projman/backup"), "successful checkpoint must target the configured checkout");
});

test("a symbolic backup ref is refused without changing its target branch", (t) => {
  const f = fixture(t);
  const branch = f.git("symbolic-ref", "HEAD");
  const head = f.git("rev-parse", "HEAD");
  f.git("symbolic-ref", "refs/projman/backup", branch);
  assert.notEqual(f.cli("projman-backup.mjs", "checkpoint").status, 0);
  assert.equal(f.git("rev-parse", branch), head, "checkpoint must not update the branch behind a symbolic backup ref");
  assert.equal(f.git("symbolic-ref", "refs/projman/backup"), branch);
});

test("checkpoint and push refuse a shallow backup history", (t) => {
  const f = fixture(t);
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const first = f.git("rev-parse", "refs/projman/backup");
  const record = join(f.store, "knowledge", "global", "backup-test.md");
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, "# Backup test\n\nChanged.\n");
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const tip = f.git("rev-parse", "refs/projman/backup");
  writeFileSync(join(f.checkout, ".git", "shallow"), `${tip}\n`);
  assert.equal(f.git("rev-list", "--count", tip), "1", "fixture must hide an existing parent");
  assert.notEqual(tip, first);
  assert.notEqual(f.cli("projman-backup.mjs", "checkpoint").status, 0);
  assert.equal(f.git("rev-parse", "refs/projman/backup"), tip);
  assert.notEqual(f.cli("projman-backup.mjs", "push", "--remote", "origin", "--branch", "backup-test").status, 0);
  assert.equal(ok(run("git", ["--git-dir", f.remote, "for-each-ref", "--format=%(refname)"], f.checkout, f.env)), "");
});

test("checkpoint refuses a corrupt worker roster even when its header is valid", (t) => {
  const f = fixture(t);
  ok(f.cli("projman-backup.mjs", "checkpoint"));
  const tip = f.git("rev-parse", "refs/projman/backup");
  const roster = join(f.store, "workers.md");
  const corrupt = "# Workers\nnot a valid worker record\n";
  writeFileSync(roster, corrupt);
  assert.notEqual(f.cli("projman-backup.mjs", "checkpoint").status, 0);
  assert.equal(f.git("rev-parse", "refs/projman/backup"), tip);
  assert.equal(readFileSync(roster, "utf8"), corrupt);
});

test("ordinary source staging ignores the live store and its lock", (t) => {
  const f = fixture(t);
  for (const path of ["data/epoch", "data/workers.md", ".data.projman.lock"]) {
    assert.equal(run("git", ["check-ignore", "-q", path], f.checkout, f.env).status, 0, `${path} must be ignored`);
  }
  f.git("add", "--all");
  const staged = f.git("diff", "--cached", "--name-only");
  assert.ok(!staged.split("\n").some((path) => path.startsWith("data/") || path === ".data.projman.lock"), `live data unexpectedly staged: ${staged}`);
});

test("canonical checkpoint waits for the store lock before mutating the backup ref", async (t) => {
  const f = fixture(t);
  const lock = join(f.checkout, ".data.projman.lock");
  const holder = spawn("flock", ["-x", lock, process.execPath, "-e", "process.stdout.write('locked\\n'); process.stdin.resume()"], {
    cwd: f.checkout, env: f.env, stdio: ["pipe", "pipe", "pipe"],
  });
  const holderExit = once(holder, "exit");
  t.after(() => { holder.stdin.end(); });
  await once(holder.stdout, "data");
  const child = spawn(process.execPath, [join(f.checkout, "bin", "projman-backup.mjs"), "checkpoint"], {
    cwd: f.checkout, env: f.env, stdio: ["ignore", "pipe", "pipe"],
  });
  let exited = false;
  const childExit = once(child, "exit").then((result) => { exited = true; return result; });
  try {
    await delay(300);
    assert.equal(exited, false, "checkpoint must wait while the lock is held");
    assert.equal(refs(f).has("refs/projman/backup"), false, "no mutation is allowed while another process holds the lock");
  } finally {
    holder.stdin.end();
    await holderExit;
    const [status, signal] = await childExit;
    assert.equal(signal, null);
    assert.equal(status, 0, "checkpoint should complete after the lock is released");
  }
  assert.ok(refs(f).has("refs/projman/backup"));
});
