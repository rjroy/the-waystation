import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
// This CLI is an operator-controlled service fixture, not a host authentication test.
// Its session field simulates the actual calling session; assign simulates the dispatcher.
const cli = join(root, "bin", "waystation-knowledge.mjs");
const cliExists = existsSync(cli);
const skip = !cliExists && "knowledge fixture CLI not implemented";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "waystation-knowledge-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const env = { ...process.env, WAYSTATION_STORE: store };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  function setup(command, args) {
    const result = spawnSync(command, args, { cwd: directory, env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture setup failed: ${result.stderr}`);
  }
  setup("git", ["init", "-q", repo]);
  setup(process.execPath, [admin, "init"]);
  setup(process.execPath, [admin, "register", "alpha", repo]);
  return { directory, store, env };
}

function invoke(f, operation, request) {
  const result = spawnSync(process.execPath, [cli, operation], {
    cwd: f.directory, env: f.env, input: JSON.stringify(request), encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
  return result;
}

function ok(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

function refused(result) {
  assert.notEqual(result.status, 0, "operation unexpectedly succeeded");
  assert.match(`${result.stdout}\n${result.stderr}`, /invalid|scope|conflict|stale|revision|assign|author|review|worker|curator|permission|denied|exist/i);
}

const ordinary = "session-project";
const curator = "session-curator";
const reviewer = "session-reviewer";
const item = { scope: "alpha", path: "guide/facts.md" };
const get = (f, address = item) => ok(invoke(f, "get", { session: ordinary, ...address }));
const add = (f, content, address = item) => ok(invoke(f, "add", { session: ordinary, ...address, content }));
const assign = (f, proposal, role, session) =>
  ok(invoke(f, "assign", { proposal, role, session }));
const edit = (f, proposal, assignment, changes) => ok(invoke(f, "proposal-edit", {
  session: curator, proposal, generation: assignment.generation,
  revision: assignment.revision, changes,
}));
const decision = (f, operation, proposal, assignment, session = reviewer, extra = {}) =>
  invoke(f, operation, {
    session, proposal, generation: assignment.generation, revision: assignment.revision, ...extra,
  });

test("import persists a pending proposal without publishing knowledge", (t) => {
  const f = fixture(t);
  const original = "An original import for review.\n";
  let imported;
  if (cliExists) imported = ok(invoke(f, "import", { session: ordinary, project: "alpha", data: original }));
  const proposals = join(f.store, "proposals");
  assert.ok(existsSync(proposals), "import must persist a pending proposal (fixture CLI absent or import failed)");
  assert.ok(imported?.id, "import must return the pending proposal ID");
  const path = join(proposals, `${imported.id}.md`);
  assert.ok(existsSync(path), "returned proposal ID must name a durable proposal");
  const bytes = readFileSync(path, "utf8");
  assert.ok(bytes.includes(original.trim()), "proposal must preserve the original import");
  assert.match(bytes, /pending/i);
  const knowledge = join(f.store, "knowledge");
  function markdownFiles(directory) {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const child = join(directory, entry.name);
      return entry.isDirectory() ? markdownFiles(child) : entry.name.endsWith(".md") ? [child] : [];
    });
  }
  assert.deepEqual(markdownFiles(knowledge), [], "import must not publish accepted knowledge");
});

test("direct knowledge changes require scope and exact revisions; review metadata follows content", { skip }, (t) => {
  const f = fixture(t);
  refused(invoke(f, "add", { session: ordinary, path: item.path, content: "No scope" }));
  refused(invoke(f, "add", { session: ordinary, scope: "alpha", path: "../escape.md", content: "Escape" }));
  const first = add(f, "First version\n");
  assert.ok(first.revision);
  assert.ok(first.createdAt);
  assert.ok(first.editedAt);
  assert.equal(first.reviewedAt ?? null, null);
  refused(invoke(f, "add", { session: ordinary, ...item, content: "Duplicate" }));
  const second = ok(invoke(f, "patch", {
    session: ordinary, ...item, revision: first.revision, content: "Second version\n",
  }));
  assert.notEqual(second.revision, first.revision);
  assert.equal(second.createdAt, first.createdAt);
  assert.equal(second.content, "Second version\n");
  refused(invoke(f, "remove", { session: ordinary, ...item, revision: first.revision }));
  assert.equal(get(f).content, "Second version\n");
  ok(invoke(f, "remove", { session: ordinary, ...item, revision: second.revision }));
  refused(invoke(f, "get", { session: ordinary, ...item }));
  const global = { scope: "global", path: "guide/facts.md" };
  add(f, "Global fact\n", global);
  assert.equal(get(f, global).content, "Global fact\n");
});

test("import remains pending through independent rejection and revision, then publishes reviewed bytes", { skip }, (t) => {
  const f = fixture(t);
  const original = "Source A says the endpoint is /v1.\nSource B confirms /v1.\n";
  const imported = ok(invoke(f, "import", { session: ordinary, project: "alpha", data: original }));
  assert.ok(imported.id);
  let proposal = ok(invoke(f, "proposal-get", { session: ordinary, proposal: imported.id }));
  assert.equal(proposal.original, original);
  assert.equal(proposal.status, "pending");
  refused(invoke(f, "get", { session: ordinary, ...item }));

  let author = assign(f, imported.id, "curator", curator);
  proposal = edit(f, imported.id, author, [
    { operation: "add", ...item, content: "Endpoint: /v1 (draft)\n" },
  ]);
  assert.notEqual(proposal.revision, author.revision);
  let review = assign(f, imported.id, "reviewer", reviewer);
  refused(decision(f, "accept", imported.id, review, curator));
  ok(decision(f, "reject", imported.id, review, reviewer, { reason: "Remove draft qualifier" }));
  assert.match(JSON.stringify(ok(invoke(f, "proposal-get", { session: ordinary, proposal: imported.id }))), /Remove draft qualifier/);
  refused(invoke(f, "get", { session: ordinary, ...item }));

  author = assign(f, imported.id, "curator", curator);
  proposal = edit(f, imported.id, author, [
    { operation: "add", ...item, content: "Endpoint: /v1\n" },
  ]);
  refused(decision(f, "accept", imported.id, review));
  review = assign(f, imported.id, "reviewer", reviewer);
  assert.equal(review.revision, proposal.revision);
  ok(decision(f, "accept", imported.id, review));
  const accepted = get(f);
  assert.equal(accepted.content, "Endpoint: /v1\n");
  assert.ok(accepted.createdAt);
  assert.ok(accepted.editedAt);
  assert.ok(accepted.reviewedAt);
  assert.match(accepted.reviewDigest, /^[a-f0-9]{64}$/);
  const refreshed = ok(invoke(f, "refresh", { session: ordinary, project: "alpha", knowledge: [item] }));
  assert.ok(JSON.stringify(refreshed).includes("Endpoint: /v1"));
  proposal = ok(invoke(f, "proposal-get", { session: ordinary, proposal: imported.id }));
  assert.equal(proposal.original, original);
  assert.equal(proposal.status, "accepted");

  const patched = ok(invoke(f, "patch", {
    session: ordinary, ...item, revision: accepted.revision, content: "Endpoint: /v2\n",
  }));
  assert.equal(patched.createdAt, accepted.createdAt);
  assert.equal(patched.reviewedAt ?? null, null);
});

test("redispatch fences old workers and a stale reviewer cannot publish changed sources", { skip }, (t) => {
  const f = fixture(t);
  const source = add(f, "Original source\n");
  const imported = ok(invoke(f, "import", { session: ordinary, project: "alpha", data: "Consolidation source\n" }));
  const author = assign(f, imported.id, "curator", curator);
  edit(f, imported.id, author, [
    { operation: "remove", ...item, revision: source.revision },
    { operation: "add", scope: "alpha", path: "guide/merged.md", content: "Merged source\n" },
  ]);
  assign(f, imported.id, "curator", "session-curator-2");
  const oldReview = assign(f, imported.id, "reviewer", reviewer);
  const newReview = assign(f, imported.id, "reviewer", "session-reviewer-2");
  assert.notEqual(newReview.generation, oldReview.generation);
  refused(invoke(f, "add", { session: curator, scope: "alpha", path: "unauthorized.md", content: "Bypass", role: "ordinary" }));
  refused(decision(f, "accept", imported.id, oldReview));
  const changed = ok(invoke(f, "patch", {
    session: ordinary, ...item, revision: source.revision, content: "Source changed independently\n",
  }));
  refused(decision(f, "accept", imported.id, newReview, "session-reviewer-2"));
  assert.equal(get(f).content, changed.content);
  refused(invoke(f, "get", { session: ordinary, scope: "alpha", path: "guide/merged.md" }));
  const pending = ok(invoke(f, "proposal-get", { session: ordinary, proposal: imported.id }));
  assert.equal(pending.original, "Consolidation source\n");
  assert.notEqual(pending.status, "accepted");
});

test("manual content change invalidates the review digest and old file revision", { skip }, (t) => {
  const f = fixture(t);
  const imported = ok(invoke(f, "import", { session: ordinary, project: "alpha", data: "Original\n" }));
  const author = assign(f, imported.id, "curator", curator);
  edit(f, imported.id, author, [{ operation: "add", ...item, content: "Attested text\n" }]);
  const review = assign(f, imported.id, "reviewer", reviewer);
  ok(decision(f, "accept", imported.id, review));
  const before = get(f);
  const file = join(f.store, "knowledge", item.scope, item.path);
  assert.ok(existsSync(file));
  const bytes = readFileSync(file, "utf8");
  assert.ok(bytes.includes("Attested text"));
  writeFileSync(file, bytes.replace("Attested text", "Manually changed text"));
  const after = get(f);
  assert.equal(after.content, "Manually changed text\n");
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.reviewedAt ?? null, null);
  refused(invoke(f, "patch", { session: ordinary, ...item, revision: before.revision, content: "Lost update\n" }));
  assert.equal(get(f).content, "Manually changed text\n");
});

test("a killed multi-file acceptance recovers both reviewed files and proposal disposition on read", { skip, timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const original = "Original material for a two-file proposal.\n";
  const imported = ok(invoke(f, "import", { session: ordinary, project: "alpha", data: original }));
  const second = { scope: "alpha", path: "guide/second.md" };
  const contents = ["First reviewed content\n", "Second reviewed content\n"];
  const author = assign(f, imported.id, "curator", curator);
  edit(f, imported.id, author, [
    { operation: "add", ...item, content: contents[0] },
    { operation: "add", ...second, content: contents[1] },
  ]);
  const pending = ok(invoke(f, "proposal-get", { session: ordinary, proposal: imported.id }));
  assert.equal(pending.original, original);
  assert.equal(pending.status, "pending");
  const review = assign(f, imported.id, "reviewer", reviewer);
  const child = spawn(process.execPath, [cli, "accept"], {
    cwd: f.directory,
    env: { ...f.env, WAYSTATION_TEST_PAUSE_AT: "knowledge-accept-after-first-write" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  let markerResolve;
  const marker = new Promise((resolvePromise) => { markerResolve = resolvePromise; });
  child.stderr.setEncoding("utf8");
  child.stdout.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (stderr.includes("WAYSTATION_TEST_PAUSED knowledge-accept-after-first-write\n")) markerResolve();
  });
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const done = new Promise((resolvePromise, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => resolvePromise({ status, signal }));
  });
  child.stdin.end(JSON.stringify({
    session: reviewer, proposal: imported.id, generation: review.generation, revision: review.revision,
  }));
  const controller = new AbortController();
  try {
    await Promise.race([
      marker,
      done.then((result) => { throw new Error(`accept exited before pause: ${JSON.stringify(result)}\n${stdout}\n${stderr}`); }),
      delay(8000, undefined, { signal: controller.signal }).then(() => { throw new Error(`accept did not reach pause marker:\n${stderr}`); }),
    ]);
    child.kill("SIGKILL");
    const killed = await done;
    assert.equal(killed.signal, "SIGKILL");

    // The first canonical read must recover before exposing either file or disposition.
    assert.equal(get(f).content, contents[0]);
    assert.equal(get(f, second).content, contents[1]);
    const recovered = ok(invoke(f, "proposal-get", { session: ordinary, proposal: imported.id }));
    assert.equal(recovered.status, "accepted");
    assert.equal(recovered.original, original);
  } finally {
    controller.abort();
    child.kill("SIGKILL");
  }
});

test("large staged proposals retain enough space for independent review and disposition", { skip, timeout: 120000 }, (t) => {
  const f = fixture(t);
  const original = "s".repeat(4 * 1024 * 1024);
  const imported = ok(invoke(f, "import", { session: ordinary, project: "alpha", data: original }));
  const proposalFile = join(f.store, "proposals", `${imported.id}.md`);
  const author = assign(f, imported.id, "curator", curator);
  const changes = (total) => Array.from({ length: 20 }, (_, index) => ({
    operation: "add", scope: "alpha", path: `bounded/item-${index}.md`,
    content: "x".repeat(Math.max(0, Math.min(32768, total - index * 32768))),
  }));
  const initialSize = statSync(proposalFile).size;
  const baseline = edit(f, imported.id, author, changes(0));
  const overhead = statSync(proposalFile).size - initialSize;
  assert.ok(overhead > 0);
  let revision = baseline.revision;
  let reachedBoundary = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const before = statSync(proposalFile).size;
    // Leave less than a review assignment needs under the current 8 MiB limit.
    // A safe implementation may reject this edit earlier to reserve headroom.
    const capacity = 8 * 1024 * 1024 - before - overhead - 100;
    if (capacity <= 0) break;
    const count = Math.min(20 * 32768, capacity);
    const result = invoke(f, "proposal-edit", {
      session: curator, proposal: imported.id, generation: author.generation, revision, changes: changes(count),
    });
    if (result.status !== 0) {
      refused(result);
      assert.equal(statSync(proposalFile).size, before, "rejected edit must not alter the last candidate");
      reachedBoundary = true;
      break;
    }
    revision = ok(result).revision;
    if (count === capacity) {
      reachedBoundary = true;
      break;
    }
  }
  assert.ok(reachedBoundary, "fixture must exercise the proposal size boundary");
  const last = ok(invoke(f, "proposal-get", { session: ordinary, proposal: imported.id }));
  assert.equal(last.revision, revision);
  assert.equal(last.original, original);
  const review = assign(f, imported.id, "reviewer", reviewer);
  assert.equal(review.revision, revision);
  ok(decision(f, "accept", imported.id, review));
  assert.equal(ok(invoke(f, "proposal-get", { session: ordinary, proposal: imported.id })).status, "accepted");
});

test("CRLF managed knowledge is parsed as managed or explicitly refused, never exposed as content", { skip }, (t) => {
  const f = fixture(t);
  const imported = ok(invoke(f, "import", { session: ordinary, project: "alpha", data: "Source\n" }));
  const author = assign(f, imported.id, "curator", curator);
  edit(f, imported.id, author, [{ operation: "add", ...item, content: "Reviewed meaning" }]);
  const review = assign(f, imported.id, "reviewer", reviewer);
  ok(decision(f, "accept", imported.id, review));
  const before = get(f);
  const file = join(f.store, "knowledge", item.scope, item.path);
  const bytes = readFileSync(file, "utf8");
  assert.ok(bytes.startsWith("---\n"), "fixture must be a managed note");
  writeFileSync(file, bytes.replace(/\n/g, "\r\n"));
  const result = invoke(f, "get", { session: ordinary, ...item });
  if (result.status !== 0) {
    assert.match(`${result.stdout}\n${result.stderr}`, /invalid|malformed|frontmatter|format/i);
    return;
  }
  const after = ok(result);
  assert.equal(after.content, before.content);
  assert.equal(after.createdAt, before.createdAt);
  assert.equal(after.editedAt, before.editedAt);
  assert.equal(after.reviewedAt, before.reviewedAt);
  assert.equal(after.reviewDigest, before.reviewDigest);
  assert.notEqual(after.revision, before.revision);
});
