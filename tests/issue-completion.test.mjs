import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin/waystation-issue.mjs");
const admin = join(root, "bin/waystation.mjs");

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "waystation-completion-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const env = { ...process.env, WAYSTATION_STORE: store };
  delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.WAYSTATION_TEST_PAUSE_AT;
  const setup = (command, args) => {
    const result = spawnSync(command, args, { cwd: directory, env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  };
  setup(process.execPath, [admin, "init"]);
  for (const slug of ["alpha", "beta"]) {
    const repo = join(directory, slug);
    mkdirSync(repo);
    setup("git", ["init", "-q", repo]);
    setup(process.execPath, [admin, "register", slug, repo]);
  }
  return { directory, store, env };
}

function invoke(f, operation, request, options = {}) {
  const result = spawnSync(process.execPath, [cli, operation], {
    cwd: f.directory, env: f.env, input: JSON.stringify(request), encoding: "utf8",
    timeout: 120000, maxBuffer: 32 * 1024 * 1024, ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
  return result;
}
function success(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function refused(result) {
  assert.notEqual(result.status, 0, "operation unexpectedly succeeded");
  assert.match(result.stderr, /conflict|stale|revision|claim|invalid|changed|preview|token/i);
}
const create = (f, fields = {}) => success(invoke(f, "create", { project: "alpha", type: "task", name: "Example", ...fields }));
const get = (f, id) => success(invoke(f, "get", { id }));
const patch = (f, issue, changes) => success(invoke(f, "patch", { id: issue.id, revision: issue.revision, changes }));
const preview = (f, id) => success(invoke(f, "transfer-preview", { id, destination: "beta" }));
const confirm = (f, id, token) => invoke(f, "transfer-confirm", { id, destination: "beta", token });
const releaseRequest = (id, session, claim) => ({ id, session, epoch: claim.epoch, generation: claim.generation });
const takeoverRequest = (id, session, claim) => ({ id, session, previousSession: claim.session, epoch: claim.epoch, generation: claim.generation });

 test("release and takeover fence caller, exact epoch and generation, including same-session reacquisition", (t) => {
  const f = fixture(t);
  const issue = create(f);
  const first = success(invoke(f, "claim-if-ready", { id: issue.id, session: "one" }));
  const staleEpoch = "00000000-0000-4000-8000-000000000000";
  for (const request of [
    releaseRequest(issue.id, "other", first.claim),
    { ...releaseRequest(issue.id, "one", first.claim), epoch: staleEpoch },
    { ...releaseRequest(issue.id, "one", first.claim), generation: first.claim.generation + 1 },
  ]) refused(invoke(f, "release", request));
  for (const request of [
    { ...takeoverRequest(issue.id, "two", first.claim), previousSession: "other" },
    { ...takeoverRequest(issue.id, "two", first.claim), epoch: staleEpoch },
    { ...takeoverRequest(issue.id, "two", first.claim), generation: first.claim.generation + 1 },
  ]) refused(invoke(f, "takeover", request));
  assert.deepEqual(get(f, issue.id), first);
  const taken = success(invoke(f, "takeover", takeoverRequest(issue.id, "two", first.claim)));
  assert.equal(taken.claim.session, "two");
  assert.equal(taken.claim.generation, first.claim.generation + 1);
  assert.equal(taken.claim.epoch, first.claim.epoch);
  refused(invoke(f, "release", releaseRequest(issue.id, "one", first.claim)));
  assert.deepEqual(get(f, issue.id), taken);
  const released = success(invoke(f, "release", releaseRequest(issue.id, "two", taken.claim)));
  assert.equal(released.status, "open");
  assert.equal(released.claim, null);
  assert.equal(released.claim_generation, taken.claim.generation);
  const again = success(invoke(f, "claim-if-ready", { id: issue.id, session: "two" }));
  assert.equal(again.claim.generation, taken.claim.generation + 1);
  refused(invoke(f, "release", releaseRequest(issue.id, "two", taken.claim)));
  refused(invoke(f, "takeover", takeoverRequest(issue.id, "one", taken.claim)));
  assert.deepEqual(get(f, issue.id), again);
});

function tree(f) {
  const outside = create(f, { name: "Outside" });
  const rootIssue = create(f, { parent: outside.id, name: "Transfer root", blocked_by: [outside.id] });
  const child = create(f, { parent: rootIssue.id, name: "Child" });
  const grandchild = create(f, { parent: child.id, name: "Grandchild", blocked_by: [outside.id] });
  return { outside, rootIssue, child, grandchild };
}

test("transfer preview and confirmation preserve identities, internal parents and cross-project blockers", (t) => {
  const f = fixture(t);
  const { outside, rootIssue, child, grandchild } = tree(f);
  const before = preview(f, rootIssue.id);
  const ids = [rootIssue.id, child.id, grandchild.id].sort();
  assert.equal(before.source, "alpha");
  assert.equal(before.destination, "beta");
  assert.deepEqual(before.ids, ids);
  assert.ok(before.token);
  const result = success(confirm(f, rootIssue.id, before.token));
  assert.equal(result.source, "alpha");
  assert.equal(result.destination, "beta");
  assert.deepEqual(result.ids, ids);
  for (const original of [rootIssue, child, grandchild]) {
    const moved = get(f, original.id);
    assert.equal(moved.id, original.id);
    assert.equal(moved.project, "beta");
    assert.equal(moved.parent, original.id === rootIssue.id ? null : original.parent);
    assert.deepEqual(moved.blocked_by, original.blocked_by);
  }
  assert.deepEqual(get(f, outside.id), outside);
});

for (const change of ["revision", "membership-add", "membership-remove", "root-parent", "destination-registration"]) {
  test(`transfer confirmation atomically rejects changed ${change}`, (t) => {
    const f = fixture(t);
    const { rootIssue, child, grandchild } = tree(f);
    const token = preview(f, rootIssue.id).token;
    if (change === "revision") patch(f, grandchild, { name: "Edited" });
    if (change === "membership-add") create(f, { parent: child.id });
    if (change === "membership-remove") patch(f, child, { parent: null });
    if (change === "root-parent") patch(f, rootIssue, { parent: null });
    if (change === "destination-registration") {
      const registration = join(f.store, "projects", "beta.md");
      const text = readFileSync(registration, "utf8");
      writeFileSync(registration, text.replace(JSON.stringify(join(f.directory, "beta", ".git")), JSON.stringify(join(f.directory, "new-destination"))));
      assert.notEqual(readFileSync(registration, "utf8"), text);
    }
    const ids = [rootIssue.id, child.id, grandchild.id];
    const before = ids.map((id) => get(f, id));
    refused(confirm(f, rootIssue.id, token));
    assert.deepEqual(ids.map((id) => get(f, id)), before);
  });
}

test("interrupted subtree transfer is recovered before a reader sees any member", { timeout: 30000 }, async (t) => {
  const f = fixture(t);
  const { rootIssue, child, grandchild } = tree(f);
  const token = preview(f, rootIssue.id).token;
  const childProcess = spawn(process.execPath, [cli, "transfer-confirm"], {
    cwd: f.directory, env: { ...f.env, WAYSTATION_TEST_PAUSE_AT: "transfer-after-first-write" }, stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => childProcess.kill("SIGKILL"));
  let stderr = "";
  const exit = new Promise((resolveExit, reject) => {
    childProcess.on("error", reject);
    childProcess.on("close", (status, signal) => resolveExit({ status, signal }));
  });
  const paused = new Promise((resolvePause) => childProcess.stderr.on("data", (data) => {
    stderr += data;
    if (stderr.includes("WAYSTATION_TEST_PAUSED transfer-after-first-write\n")) resolvePause();
  }));
  childProcess.stdin.end(JSON.stringify({ id: rootIssue.id, destination: "beta", token }));
  const controller = new AbortController();
  try {
    await Promise.race([paused, exit.then(() => { throw new Error(`transfer exited before pause: ${stderr}`); }),
      delay(10000, undefined, { signal: controller.signal }).then(() => { throw new Error("transfer did not pause"); })]);
  } finally { controller.abort(); }
  childProcess.kill("SIGKILL");
  assert.equal((await exit).signal, "SIGKILL");
  const recovered = [rootIssue, child, grandchild].map(({ id }) => get(f, id));
  assert.deepEqual(recovered.map((issue) => issue.project), ["beta", "beta", "beta"]);
  assert.deepEqual(recovered.map((issue) => issue.parent), [null, rootIssue.id, child.id]);
});

// Build the complete namespace without invoking create 46,656 times. Each
// hard link is a valid legacy issue whose ID is derived from its filename.
test("full root namespace fails with exhaustion instead of retrying forever", { timeout: 180000 }, (t) => {
  const f = fixture(t);
  const issues = join(f.store, "issues");
  mkdirSync(issues);
  const first = join(issues, "alpha-000.md");
  const metadata = { project: "alpha", type: "task", name: "Reserved", parent: null, blocked_by: [], priority: null,
    status: "closed", claim: null, claim_generation: 0, description_bytes: 0, notes_bytes: 0 };
  writeFileSync(first, `---\n${JSON.stringify(metadata)}\n---\n\n<!-- waystation:notes -->\n`);
  const ids = Array.from({ length: 36 ** 3 }, (_, i) => `alpha-${i.toString(36).padStart(3, "0")}`);
  for (const id of ids.slice(1)) linkSync(first, join(issues, `${id}.md`));
  const ledger = `# Issued IDs\n${ids.map((id) => `- ${id}\n`).join("")}`;
  writeFileSync(join(f.store, "issued-ids.md"), ledger);
  const result = invoke(f, "create", { project: "alpha", type: "task", name: "Cannot allocate" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /exhaust/i);
  assert.equal(readFileSync(join(f.store, "issued-ids.md"), "utf8"), ledger);
});
