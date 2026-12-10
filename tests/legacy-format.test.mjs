import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The store holds records written before the rename. The reader accepts the old
// spelling, and the next successful write upgrades a record to the current one.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
const issueCli = join(root, "bin", "waystation-issue.mjs");
const knowledgeCli = join(root, "bin", "waystation-knowledge.mjs");
const skip = !existsSync(issueCli) || !existsSync(knowledgeCli) ? "fixture CLIs not implemented" : false;

function fixture(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const env = { ...process.env, WAYSTATION_STORE: store };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const setup = (command, args) => {
    const result = spawnSync(command, args, { cwd: directory, env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture setup failed: ${result.stderr}`);
  };
  setup("git", ["init", "-q", repo]);
  setup(process.execPath, [admin, "init"]);
  setup(process.execPath, [admin, "register", "alpha", repo]);
  return { directory, store, env };
}

function invoke(f, cli, operation, request) {
  const result = spawnSync(process.execPath, [cli, operation], {
    cwd: f.directory, env: f.env, input: JSON.stringify(request), encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
  return result;
}

function ok(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

test("an issue written before the rename still reads and is upgraded on the next write", { skip }, (t) => {
  const f = fixture(t, "waystation-legacy-issue-");
  const created = ok(invoke(f, issueCli, "create", {
    project: "alpha", type: "task", name: "Legacy", description: "Description body", notes: "Notes body",
  }));
  const file = join(f.store, "issues", `${created.id}.md`);
  const written = readFileSync(file, "utf8");
  assert.match(written, /<!-- waystation:notes:[0-9a-f-]+ -->/);

  // Rewrite the record the way the pre-rename writer wrote it.
  writeFileSync(file, written.replaceAll("waystation:notes:", "projman:notes:"));

  const read = ok(invoke(f, issueCli, "get", { id: created.id }));
  assert.equal(read.description, "Description body");
  assert.equal(read.notes, "Notes body");

  const patched = ok(invoke(f, issueCli, "patch", {
    id: created.id, revision: read.revision, changes: { name: "Upgraded" },
  }));
  assert.equal(patched.name, "Upgraded");
  const upgraded = readFileSync(file, "utf8");
  assert.match(upgraded, /<!-- waystation:notes:[0-9a-f-]+ -->/);
  assert.doesNotMatch(upgraded, /projman:notes/);
});

test("knowledge written before the rename still reads as an item and is upgraded on the next write", { skip }, (t) => {
  const f = fixture(t, "waystation-legacy-knowledge-");
  const address = { scope: "alpha", path: "guide/facts.md" };
  const session = "session-project";
  ok(invoke(f, knowledgeCli, "add", { session, ...address, content: "Recorded fact" }));
  const file = join(f.store, "knowledge", address.scope, address.path);
  const written = readFileSync(file, "utf8");
  assert.match(written, /"format":"waystation-knowledge-v1"/);

  // Rewrite the record the way the pre-rename writer wrote it.
  writeFileSync(file, written.replaceAll("waystation-knowledge-v1", "projman-knowledge-v1"));

  const read = ok(invoke(f, knowledgeCli, "get", { session, ...address }));
  assert.equal(read.content, "Recorded fact");
  assert.ok(read.revision, "the item keeps a revision");

  ok(invoke(f, knowledgeCli, "patch", { session, ...address, revision: read.revision, content: "Updated fact" }));
  const upgraded = readFileSync(file, "utf8");
  assert.match(upgraded, /"format":"waystation-knowledge-v1"/);
  assert.doesNotMatch(upgraded, /projman-knowledge/);
});
