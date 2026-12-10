import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { registerKnowledgeTools } from "../src/host-knowledge.mjs";
import { assignKnowledgeWorkerLocked, runKnowledgeOperation } from "../src/knowledge-store.mjs";
import { withStoreLock } from "../src/store-init.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ordinary = "fixture-ordinary";

function fixture(t) {
  const directory = mkdtempSync("/tmp/opencode/waystation-dispatch-order-");
  const project = join(directory, "project");
  const store = join(directory, "store");
  const home = join(directory, "home");
  mkdirSync(project);
  mkdirSync(home);
  const oldStore = process.env.WAYSTATION_STORE;
  process.env.WAYSTATION_STORE = store;
  t.after(() => {
    if (oldStore === undefined) delete process.env.WAYSTATION_STORE;
    else process.env.WAYSTATION_STORE = oldStore;
    rmSync(directory, { recursive: true, force: true });
  });
  const env = { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, WAYSTATION_STORE: store };
  function run(program, args) {
    const result = spawnSync(program, args, { cwd: project, env: { ...env, PWD: project }, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture setup failed:\n${result.stdout}\n${result.stderr}`);
  }
  run("git", ["init", "-q", project]);
  const cli = join(root, "bin", "waystation.mjs");
  run(process.execPath, [cli, "init"]);
  run(process.execPath, [cli, "register", "alpha", project]);
  return { project, store };
}

function operation(name, input, sessionID = ordinary) {
  return runKnowledgeOperation(name, input, { sessionID });
}

function assign(store, proposal, role, session) {
  return withStoreLock(store, () => assignKnowledgeWorkerLocked(store, { proposal, role }, session));
}

function proposal(id) {
  return operation("proposal-get", { proposal: id });
}

// This exercises the actual registered host tool and real store boundary; the
// only stub is the host session API. IDs below are test-owned, not host users.
function dispatcher(project, create) {
  const tools = new Map();
  const prompts = [];
  const ctx = { session: {
    get: async ({ sessionID }) => ({ id: sessionID, location: { directory: project } }),
    create,
    prompt: async (input) => { prompts.push(input); },
  } };
  registerKnowledgeTools(ctx, { add: (tool) => tools.set(tool.name, tool) });
  const call = (name, input, sessionID = ordinary) => tools.get(`waystation_knowledge_${name}`).execute(input, { sessionID });
  const invoke = (input) => call("redispatch", input);
  return { invoke, call, prompts };
}

function createCandidate(store, id) {
  const curator = assign(store, id, "curator", "fixture-curator");
  return operation("proposal-edit", {
    proposal: id, generation: curator.generation, revision: curator.revision,
    changes: [{ operation: "add", scope: "alpha", path: "fixture.md", content: "Reviewed fixture\n" }],
  }, curator.session);
}

test("invalid redispatch refuses before asking the host to create a worker", async (t) => {
  const { project, store } = fixture(t);
  const empty = operation("import", { project: "alpha", data: "Pending source" });
  const finished = operation("import", { project: "alpha", data: "Accepted source" });
  createCandidate(store, finished.id);
  const reviewer = assign(store, finished.id, "reviewer", "fixture-reviewer");
  operation("accept", { proposal: finished.id, generation: reviewer.generation, revision: reviewer.revision }, reviewer.session);
  const beforeEmpty = proposal(empty.id);
  const beforeFinished = proposal(finished.id);
  assert.equal(beforeEmpty.candidates.length, 0);
  assert.equal(beforeFinished.status, "accepted");

  const created = [];
  const host = dispatcher(project, async (input) => {
    created.push(input);
    return { id: `fixture-unwanted-${created.length}`, location: { directory: project } };
  });
  const noCandidate = await host.invoke({ proposal: empty.id, role: "reviewer" });
  assert.match(noCandidate.content, /pending proposal candidate|no.*candidate|review/i);
  const accepted = await host.invoke({ proposal: finished.id, role: "curator" });
  assert.match(accepted.content, /accepted|closed|reassign/i);
  assert.deepEqual(created, [], "invalid requests must not create orphan host sessions");
  assert.deepEqual(host.prompts, []);
  assert.deepEqual(proposal(empty.id), beforeEmpty);
  assert.deepEqual(proposal(finished.id), beforeFinished);
});

test("a delayed dispatch cannot overwrite a newer grant or leave an ordinary writer", { timeout: 10_000 }, async (t) => {
  const { project, store } = fixture(t);
  const imported = operation("import", { project: "alpha", data: "Concurrent dispatch source" });
  const waiting = [];
  const arrivals = [];
  const entered = [0, 1].map((index) => new Promise((resolveArrival) => { arrivals[index] = resolveArrival; }));
  const host = dispatcher(project, (input) => new Promise((resolveCreate) => {
    waiting.push({ input, resolveCreate });
    arrivals[waiting.length - 1]?.();
  }));
  const first = host.invoke({ proposal: imported.id, role: "curator" });
  // Both dispatches reached host creation with the same proposal state. The
  // newer request is intentionally completed first, without timing sleeps.
  await Promise.race([entered[0], first.then((result) => { throw new Error(`first dispatch failed before create: ${result.content}`); })]);
  const second = host.invoke({ proposal: imported.id, role: "curator" });
  await Promise.race([entered[1], second.then((result) => { throw new Error(`second dispatch failed before create: ${result.content}`); })]);
  waiting[1].resolveCreate({ id: "fixture-newer", location: { directory: project } });
  const newer = await second;
  const grant = JSON.parse(newer.content);
  assert.equal(grant.session, "fixture-newer");
  const afterNewer = proposal(imported.id);
  assert.equal(afterNewer.assignments.curator.session, "fixture-newer");
  waiting[0].resolveCreate({ id: "fixture-older", location: { directory: project } });
  const older = await first;
  assert.match(older.content, /stale|conflict|changed|retry|redispatch/i, "older dispatch must report the concurrent change");
  assert.deepEqual(proposal(imported.id), afterNewer, "older dispatch must not replace the newer assignment");
  assert.equal(host.prompts.length, 1, "only the successfully assigned worker may be prompted");
  assert.equal(host.prompts[0].sessionID, "fixture-newer");

  // The host stub intentionally has no session.remove API. The stale-created
  // identity can therefore be resumed despite never receiving a worker grant.
  const published = join(store, "knowledge", "alpha", "stale-worker.md");
  const direct = await host.call("add", {
    scope: "alpha", path: "stale-worker.md", content: "Unbound worker must not publish.\n",
  }, "fixture-older");
  assert.match(direct.content, /denied|worker|authoriz|forbidden|permission|unbound|quarantin/i,
    "a surviving stale-created worker must not gain ordinary write authority");
  assert.equal(existsSync(published), false, "unbound stale worker must not publish knowledge");
  assert.deepEqual(proposal(imported.id), afterNewer, "the failed direct write must not disturb the successful grant");
});

test("worker instructions preserve conflicting source meaning and the importer can read rejection reasons", async (t) => {
  const { project } = fixture(t);
  const source = "Source A: the endpoint is /v1.\nSource B: the endpoint is /v2.\n";
  const imported = operation("import", { project: "alpha", data: source });
  let next = 0;
  const host = dispatcher(project, async () => ({
    id: `fixture-worker-${++next}`, location: { directory: project },
  }));
  const author = JSON.parse((await host.invoke({ proposal: imported.id, role: "curator" })).content);
  const candidate = operation("proposal-edit", {
    proposal: imported.id, generation: author.generation, revision: author.revision,
    changes: [{ operation: "add", scope: "alpha", path: "fixture.md", content: "Endpoint conflict requires operator decision.\n" }],
  }, author.session);
  const review = JSON.parse((await host.invoke({ proposal: imported.id, role: "reviewer" })).content);
  assert.notEqual(author.session, review.session);
  assert.equal(host.prompts.length, 2);
  for (const [index, role] of ["curator", "reviewer"].entries()) {
    const { text, sessionID } = host.prompts[index];
    assert.equal(sessionID, role === "curator" ? author.session : review.session);
    assert.match(text, /compar|reconcil|check.*(?:source|claim)|source.*(?:meaning|agreement)/i, `${role} must compare source meaning`);
    assert.match(text, /contradict|conflict|disagree/i, `${role} must address contradictory sources`);
    assert.match(text, /preserv|retain|keep|unchanged|unmodified/i, `${role} must preserve conflicting claims`);
    assert.match(text, /operator|human|user/i, `${role} must surface factual conflict for a decision`);
  }
  assert.equal(candidate.original, source, "candidate staging must preserve the original conflicting source");
  const reason = "The two sources disagree about the endpoint; operator decision required.";
  operation("reject", {
    proposal: imported.id, generation: review.generation, revision: review.revision, reason,
  }, review.session);
  const result = await host.call("proposal_get", { proposal: imported.id });
  const visible = JSON.parse(result.content);
  assert.equal(visible.original, source);
  assert.equal(visible.status, "rejected");
  assert.equal(visible.reviews.at(-1).reason, reason, "importing session must be able to read the rejection reason");
});
