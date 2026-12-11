import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { sessionOperation } from "../src/refresh.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
const issueCli = join(root, "bin", "waystation-issue.mjs");
const knowledgeCli = join(root, "bin", "waystation-knowledge.mjs");

function fixture(t, { storeInCheckout = false } = {}) {
  const directory = mkdtempSync("/tmp/opencode/waystation-refresh-missing-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repo = join(directory, "repo");
  const store = storeInCheckout ? join(repo, "data") : join(directory, "store");
  mkdirSync(repo);
  const previous = process.env.WAYSTATION_STORE;
  process.env.WAYSTATION_STORE = store;
  t.after(() => {
    if (previous === undefined) delete process.env.WAYSTATION_STORE;
    else process.env.WAYSTATION_STORE = previous;
  });
  const env = { ...process.env, WAYSTATION_STORE: store };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.WAYSTATION_TEST_PAUSE_AT;
  function command(program, args, input) {
    const result = spawnSync(program, args, {
      cwd: directory, env, input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  command("git", ["init", "-q", repo]);
  command(process.execPath, [admin, "init"]);
  command(process.execPath, [admin, "register", "alpha", repo]);
  const issue = (operation, input) => JSON.parse(command(process.execPath, [issueCli, operation], input));
  const knowledge = (operation, input) => JSON.parse(command(process.execPath, [knowledgeCli, operation], input));
  const refresh = (input, location = repo) => sessionOperation(location, "session-a", "refresh", input);
  return { directory, store, repo, command, issue, knowledge, refresh };
}

function create(f, name, project = "alpha") {
  return f.issue("create", { project, type: "task", name });
}

function registerBeta(f) {
  const repo = join(f.directory, "beta");
  mkdirSync(repo);
  f.command("git", ["init", "-q", repo]);
  f.command(process.execPath, [admin, "register", "beta", repo]);
}

test("session observation creation and explicit refresh preserve status without adding work", (t) => {
  const f = fixture(t);
  const ready = create(f, "Ordinary ready work");
  const observation = sessionOperation(f.repo, "session-a", "create", {
    type: "task", name: "Observed retry behavior", status: "observation",
  });
  assert.equal(observation.status, "observation");

  const fetched = sessionOperation(f.repo, "session-a", "get", { id: observation.id });
  assert.equal(fetched.status, "observation");
  const found = sessionOperation(f.repo, "session-a", "find", { query: "Observed retry behavior" });
  assert.equal(found.issues.find((item) => item.id === observation.id)?.status, "observation");

  const result = f.refresh({ issueIds: [observation.id] });
  assert.equal(result.issues.find((item) => item.id === observation.id)?.status, "observation");
  assert.deepEqual(result.missing.issueIds, []);
  assert.ok(result.work.ready.some((item) => item.id === ready.id));
  assert.ok(![...result.work.ready, ...result.work.inProgress].some((item) => item.id === observation.id));
});

test("refresh retains current work and existing knowledge when another session removes knowledge", (t) => {
  const f = fixture(t);
  const ready = create(f, "Current ready work");
  const tracked = create(f, "Existing selected issue");
  const keep = f.knowledge("add", { session: "session-a", scope: "alpha", path: "keep.md", content: "Current knowledge" });
  const removed = f.knowledge("add", { session: "session-a", scope: "alpha", path: "old.md", content: "Old knowledge" });
  const before = f.refresh({ issueIds: [tracked.id], knowledgePaths: [keep.path, removed.path] });
  assert.ok(before.knowledge.some((item) => item.path === removed.path));
  f.knowledge("remove", { session: "session-b", scope: "alpha", path: removed.path, revision: removed.revision });

  const result = f.refresh({ issueIds: [tracked.id], knowledgePaths: [removed.path, keep.path] });
  assert.equal(result.work.project, "alpha");
  assert.ok(result.work.ready.some((item) => item.id === ready.id));
  assert.ok(result.issues.some((item) => item.id === tracked.id && item.revision === tracked.revision));
  assert.ok(result.knowledge.some((item) => item.path === keep.path && item.content === "Current knowledge"));
  assert.deepEqual(result.missing.issueIds, []);
  assert.deepEqual(result.missing.knowledgePaths, [removed.path]);
});

test("refresh returns existing selections and marks an absent valid issue explicitly", (t) => {
  const f = fixture(t);
  const ready = create(f, "Ready alongside missing issue");
  const tracked = create(f, "Existing issue");
  const guide = f.knowledge("add", { session: "session-b", scope: "alpha", path: "guide.md", content: "Current guide" });
  // This valid ID was not reserved. Removing an issued issue file would instead
  // corrupt the reservation ledger and must not be treated as ordinary absence.
  const absent = ["alpha-000", "alpha-001", "alpha-002"].find((id) => ![ready.id, tracked.id].includes(id));
  const result = f.refresh({ issueIds: [absent, tracked.id], knowledgePaths: [guide.path] });
  assert.ok(result.work.ready.some((item) => item.id === ready.id));
  assert.ok(result.issues.some((item) => item.id === tracked.id && item.revision === tracked.revision));
  assert.ok(result.knowledge.some((item) => item.path === guide.path && item.content === "Current guide"));
  assert.deepEqual(result.missing.issueIds, [absent]);
  assert.deepEqual(result.missing.knowledgePaths, []);
});

test("renamed knowledge is missing at its old address and readable at its new address", (t) => {
  const f = fixture(t);
  const ready = create(f, "Ready after rename");
  const old = f.knowledge("add", { session: "session-a", scope: "alpha", path: "before.md", content: "Renamed guide" });
  const oldFile = join(f.store, "knowledge", "alpha", old.path);
  // Simulate another session's idle filesystem rename of a plain Markdown file.
  writeFileSync(oldFile, "Renamed guide");
  renameSync(oldFile, join(f.store, "knowledge", "alpha", "after.md"));
  const result = f.refresh({ knowledgePaths: ["before.md", "after.md"] });
  assert.ok(result.work.ready.some((item) => item.id === ready.id));
  assert.ok(result.knowledge.some((item) => item.path === "after.md" && item.content === "Renamed guide"));
  assert.deepEqual(result.missing.issueIds, []);
  assert.deepEqual(result.missing.knowledgePaths, ["before.md"]);
});

test("refresh refuses unsafe paths, other projects and unregistered locations", (t) => {
  const f = fixture(t);
  const other = join(f.directory, "other");
  const unregistered = join(f.directory, "unregistered");
  mkdirSync(other);
  mkdirSync(unregistered);
  f.command("git", ["init", "-q", other]);
  f.command("git", ["init", "-q", unregistered]);
  f.command(process.execPath, [admin, "register", "beta", other]);
  const secretIssue = create(f, "Other project secret", "beta");
  const outside = join(f.directory, "outside.md");
  writeFileSync(outside, "Outside secret");
  mkdirSync(join(f.store, "knowledge", "alpha"), { recursive: true });
  symlinkSync(outside, join(f.store, "knowledge", "alpha", "link.md"));
  for (const input of [
    { knowledgePaths: ["../outside.md"] },
    { knowledgePaths: [outside] },
    { knowledgePaths: ["link.md"] },
    { issueIds: ["../invalid"] },
    { issueIds: [secretIssue.id] },
  ]) {
    assert.throws(() => f.refresh(input), (error) => {
      assert.doesNotMatch(error.message, /Outside secret|Other project secret/);
      return true;
    });
  }
  assert.throws(() => f.refresh({}, unregistered), /not registered/i);
});

test("corrupt knowledge and a missing issued issue file fail safely", (t) => {
  const f = fixture(t);
  const issued = create(f, "Issued issue");
  mkdirSync(join(f.store, "knowledge", "alpha"), { recursive: true });
  writeFileSync(join(f.store, "knowledge", "alpha", "corrupt.md"), Buffer.from([0xff]));
  assert.throws(() => f.refresh({ issueIds: [issued.id], knowledgePaths: ["corrupt.md"] }), /invalid|encoding/i);
  rmSync(join(f.store, "issues", `${issued.id}.md`));
  assert.throws(() => f.refresh({ issueIds: [issued.id] }), /ledger|recovery|missing/i);
});

test("explicit references read another project's blocker and global and project knowledge without widening work", (t) => {
  const f = fixture(t);
  registerBeta(f);
  const blocker = create(f, "Beta blocker", "beta");
  const blocked = f.issue("create", {
    project: "alpha", type: "task", name: "Alpha blocked work", blocked_by: [blocker.id],
  });
  const ready = create(f, "Alpha ready work");
  const betaGuide = f.knowledge("add", {
    session: "session-b", scope: "beta", path: "guide.md", content: "Beta guide",
  });
  const globalGuide = f.knowledge("add", {
    session: "session-b", scope: "global", path: "guide.md", content: "Global guide",
  });
  const result = f.refresh({
    issueRefs: [{ project: "beta", id: blocker.id }],
    knowledgeRefs: [{ scope: "beta", path: betaGuide.path }, { scope: "global", path: globalGuide.path }],
  });
  assert.equal(result.work.project, "alpha");
  assert.ok(result.work.ready.some((item) => item.id === ready.id));
  assert.ok(!result.work.ready.some((item) => item.id === blocked.id), "unresolved beta blocker prevents readiness");
  assert.ok([...result.work.ready, ...result.work.inProgress].every((item) => item.project === "alpha"));
  assert.ok(result.issues.some((item) => item.project === "beta" && item.id === blocker.id && item.revision === blocker.revision));
  assert.ok(result.knowledge.some((item) => item.scope === "beta" && item.path === "guide.md" && item.content === "Beta guide"));
  assert.ok(result.knowledge.some((item) => item.scope === "global" && item.path === "guide.md" && item.content === "Global guide"));
  assert.throws(() => f.refresh({ issueIds: [blocker.id] }), /scope|project|outside/i);
  assert.throws(() => sessionOperation(f.repo, "session-a", "patch", {
    id: blocker.id, revision: blocker.revision, changes: { notes: "Forbidden cross-project write" },
  }), /scope|project|outside/i);
});

test("explicit missing references retain their project and scope alongside found results", (t) => {
  const f = fixture(t);
  registerBeta(f);
  const ready = create(f, "Alpha work remains available");
  const existing = create(f, "Existing beta issue", "beta");
  const guide = f.knowledge("add", {
    session: "session-b", scope: "beta", path: "exists.md", content: "Existing beta guide",
  });
  const absent = ["beta-000", "beta-001"].find((id) => id !== existing.id);
  const missingIssue = { project: "beta", id: absent };
  const missingBeta = { scope: "beta", path: "missing.md" };
  const missingGlobal = { scope: "global", path: "missing.md" };
  const result = f.refresh({
    issueRefs: [missingIssue, { project: "beta", id: existing.id }],
    knowledgeRefs: [missingBeta, { scope: "beta", path: guide.path }, missingGlobal],
  });
  assert.ok(result.work.ready.some((item) => item.id === ready.id));
  assert.ok(result.issues.some((item) => item.id === existing.id && item.project === "beta"));
  assert.ok(result.knowledge.some((item) => item.scope === "beta" && item.content === "Existing beta guide"));
  assert.deepEqual(result.missing.issueRefs, [missingIssue]);
  assert.deepEqual(result.missing.knowledgeRefs, [missingBeta, missingGlobal]);
});

test("explicit references reject mismatched owners, unregistered scopes and unsafe paths", (t) => {
  const f = fixture(t);
  registerBeta(f);
  const foreign = create(f, "Private beta issue", "beta");
  const outside = join(f.directory, "outside.md");
  writeFileSync(outside, "Private outside content");
  mkdirSync(join(f.store, "knowledge", "beta"), { recursive: true });
  symlinkSync(outside, join(f.store, "knowledge", "beta", "link.md"));
  for (const input of [
    { issueRefs: [{ project: "alpha", id: foreign.id }] },
    { issueRefs: [{ project: "unknown", id: foreign.id }] },
    { issueRefs: [{ project: "beta", id: "../invalid" }] },
    { knowledgeRefs: [{ scope: "unknown", path: "guide.md" }] },
    { knowledgeRefs: [{ scope: "beta", path: "../outside.md" }] },
    { knowledgeRefs: [{ scope: "beta", path: outside }] },
    { knowledgeRefs: [{ scope: "beta", path: "link.md" }] },
  ]) {
    assert.throws(() => f.refresh(input), (error) => {
      assert.doesNotMatch(error.message, /Private beta issue|Private outside content/);
      return true;
    });
  }
});

test("refresh treats a lost issue record as a ledger hole, and git checkout restores it", (t) => {
  const f = fixture(t, { storeInCheckout: true });
  function run(program, args) {
    const result = spawnSync(program, args, {
      cwd: f.repo, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `git fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  const git = (...args) => run("git", args);
  const cli = (name, ...args) => run(process.execPath, [join(root, "bin", `waystation-${name}.mjs`), ...args]);
  git("config", "user.name", "Restore Test");
  git("config", "user.email", "restore@example.invalid");
  writeFileSync(join(f.repo, "tracked.txt"), "fixture\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "fixture");
  const survivor = create(f, "Surviving work");
  const reserved = create(f, "Reserved only");
  const guide = f.knowledge("add", {
    session: "session-a", scope: "alpha", path: "guide.md", content: "Surviving knowledge",
  });
  cli("backup", "checkpoint");
  rmSync(join(f.store, "issues", `${reserved.id}.md`));
  // A hole in the ledger is a hard error, not an availability category.
  assert.throws(() => f.refresh({ issueIds: [reserved.id, survivor.id] }), /ledger|missing|recover|invalid/i);
  // Restore is plain git: the checkpointed record is ordinary committed content.
  git("checkout", "HEAD", "--", `data/issues/${reserved.id}.md`);
  const absent = ["alpha-000", "alpha-001", "alpha-002"].find((id) => ![survivor.id, reserved.id].includes(id));
  const result = f.refresh({ issueIds: [reserved.id, absent, survivor.id], knowledgePaths: [guide.path] });
  assert.ok(result.work.ready.some((item) => item.id === survivor.id));
  assert.ok(result.issues.some((item) => item.id === survivor.id));
  assert.ok(result.issues.some((item) => item.id === reserved.id));
  assert.ok(result.knowledge.some((item) => item.path === guide.path && item.content === "Surviving knowledge"));
  assert.ok(result.missing.issueIds.includes(absent));
  assert.ok(!result.missing.issueIds.includes(reserved.id), "a restored record is an ordinary issue again");

  // The ledger hole guard still fails closed on fresh tampering.
  const ledger = join(f.store, "issued-ids.md");
  writeFileSync(ledger, `${readFileSync(ledger, "utf8")}- alpha-zzz\n`);
  assert.throws(() => f.refresh({ issueIds: [reserved.id, survivor.id] }), /ledger|missing|recover|invalid/i);
});
