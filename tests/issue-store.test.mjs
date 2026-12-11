import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readSnapshot } from "../src/work-query.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
const cli = join(root, "bin", "waystation-issue.mjs");
const cliExists = existsSync(cli);
const skip = !cliExists && "issue fixture CLI not implemented";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "waystation-issue-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const env = { ...process.env, WAYSTATION_STORE: store };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.WAYSTATION_TEST_PAUSE_AT;
  const setup = (command, args) => {
    const result = spawnSync(command, args, { cwd: directory, env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture setup failed: ${result.stderr}`);
  };
  setup("git", ["init", "-q", repo]);
  setup(process.execPath, [admin, "init"]);
  setup(process.execPath, [admin, "register", "alpha", repo]);
  return { directory, store, repo, env };
}

function invoke(f, operation, request) {
  const result = spawnSync(process.execPath, [cli, operation], {
    cwd: f.directory, env: f.env, input: JSON.stringify(request), encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `unexpected signal: ${result.signal}`);
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
  return result;
}

function success(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout.slice(0, 2000)}\n${result.stderr.slice(0, 2000)}`);
  return JSON.parse(result.stdout);
}

function refuse(result) {
  assert.notEqual(result.status, 0, "operation unexpectedly succeeded");
  assert.equal(result.signal, null, "operation terminated by signal");
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
  assert.match(`${result.stdout}\n${result.stderr}`, /conflict|stale|revision|claim|immutable|invalid/i);
}

function create(f, fields = {}) {
  return success(invoke(f, "create", { project: "alpha", type: "task", name: "Example", ...fields }));
}

function get(f, id) {
  return success(invoke(f, "get", { id }));
}

test("observations retain their wording, are discoverable, and are not work or claimable", { skip }, (t) => {
  const f = fixture(t);
  const name = "Maybe the retry button hides the original error?";
  const observation = create(f, { name, status: "observation" });
  assert.equal(observation.status, "observation");
  assert.equal(observation.name, name);
  assert.equal(observation.ready, false);
  assert.equal(observation.claim, null);
  assert.equal(get(f, observation.id).name, name);
  assert.equal(get(f, observation.id).status, "observation");

  for (const query of [observation.id, "retry button"]) {
    const found = success(invoke(f, "find", { project: "alpha", query }));
    const match = found.issues.find((issue) => issue.id === observation.id);
    assert.ok(match, `find must include the observation for ${query}`);
    assert.equal(match.name, name);
    assert.equal(match.status, "observation");
    assert.equal(match.ready, false);
  }
  const work = readSnapshot(f.store, f.repo);
  assert.ok(!work.ready.some((issue) => issue.id === observation.id));
  assert.ok(!work.inProgress.some((issue) => issue.id === observation.id));
  refuse(invoke(f, "claim-if-ready", { id: observation.id, session: "observer" }));
  assert.deepEqual(get(f, observation.id), observation);
});

test("observations require an explicit open or closed transition", { skip }, (t) => {
  const f = fixture(t);
  const name = "The timeout message might be misleading";
  const observation = create(f, { name, status: "observation" });
  refuse(invoke(f, "patch", {
    id: observation.id, revision: observation.revision, changes: { status: "in-progress" },
  }));
  assert.deepEqual(get(f, observation.id), observation);

  const annotated = success(invoke(f, "patch", {
    id: observation.id, revision: observation.revision, changes: { notes: "Seen once." },
  }));
  assert.equal(annotated.status, "observation");
  assert.equal(annotated.name, name);
  refuse(invoke(f, "patch", {
    id: observation.id, revision: observation.revision, changes: { status: "open" },
  }));
  const opened = success(invoke(f, "patch", {
    id: observation.id, revision: annotated.revision, changes: { status: "open" },
  }));
  assert.equal(opened.name, name);
  assert.equal(opened.ready, true);
  assert.equal(get(f, observation.id).status, "open");
  assert.ok(readSnapshot(f.store, f.repo).ready.some((issue) => issue.id === observation.id));
  const claimed = success(invoke(f, "claim-if-ready", { id: observation.id, session: "worker" }));
  assert.equal(claimed.status, "in-progress");
  assert.equal(claimed.claim.session, "worker");

  const dismissed = create(f, { name: "Perhaps this is expected", status: "observation" });
  const closed = success(invoke(f, "patch", {
    id: dismissed.id, revision: dismissed.revision, changes: { status: "closed" },
  }));
  assert.equal(closed.status, "closed");
  assert.equal(closed.name, dismissed.name);
  assert.equal(closed.ready, false);
  assert.equal(get(f, dismissed.id).status, "closed");
  refuse(invoke(f, "claim-if-ready", { id: dismissed.id, session: "worker" }));
});

for (const target of ["open", "in-progress", "closed"]) {
  test(`patch cannot demote ${target} issues to observations`, { skip }, (t) => {
    const f = fixture(t);
    const observation = create(f, { status: "observation" });
    const opened = success(invoke(f, "patch", {
      id: observation.id, revision: observation.revision, changes: { status: "open" },
    }));
    let current = opened;
    if (target === "in-progress") {
      current = success(invoke(f, "claim-if-ready", { id: opened.id, session: "worker" }));
      assert.equal(current.claim.session, "worker");
    } else if (target === "closed") {
      current = success(invoke(f, "patch", {
        id: opened.id, revision: opened.revision, changes: { status: "closed" },
      }));
    }
    assert.equal(current.status, target);
    const path = join(f.store, "issues", `${current.id}.md`);
    const before = readFileSync(path);
    const result = invoke(f, "patch", {
      id: current.id, revision: current.revision, changes: { status: "observation" },
    });
    assert.notEqual(result.status, 0, `demoting ${target} to observation must be refused`);
    assert.deepEqual(readFileSync(path), before, "refusal must not change issue bytes");
    assert.deepEqual(get(f, current.id), current, "refusal must preserve revision and claim");
  });
}

test("an observation remains editable without leaving observation", { skip }, (t) => {
  const f = fixture(t);
  const observation = create(f, { status: "observation" });
  const edited = success(invoke(f, "patch", {
    id: observation.id, revision: observation.revision,
    changes: { notes: "Additional context." },
  }));
  assert.equal(edited.status, "observation");
  assert.equal(edited.notes, "Additional context.");
  assert.notEqual(edited.revision, observation.revision);
  refuse(invoke(f, "patch", {
    id: observation.id, revision: observation.revision, changes: { notes: "Stale edit." },
  }));
  assert.deepEqual(get(f, observation.id), edited);
});

test("ordinary issues retain default readiness and claim behavior alongside observations", { skip }, (t) => {
  const f = fixture(t);
  const normal = create(f, { name: "Ordinary task" });
  assert.equal(normal.status, "open");
  assert.equal(normal.ready, true);
  create(f, { name: "Observation alongside ordinary task", status: "observation" });
  assert.equal(get(f, normal.id).status, "open");
  assert.ok(readSnapshot(f.store, f.repo).ready.some((issue) => issue.id === normal.id));
  const claimed = success(invoke(f, "claim-if-ready", { id: normal.id, session: "worker" }));
  assert.equal(claimed.status, "in-progress");
  assert.equal(claimed.claim.session, "worker");
  assert.ok(readSnapshot(f.store, f.repo).inProgress.some((issue) => issue.id === normal.id));
});

function start(f, operation, request, overrides = {}) {
  const child = spawn(process.execPath, [cli, operation], {
    cwd: f.directory, env: { ...f.env, ...overrides }, stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolvePromise, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => resolvePromise({ status, signal, stdout, stderr }));
  });
  child.stdin.end(JSON.stringify(request));
  return { child, done };
}

async function bounded(promise, message) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(8000, undefined, { signal: controller.signal }).then(() => { throw new Error(message); }),
    ]);
  } finally {
    controller.abort();
  }
}

test("creating a root persists a real issue in the configured store", (t) => {
  const f = fixture(t);
  if (cliExists) {
    const issue = create(f);
    assert.match(issue.id, /^alpha-[a-z0-9]{3}$/);
  }
  const issues = join(f.store, "issues");
  assert.ok(existsSync(issues), "create must persist an issue (fixture CLI absent or creation failed)");
  const issue = create(f, { name: "Persisted issue" });
  assert.ok(existsSync(join(issues, `${issue.id}.md`)), "returned ID must name an issue file");
  assert.match(readFileSync(join(issues, `${issue.id}.md`), "utf8"), /Persisted issue/);
  assert.match(readFileSync(join(f.store, "issued-ids.md"), "utf8"), new RegExp(issue.id));
});

test("child allocation remains unique across independent processes and moved children", { skip, timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const parent = create(f);
  const other = create(f);
  const children = Array.from({ length: 5 }, (_, index) => start(f, "create", {
    project: "alpha", type: "task", name: `Child ${index}`, parent: parent.id,
  }));
  t.after(() => children.forEach(({ child }) => child.kill()));
  const results = await bounded(Promise.all(children.map(({ done }) => done)), "concurrent creates timed out");
  const ids = results.map((result) => success(result).id);
  assert.deepEqual(ids.slice().sort(), Array.from({ length: 5 }, (_, i) => `${parent.id}.${i + 1}`).sort());
  const moved = get(f, ids[0]);
  const updated = success(invoke(f, "patch", {
    id: moved.id, revision: moved.revision, changes: { parent: other.id },
  }));
  assert.equal(updated.id, moved.id, "moving must not renumber the issue");
  assert.equal(get(f, moved.id).parent, other.id);
  assert.equal(create(f, { parent: parent.id }).id, `${parent.id}.6`);
  const ledger = readFileSync(join(f.store, "issued-ids.md"), "utf8");
  for (const id of [parent.id, other.id, ...ids, `${parent.id}.6`]) assert.ok(ledger.includes(id), `ledger missing ${id}`);
});

test("revision checks reject stale writes and IDs cannot be changed", { skip }, (t) => {
  const f = fixture(t);
  const original = create(f);
  const current = success(invoke(f, "patch", {
    id: original.id, revision: original.revision, changes: { status: "closed", name: "Updated" },
  }));
  assert.equal(current.status, "closed");
  assert.notEqual(current.revision, original.revision);
  refuse(invoke(f, "patch", { id: original.id, revision: original.revision, changes: { name: "Stale" } }));
  refuse(invoke(f, "patch", { id: original.id, revision: current.revision, changes: { id: "alpha-zzz" } }));
  assert.deepEqual(get(f, original.id), current, "refused writes must leave the issue unchanged");
});

test("claim-if-ready has one winner across independent processes", { skip, timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const issue = create(f);
  const attempts = ["session-a", "session-b"].map((session) =>
    start(f, "claim-if-ready", { id: issue.id, session }));
  t.after(() => attempts.forEach(({ child }) => child.kill()));
  const results = await bounded(Promise.all(attempts.map(({ done }) => done)), "concurrent claims timed out");
  assert.equal(results.filter((result) => result.status === 0).length, 1);
  const winner = success(results.find((result) => result.status === 0));
  const loser = results.find((result) => result.status !== 0);
  refuse(loser);
  const stored = get(f, issue.id);
  assert.equal(stored.status, "in-progress");
  assert.deepEqual(stored.claim, winner.claim);
  assert.ok(JSON.stringify(stored.claim).includes("session-"), "claim must retain the winning fixture session");
  assert.match(`${loser.stdout}\n${loser.stderr}`, /session-[ab]/, "loser must receive the current claimant");
});

test("description and notes round-trip arbitrary Markdown", { skip }, (t) => {
  const f = fixture(t);
  const description = "# Title\n\n## Notes\n---\n```\n<!-- waystation:notes -->\n```\n\nTrailing\n";
  const notes = "## Description\n\n---\n<!-- waystation:notes -->\n````\n---\n````\n";
  const issue = create(f, { name: "Markdown", description, notes });
  const stored = get(f, issue.id);
  assert.equal(stored.description, description);
  assert.equal(stored.notes, notes);
  const changed = success(invoke(f, "patch", {
    id: issue.id, revision: stored.revision, changes: { description: notes, notes: description },
  }));
  assert.equal(get(f, issue.id).description, notes);
  assert.equal(get(f, issue.id).notes, description);
  assert.equal(changed.id, issue.id);
});

test("leading U+FEFF is preserved in both Markdown fields on create and patch", { skip }, (t) => {
  const f = fixture(t);
  const original = create(f, { description: "\uFEFFDescription\n", notes: "\uFEFFNotes\n" });
  const stored = get(f, original.id);
  assert.equal(stored.description, "\uFEFFDescription\n");
  assert.equal(stored.notes, "\uFEFFNotes\n");
  success(invoke(f, "patch", {
    id: original.id, revision: stored.revision,
    changes: { description: "\uFEFF\uFEFFUpdated\n", notes: "\uFEFFUpdated notes\n" },
  }));
  const updated = get(f, original.id);
  assert.equal(updated.description, "\uFEFF\uFEFFUpdated\n");
  assert.equal(updated.notes, "\uFEFFUpdated notes\n");
});

test("idle manual append to notes is read exactly and changes the revision", { skip }, (t) => {
  const f = fixture(t);
  const description = "Description\n<!-- waystation:notes -->\nA delimiter inside the description.\n";
  const notes = "Initial notes.\n";
  const issue = create(f, { description, notes });
  const file = join(f.store, "issues", `${issue.id}.md`);
  const addition = "\n## Manual follow-up\n\nPlain notes with é.\n";
  appendFileSync(file, addition, "utf8");
  const updated = get(f, issue.id);
  assert.equal(updated.description, description);
  assert.equal(updated.notes, notes + addition);
  assert.notEqual(updated.revision, issue.revision);
  refuse(invoke(f, "patch", { id: issue.id, revision: issue.revision, changes: { name: "Stale" } }));
  assert.equal(get(f, issue.id).notes, notes + addition);
});

test("idle insertion cannot silently move description text into notes", { skip }, (t) => {
  const f = fixture(t);
  const marker = "\n<!-- waystation:notes -->\n";
  const prefix = "Description prefix";
  const tail = "Description tail";
  const description = prefix + marker + tail;
  const notes = "Original notes.\n";
  const issue = create(f, { description, notes });
  const insertion = "x".repeat(Buffer.byteLength(marker + tail));
  const editedDescription = prefix + insertion + marker + tail;
  const path = join(f.store, "issues", `${issue.id}.md`);
  const original = readFileSync(path, "utf8");
  assert.ok(original.includes(description), "fixture description must be present in the issue file");
  const edited = original.replace(description, editedDescription);
  writeFileSync(path, edited);

  const recovered = get(f, issue.id);
  assert.equal(recovered.description, editedDescription);
  assert.equal(recovered.notes, notes);
  assert.notEqual(recovered.revision, issue.revision);
  assert.equal(readFileSync(path, "utf8"), edited, "read must not alter the manual edit");
});

function dividerFor(f, issue, description, notes) {
  const file = readFileSync(join(f.store, "issues", `${issue.id}.md`), "utf8");
  assert.ok(file.startsWith("---\n"));
  const end = file.indexOf("\n---\n", 4);
  assert.notEqual(end, -1, "issue frontmatter must end");
  const body = file.slice(end + 5);
  assert.ok(body.startsWith(description) && body.endsWith(notes), "fixture fields must be stored as Markdown");
  const divider = body.slice(description.length, body.length - notes.length);
  assert.ok(divider, "issue divider must not be empty");
  return divider;
}

test("issue dividers are distinct and stable across reads, edits and ordinary patches", { skip }, (t) => {
  const f = fixture(t);
  const description = "First description";
  const notes = "First notes";
  const first = create(f, { description, notes });
  const second = create(f, { description, notes });
  const divider = dividerFor(f, first, description, notes);
  assert.notEqual(divider, dividerFor(f, second, description, notes));
  assert.notEqual(divider, "\n<!-- waystation:notes -->\n", "the legacy generic separator is not a per-issue divider");
  const file = join(f.store, "issues", `${first.id}.md`);
  const editedDescription = "Manual description\n<!-- waystation:notes -->\nwith a legacy marker.";
  const editedNotes = "Manual notes\n<!-- waystation:notes -->\nwith another legacy marker.";
  const edited = readFileSync(file, "utf8").replace(description + divider + notes, editedDescription + divider + editedNotes);
  writeFileSync(file, edited);
  const read = get(f, first.id);
  assert.equal(read.description, editedDescription);
  assert.equal(read.notes, editedNotes);
  assert.notEqual(read.revision, first.revision);
  assert.equal(dividerFor(f, first, editedDescription, editedNotes), divider);
  success(invoke(f, "patch", { id: first.id, revision: read.revision, changes: { name: "Renamed" } }));
  assert.equal(dividerFor(f, first, editedDescription, editedNotes), divider);
  assert.equal(get(f, second.id).description, description);
  assert.equal(get(f, second.id).notes, notes);
});

test("a requested divider collision is rejected safely or written with a new divider", { skip }, (t) => {
  const f = fixture(t);
  const description = "Collision description";
  const notes = "Collision notes";
  const issue = create(f, { description, notes });
  const divider = dividerFor(f, issue, description, notes);
  const file = join(f.store, "issues", `${issue.id}.md`);
  const before = readFileSync(file);
  const requested = `Literal divider:${divider}in the description`;
  const result = invoke(f, "patch", { id: issue.id, revision: issue.revision, changes: { description: requested } });
  if (result.status !== 0) {
    assert.match(`${result.stdout}\n${result.stderr}`, /divid|separator|collision|conflict/i);
    assert.deepEqual(readFileSync(file), before);
    assert.equal(get(f, issue.id).description, description);
  } else {
    const updated = success(result);
    assert.equal(updated.description, requested);
    assert.equal(get(f, issue.id).description, requested);
    assert.equal(get(f, issue.id).notes, notes);
    assert.notEqual(dividerFor(f, issue, requested, notes), divider);
  }
});

for (const damage of ["missing", "duplicate"]) {
  test(`${damage} issue divider refuses reads and edits without changing the file`, { skip }, (t) => {
    const f = fixture(t);
    const description = "Description";
    const notes = "Notes";
    const issue = create(f, { description, notes });
    const divider = dividerFor(f, issue, description, notes);
    const file = join(f.store, "issues", `${issue.id}.md`);
    const damaged = readFileSync(file, "utf8").replace(description + divider + notes,
      description + (damage === "missing" ? "" : divider + divider) + notes);
    writeFileSync(file, damaged);
    for (const result of [
      invoke(f, "get", { id: issue.id }),
      invoke(f, "patch", { id: issue.id, revision: issue.revision, changes: { name: "Must not write" } }),
    ]) {
      assert.notEqual(result.status, 0, `${damage} divider must be refused`);
      assert.match(`${result.stdout}\n${result.stderr}`, /divid|separator|boundar|ambigu/i);
      assert.equal(readFileSync(file, "utf8"), damaged);
    }
  });
}

function writeLegacyIssue(f, issue, description, notes) {
  const { id, project, type, name, parent, blocked_by, priority, status, claim, claim_generation } = issue;
  const metadata = {
    id, project, type, name, parent, blocked_by, priority, status, claim, claim_generation,
    description_bytes: Buffer.byteLength(description), notes_bytes: Buffer.byteLength(notes),
  };
  const file = join(f.store, "issues", `${id}.md`);
  writeFileSync(file, `---\n${JSON.stringify(metadata)}\n---\n${description}\n<!-- waystation:notes -->\n${notes}`);
  return file;
}

test("unambiguous legacy issue can be read and safely upgraded on patch", { skip }, (t) => {
  const f = fixture(t);
  const description = "Legacy description";
  const notes = "Legacy notes";
  const issue = create(f, { description, notes });
  writeLegacyIssue(f, issue, description, notes);
  const read = get(f, issue.id);
  assert.equal(read.description, description);
  assert.equal(read.notes, notes);
  const patched = success(invoke(f, "patch", { id: issue.id, revision: read.revision, changes: { name: "Upgraded" } }));
  assert.equal(patched.name, "Upgraded");
  assert.equal(get(f, issue.id).description, description);
  assert.equal(get(f, issue.id).notes, notes);
  assert.notEqual(dividerFor(f, issue, description, notes), "\n<!-- waystation:notes -->\n");
});

test("ambiguous legacy issue refuses reads and edits without changing bytes", { skip }, (t) => {
  const f = fixture(t);
  const description = "Legacy description\n<!-- waystation:notes -->\nmore description";
  const notes = "Legacy notes";
  const issue = create(f, { description, notes });
  const file = writeLegacyIssue(f, issue, description, notes);
  const before = readFileSync(file);
  for (const result of [
    invoke(f, "get", { id: issue.id }),
    invoke(f, "patch", { id: issue.id, revision: issue.revision, changes: { name: "Must not write" } }),
  ]) {
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /ambigu|separator|boundar/i);
    assert.deepEqual(readFileSync(file), before);
  }
});

test("four MiB of valid Markdown survives create and get", { skip, timeout: 30000 }, (t) => {
  const f = fixture(t);
  const description = "# Large document\n" + "a".repeat(4 * 1024 * 1024) + "\n\n## Notes\né\n";
  const notes = "Notes remain distinct.\n";
  const digest = (text) => createHash("sha256").update(text, "utf8").digest("hex");
  const expected = digest(description);
  const issue = create(f, { description, notes });
  assert.equal(digest(issue.description), expected);
  const stored = get(f, issue.id);
  assert.equal(digest(stored.description), expected);
  assert.equal(digest(stored.notes), digest(notes));
});

test("isolated UTF-16 surrogates are rejected without changing persisted issues", { skip }, (t) => {
  const f = fixture(t);
  const issue = create(f, { description: "Original description", notes: "Original notes" });
  const path = join(f.store, "issues", `${issue.id}.md`);
  const before = readFileSync(path);
  const ledger = readFileSync(join(f.store, "issued-ids.md"));
  for (const [field, value] of [["description", "\ud800"], ["notes", "\udc00"]]) {
    for (const result of [
      invoke(f, "create", { project: "alpha", type: "task", name: "Invalid", [field]: value }),
      invoke(f, "patch", { id: issue.id, revision: issue.revision, changes: { [field]: value } }),
    ]) {
      assert.notEqual(result.status, 0, `isolated surrogate in ${field} must be rejected`);
      assert.match(`${result.stdout}\n${result.stderr}`, /invalid|unicode|surrogate|utf/i);
    }
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readFileSync(join(f.store, "issued-ids.md")), ledger);
  }
  assert.deepEqual(get(f, issue.id), issue);
});

async function interruptReservation(f) {
  const parent = create(f);
  const childId = `${parent.id}.1`;
  const pending = start(f, "create", {
    project: "alpha", type: "task", name: "Interrupted child", parent: parent.id,
  }, { WAYSTATION_TEST_PAUSE_AT: "issue-ledger-after-first-write" });
  try {
    await bounded(Promise.race([
      new Promise((resolvePromise) => {
        let seen = "";
        pending.child.stderr.on("data", (chunk) => {
          seen += chunk;
          if (seen.includes("WAYSTATION_TEST_PAUSED issue-ledger-after-first-write\n")) resolvePromise();
        });
      }),
      pending.done.then((result) => { throw new Error(`fixture exited before boundary: ${result.stderr}`); }),
    ]), "fixture did not reach the controlled write boundary");
    pending.child.kill("SIGKILL");
    const killed = await bounded(pending.done, "interrupted fixture did not exit");
    assert.equal(killed.signal, "SIGKILL");
  } finally {
    pending.child.kill("SIGKILL");
  }
  return { parent, childId };
}

function assertRecovered(f, parent, childId) {
  const recovered = get(f, childId);
  assert.equal(recovered.id, childId);
  assert.equal(recovered.name, "Interrupted child");
  assert.equal(recovered.parent, parent.id);
  assert.ok(existsSync(join(f.store, "issues", `${childId}.md`)));
  assert.ok(readFileSync(join(f.store, "issued-ids.md"), "utf8").includes(childId));
  assert.equal(create(f, { parent: parent.id }).id, `${parent.id}.2`);
}

test("read rolls forward an issue and ledger interrupted by SIGKILL", { skip, timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const { parent, childId } = await interruptReservation(f);
  assertRecovered(f, parent, childId);
});

// Test-owned reconstruction of a stage interrupted while writeNew was writing.
// The journal is durable and contains the intended full image.
function journalFixture(f) {
  const path = join(f.directory, ".store.waystation-journal");
  const bytes = readFileSync(path);
  const journal = JSON.parse(bytes);
  const ledger = journal.entries.find((entry) => entry.path === "issued-ids.md");
  assert.ok(ledger, "interrupted transaction must contain a ledger image");
  const stage = join(f.store, `.waystation-txn-${ledger.after}.tmp`);
  return { path, bytes, ledger, stage };
}

test("replay replaces an incomplete stage when live targets match the journal", { skip, timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const { parent, childId } = await interruptReservation(f);
  const { ledger, stage } = journalFixture(f);
  const image = Buffer.from(ledger.data, "base64");
  assert.ok(image.length > 1);
  writeFileSync(stage, image.subarray(0, 1), { flag: "wx" });
  assertRecovered(f, parent, childId);
});

test("replay refuses an unexplained live target conflict without altering evidence", { skip, timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const { childId } = await interruptReservation(f);
  const { path, bytes, ledger, stage } = journalFixture(f);
  const ledgerPath = join(f.store, ledger.path);
  const issuePath = join(f.store, "issues", `${childId}.md`);
  const issueBytes = readFileSync(issuePath);
  const conflict = Buffer.from("# Unexplained ledger edit\n");
  writeFileSync(ledgerPath, conflict);
  writeFileSync(stage, Buffer.from(ledger.data, "base64").subarray(0, 1), { flag: "wx" });
  const stageBytes = readFileSync(stage);
  const result = invoke(f, "get", { id: childId });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /conflict.*issued-ids\.md/i);
  assert.deepEqual(readFileSync(ledgerPath), conflict);
  assert.deepEqual(readFileSync(issuePath), issueBytes);
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readFileSync(stage), stageBytes);
});

test("replay accepts fully published targets with a leftover incomplete stage", { skip, timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const { parent, childId } = await interruptReservation(f);
  const { ledger, stage } = journalFixture(f);
  const image = Buffer.from(ledger.data, "base64");
  writeFileSync(join(f.store, ledger.path), image);
  writeFileSync(stage, image.subarray(0, 1), { flag: "wx" });
  assertRecovered(f, parent, childId);
});
