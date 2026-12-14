import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const source = fileURLToPath(new URL("../", import.meta.url));
const nightly = join(source, "scripts/waystation-nightly.mjs");
const destination = "refs/heads/master";

function ok(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trimEnd();
}

function fixture(t) {
  const directory = mkdtempSync("/tmp/opencode/ws-nightly-");
  const children = new Set();
  t.after(async () => {
    try {
      await Promise.all([...children].map(async ({ child, closed }) => {
        // Kill only this fixture's process group, including lock/Git children.
        try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
        await closed;
      }));
    } finally {
      rmSync(directory, { recursive: true, force: true });
      assert.equal(existsSync(directory), false, "nightly fixture must be removed");
    }
  });
  const checkout = join(directory, "checkout with spaces");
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
    GIT_ALLOW_PROTOCOL: "file",
    WAYSTATION_STORE: store,
  };
  for (const path of [env.HOME, env.TMPDIR, env.XDG_RUNTIME_DIR, checkout]) mkdirSync(path, { recursive: true });
  function run(program, args, cwd, overrides, input) {
    const result = spawnSync(program, args, {
      cwd, env: { ...env, ...overrides }, input, encoding: "utf8", timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }
  function start(program, args, stdio) {
    const child = spawn(program, args, { cwd: env.HOME, env, stdio, detached: true });
    const closed = once(child, "close");
    const entry = { child, closed };
    children.add(entry);
    closed.then(() => children.delete(entry), () => children.delete(entry));
    return { child, closed };
  }
  const git = (...args) => ok(run("git", args, checkout));
  const refs = () => ok(run("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname) %(objectname)"], directory));
  const write = (path, text) => writeFileSync(join(checkout, path), text);
  const invoke = (overrides) => run(process.execPath, [nightly], env.HOME, overrides);
  const admin = (...args) => ok(run(process.execPath, [join(source, "bin/waystation.mjs"), ...args], checkout));
  const createIssue = () => JSON.parse(ok(run(process.execPath, [join(source, "bin/waystation-issue.mjs"), "create"],
    checkout, undefined, JSON.stringify({ project: "alpha", type: "task", name: "Nightly fixture issue" }))));
  copyFileSync(join(source, ".gitignore"), join(checkout, ".gitignore"));
  git("init", "-q", "-b", "fixture-source");
  git("config", "user.name", "Waystation Nightly Test");
  git("config", "user.email", "nightly@example.invalid");
  ok(run("git", ["init", "--bare", "-q", remote], directory));
  git("remote", "add", "origin", remote);
  admin("init");
  admin("register", "alpha", checkout);
  write("outside.txt", "committed\n");
  write("data/retired.txt", "remove in the next snapshot\n");
  git("add", "--", ".gitignore", "outside.txt", "data");
  git("commit", "-qm", "fixture baseline");
  return { checkout, remote, write, git, refs, invoke, start, createIssue };
}

function gitState(f) {
  return {
    head: f.git("rev-parse", "HEAD"), index: readFileSync(join(f.checkout, ".git", "index")), refs: f.refs(),
  };
}

test("nightly commits the live data scope to the current branch and pushes only origin/master", (t) => {
  const f = fixture(t);
  const before = f.git("rev-parse", "HEAD");
  f.write("outside.txt", "staged\n");
  f.git("add", "--", "outside.txt");
  f.write("outside.txt", "unstaged\n");
  f.write("untracked.txt", "untracked\n");
  const { id } = f.createIssue();
  mkdirSync(join(f.checkout, "data/operator"));
  f.write("data/operator/notes.md", "ordinary operator content\n");
  rmSync(join(f.checkout, "data/retired.txt"));

  ok(f.invoke());
  const after = f.git("rev-parse", "HEAD");
  assert.equal(f.git("symbolic-ref", "--short", "HEAD"), "fixture-source");
  assert.equal(f.git("rev-parse", "HEAD^"), before);
  assert.equal(f.refs(), `${destination} ${after}`);
  assert.deepEqual(f.git("diff", "--name-status", before, after).split("\n"), [
    "M\tdata/issued-ids.md", `A\tdata/issues/${id}.md`, "A\tdata/operator/notes.md", "D\tdata/retired.txt",
  ]);
  assert.ok(f.git("show", "HEAD:data/issued-ids.md").split("\n").includes(`- ${id}`));
  assert.equal(f.git("show", "HEAD:data/operator/notes.md"), "ordinary operator content");
  assert.equal(f.git("show", "HEAD:outside.txt"), "committed");
  assert.equal(f.git("show", ":outside.txt"), "staged");
  assert.equal(readFileSync(join(f.checkout, "outside.txt"), "utf8"), "unstaged\n");
  assert.equal(readFileSync(join(f.checkout, "untracked.txt"), "utf8"), "untracked\n");

  ok(f.invoke());
  assert.equal(f.git("rev-parse", "HEAD"), after, "unchanged data must not create a commit");
  assert.equal(f.refs(), `${destination} ${after}`);
  assert.equal(f.git("show", ":outside.txt"), "staged");
});

test("a rejected push keeps the data commit and a clean nightly run retries without a new commit", (t) => {
  const f = fixture(t);
  ok(f.invoke());
  const published = f.git("rev-parse", "HEAD");
  assert.equal(f.refs(), `${destination} ${published}`, "even an initially clean run pushes HEAD");

  const hook = join(f.remote, "hooks", "pre-receive");
  const secret = "fixture-private-remote-stderr";
  writeFileSync(hook, `#!/bin/sh\nprintf '%s\\n' '${secret}' >&2\nexit 1\n`);
  chmodSync(hook, 0o700);
  f.write("data/operator.txt", "snapshot after published HEAD\n");
  const rejected = f.invoke();
  assert.notEqual(rejected.status, 0, "a rejected push must fail the job");
  assert.match(rejected.stderr, /\bpush\b/i, "the diagnostic must identify the failed push");
  assert.ok(!`${rejected.stdout}\n${rejected.stderr}`.includes(secret), "do not disclose remote stderr");
  const next = f.git("rev-parse", "HEAD");
  assert.equal(f.git("rev-parse", "HEAD^"), published);
  assert.equal(f.git("show", "HEAD:data/operator.txt"), "snapshot after published HEAD");
  assert.equal(f.refs(), `${destination} ${published}`);

  rmSync(hook);
  ok(f.invoke());
  assert.equal(f.git("rev-parse", "HEAD"), next);
  assert.equal(f.refs(), `${destination} ${next}`);
});

test("nightly waits for a store writer to finish before committing its records", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const before = f.git("rev-parse", "HEAD");
  const ledgerPath = join(f.checkout, "data/issued-ids.md");
  const originalLedger = readFileSync(ledgerPath);
  const { id } = f.createIssue();
  const issuePath = join(f.checkout, "data/issues", `${id}.md`);
  const completeIssue = readFileSync(issuePath);
  const completeLedger = readFileSync(ledgerPath);
  rmSync(issuePath);
  writeFileSync(ledgerPath, originalLedger);
  const lock = join(f.checkout, ".data.waystation.lock");
  const holder = f.start("flock", ["-x", lock, process.execPath, "-e",
    "process.stdout.write('locked\\n'); process.stdin.resume()",
  ], ["pipe", "pipe", "pipe"]);
  const ready = await Promise.race([
    once(holder.child.stdout, "data").then(([chunk]) => chunk.toString()),
    holder.closed.then(([status]) => `lock holder exited with ${status}`),
  ]);
  assert.equal(ready, "locked\n");

  // Model a store writer that has only updated the reservation so far.
  writeFileSync(ledgerPath, completeLedger);
  const job = f.start(process.execPath, [nightly], ["ignore", "pipe", "pipe"]);
  let output = "";
  for (const stream of [job.child.stdout, job.child.stderr]) {
    stream.on("data", (chunk) => { output += chunk; });
  }
  const whileLocked = await Promise.race([
    job.closed.then(([status]) => `job exited with ${status}:\n${output}`),
    delay(350, "waiting"),
  ]);
  assert.equal(whileLocked, "waiting");
  assert.equal(f.git("rev-parse", "HEAD"), before);
  assert.equal(f.refs(), "", "a partial write must not be published");
  writeFileSync(issuePath, completeIssue);
  holder.child.stdin.end();
  assert.deepEqual(await holder.closed, [0, null]);
  assert.deepEqual(await job.closed, [0, null], output);

  assert.equal(f.git("show", "HEAD:data/issued-ids.md"), completeLedger.toString().trimEnd());
  assert.equal(f.git("show", `HEAD:data/issues/${id}.md`), completeIssue.toString().trimEnd());
  assert.equal(f.refs(), `${destination} ${f.git("rev-parse", "HEAD")}`);
});

test("nightly commits the linked dashboard edition but not a bundle left by an interrupted publication", (t) => {
  const f = fixture(t);
  const epoch = readFileSync(join(f.checkout, "data/epoch"), "utf8").trimEnd().split("\n").at(-1);
  const linkedId = "00000000-0000-4000-8000-000000000002";
  const orphanId = "00000000-0000-4000-8000-000000000003";
  const lineage = "a".repeat(64);
  const durable = "data/dashboard";
  const journal = ".data.dashboard/publication.json";
  const head = `${durable}/head-${lineage}.json`;
  const linkedPath = `${durable}/edition-${linkedId}.json`;
  const orphanPath = `${durable}/edition-${orphanId}.json`;
  const linked = {
    id: linkedId, runId: "00000000-0000-4000-8000-000000000004", publishedAt: 1000,
    previousEditionId: null, scope: { project: null, projects: [] },
  };
  const orphan = {
    ...linked, id: orphanId, runId: "00000000-0000-4000-8000-000000000005",
    publishedAt: 2000, previousEditionId: linkedId,
  };
  const writeJson = (path, value) =>
    writeFileSync(join(f.checkout, path), JSON.stringify(value), { mode: 0o600 });

  mkdirSync(join(f.checkout, durable), { mode: 0o700 });
  mkdirSync(join(f.checkout, ".data.dashboard"), { mode: 0o700 });
  writeJson(`${durable}/tracking.json`, { version: 1, epoch, trackEvidence: true });
  writeJson(linkedPath, { lineage, edition: linked });
  writeJson(head, { id: linkedId, runId: linked.runId, publishedAt: linked.publishedAt, key: "b".repeat(64) });
  // Model process death after the bundle was written but before switching the
  // durable head. Recovery must happen before Git stages the store.
  writeJson(journal, { version: 1, epoch, lineage, id: orphanId, prior: linkedId });
  writeJson(orphanPath, { lineage, edition: orphan });

  ok(f.invoke());
  assert.equal(f.git("show", `HEAD:${head}`), readFileSync(join(f.checkout, head), "utf8"));
  assert.deepEqual(JSON.parse(f.git("show", `HEAD:${linkedPath}`)), { lineage, edition: linked });
  assert.equal(f.git("ls-tree", "-r", "--name-only", "HEAD", "--", orphanPath), "");
  assert.equal(f.git("ls-files", "--", orphanPath), "");
  assert.equal(existsSync(join(f.checkout, orphanPath)), false);
  assert.equal(existsSync(join(f.checkout, journal)), false);
  assert.equal(f.refs(), `${destination} ${f.git("rev-parse", "HEAD")}`);
});

for (const [label, corrupt] of [
  ["missing store epoch", (f) => rmSync(join(f.checkout, "data/epoch"))],
  ["missing issued-ID ledger", (f) => rmSync(join(f.checkout, "data/issued-ids.md"))],
  ["corrupt worker roster", (f) => f.write("data/workers.md", "# Workers\nnot a valid worker record\n")],
  ["rolled-back reservation", (f) => {
    const ledgerPath = join(f.checkout, "data/issued-ids.md");
    const before = readFileSync(ledgerPath);
    const { id } = f.createIssue();
    f.git("add", "--", "data");
    f.git("commit", "-qm", "Reserve an issue ID in history");
    assert.ok(f.git("show", "HEAD:data/issued-ids.md").split("\n").includes(`- ${id}`));
    // The live records agree again, so only committed history reveals this rollback.
    rmSync(join(f.checkout, "data/issues", `${id}.md`));
    writeFileSync(ledgerPath, before);
  }],
]) {
  test(`nightly rejects ${label} before staging or publishing`, (t) => {
    const f = fixture(t);
    corrupt(f);
    f.write("outside.txt", "keep this staged\n");
    f.git("add", "--", "outside.txt");
    f.write("data/pending.txt", "must not stage\n");
    const before = gitState(f);

    const rejected = f.invoke();
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /doctor|metadata|ledger|reservation|roster|validat/i);
    assert.deepEqual(gitState(f), before);
  });
}

test("nightly rejects an ignored allocated issue even when its ledger is eligible for Git", (t) => {
  const f = fixture(t);
  const { id } = f.createIssue();
  const issuePath = `data/issues/${id}.md`;
  f.write(".git/info/exclude", `/${issuePath}\n`);
  assert.equal(f.git("check-ignore", "--", issuePath), issuePath);
  assert.equal(f.git("ls-files", "--error-unmatch", "--", "data/issued-ids.md"), "data/issued-ids.md");
  assert.ok(readFileSync(join(f.checkout, "data/issued-ids.md"), "utf8").split("\n").includes(`- ${id}`));
  const before = gitState(f);

  const rejected = f.invoke();
  assert.notEqual(rejected.status, 0, "nightly must not publish a reservation without its issue record");
  assert.deepEqual(gitState(f), before);
});

test("nightly refuses explicit service mode without locking or recovering the local store", (t) => {
  const f = fixture(t);
  const storeLock = join(f.checkout, ".data.waystation.lock");
  const dashboardLock = join(f.checkout, ".data.dashboard.lock");
  // Initialization is complete and no process owns the fixture lock.
  rmSync(storeLock);
  const journal = ".data.waystation-journal";
  const pending = "fixture journal that must not be opened in service mode\n";
  f.write(journal, pending);
  f.write("data/pending.txt", "must not stage\n");
  const before = gitState(f);

  const rejected = f.invoke({ WAYSTATION_MODE: "service" });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /service mode|WAYSTATION_MODE/i);
  assert.equal(existsSync(storeLock), false);
  assert.equal(existsSync(dashboardLock), false);
  assert.equal(readFileSync(join(f.checkout, journal), "utf8"), pending);
  assert.deepEqual(gitState(f), before);
});

test("nightly reports a failed dashboard recovery without exposing journal evidence", (t) => {
  const f = fixture(t);
  const local = join(f.checkout, ".data.dashboard");
  mkdirSync(local, { mode: 0o700 });
  const journalPath = join(local, "publication.json");
  const secret = "s3cr3t!";
  // Invalid JSON makes the underlying parser exception quote the input.
  writeFileSync(journalPath, secret, { mode: 0o600 });
  f.write("data/pending.txt", "must not stage\n");
  const before = gitState(f);

  const rejected = f.invoke();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /dashboard.*(?:recover|publication)|recover.*dashboard/i);
  const output = `${rejected.stdout}\n${rejected.stderr}`;
  assert.ok(!output.includes(secret), "do not disclose journal contents");
  assert.doesNotMatch(output, /SyntaxError|Unexpected token/i, "do not emit the underlying parser exception");
  assert.equal(readFileSync(journalPath, "utf8"), secret);
  assert.deepEqual(gitState(f), before);
});

test("ordinary Git staging includes the store but excludes its control files", (t) => {
  const f = fixture(t);
  f.write("data/ordinary.txt", "tracked store content\n");
  f.write(".data.waystation.lock", "");
  f.write(".data.waystation-journal", "fixture journal\n");
  f.git("add", "--all");
  assert.equal(f.git("diff", "--cached", "--name-only"), "data/ordinary.txt");
});

test("retirement removes the backup entrypoint and does not add a nightly npm command", () => {
  const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(source, "package-lock.json"), "utf8"));
  assert.equal(Object.hasOwn(pkg.bin, "waystation-backup"), false, "the retired npm shim must be removed");
  assert.equal(Object.hasOwn(lock.packages[""].bin, "waystation-backup"), false);
  assert.equal(Object.hasOwn(pkg.bin, "waystation-nightly"), false, "nightly is a scheduled script, not a public CLI");
  assert.equal(existsSync(join(source, "bin/waystation-backup.mjs")), false);
});
