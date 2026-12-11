import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readSnapshot } from "../src/work-query.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
const issueCli = join(root, "bin", "waystation-issue.mjs");

function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory()
      ? snapshot(join(path, entry.name)) : readFileSync(join(path, entry.name), "utf8")]));
}

function fixture(t) {
  const directory = mkdtempSync("/tmp/opencode/ws-observation-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const key of ["WAYSTATION_SOCKET", "WAYSTATION_URL", "WAYSTATION_TEST_PAUSE_AT", "GIT_DIR", "GIT_WORK_TREE"]) delete env[key];
  function run(executable, args, overrides = {}, input) {
    const result = spawnSync(executable, args, {
      cwd: directory, env: { ...env, ...overrides }, input, encoding: "utf8", timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
    return result;
  }
  function ok(result) {
    assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  }
  for (const slug of ["alpha", "beta"]) {
    const repo = join(directory, slug);
    mkdirSync(repo);
    ok(run("git", ["init", "-q", repo]));
  }
  ok(run(process.execPath, [admin, "init"]));
  for (const slug of ["alpha", "beta"]) {
    ok(run(process.execPath, [admin, "register", slug, join(directory, slug)]));
  }
  const invoke = (args, overrides = {}) => run(process.execPath, [admin, "observation", ...args], overrides);
  const json = (...args) => JSON.parse(ok(invoke(args)));
  const issue = (operation, request) => JSON.parse(ok(run(process.execPath, [issueCli, operation], {}, JSON.stringify(request))));
  return { directory, store, invoke, json, issue };
}

function refused(result) {
  assert.notEqual(result.status, 0, `command unexpectedly succeeded: ${result.stdout}`);
}

test("observation CLI uses registered projects, explicit store, and legacy store fallback", (t) => {
  const f = fixture(t);
  assert.deepEqual(f.json("projects").projects.sort(), ["alpha", "beta"]);
  assert.deepEqual(f.json("--store", f.store, "projects").projects.sort(), ["alpha", "beta"]);
  const explicit = f.invoke(["--store", f.store, "projects"], { WAYSTATION_STORE: join(f.directory, "absent-store") });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.deepEqual(JSON.parse(explicit.stdout).projects.sort(), ["alpha", "beta"]);
  assert.deepEqual(f.json("list", "--project", "alpha"), { observations: [] });
  const text = `  Maybe "retry" hides $error; $(literal) & [details]?  `;
  const alpha = f.json("--store", f.store, "create", "--project", "alpha", "--text", text);
  const beta = f.json("create", "--project", "beta", "--text", "Beta observation");
  const normal = f.issue("create", { project: "alpha", type: "task", name: "Ordinary task" });
  assert.equal(alpha.name, text);
  assert.equal(alpha.status, "observation");
  assert.ok(alpha.id);
  assert.ok(alpha.revision);
  assert.deepEqual(f.json("get", "--project", "alpha", "--id", alpha.id), alpha);
  assert.deepEqual(f.json("list", "--project", "alpha").observations.map((row) => row.id), [alpha.id]);
  assert.deepEqual(f.json("list", "--project", "beta").observations.map((row) => row.id), [beta.id]);
  const work = readSnapshot(f.store, join(f.directory, "alpha"));
  assert.ok(work.ready.some((row) => row.id === normal.id));
  assert.ok(!work.ready.some((row) => row.id === alpha.id));
  assert.ok(!work.inProgress.some((row) => row.id === alpha.id));
});

test("patch requires current revision and selected observation, with explicit transitions", (t) => {
  const f = fixture(t);
  const alpha = f.json("create", "--project", "alpha", "--text", "Original");
  const beta = f.json("create", "--project", "beta", "--text", "Other project");
  const edited = f.json("patch", "--project", "alpha", "--id", alpha.id,
    "--revision", String(alpha.revision), "--text", "Edited: 'literal' #1!");
  assert.equal(edited.name, "Edited: 'literal' #1!");
  assert.equal(edited.status, "observation");
  assert.notEqual(edited.revision, alpha.revision);
  const before = snapshot(f.store);
  for (const args of [
    ["get", "--project", "beta", "--id", alpha.id],
    ["get", "--project", "unknown", "--id", alpha.id],
    ["patch", "--project", "beta", "--id", alpha.id, "--revision", String(edited.revision), "--text", "wrong"],
    ["patch", "--project", "alpha", "--id", beta.id, "--revision", String(beta.revision), "--status", "open"],
    ["patch", "--project", "alpha", "--id", alpha.id, "--revision", String(alpha.revision), "--status", "open"],
    ["patch", "--project", "alpha", "--id", alpha.id, "--revision", String(edited.revision)],
    ["patch", "--project", "alpha", "--id", alpha.id, "--text", "missing revision"],
    ["patch", "--project", "alpha", "--id", alpha.id, "--revision", String(edited.revision), "--status", "in-progress"],
    ["list", "--project", "unknown"],
    ["create", "--project", "unknown", "--text", "wrong project"],
    ["list"],
  ]) refused(f.invoke(args));
  assert.deepEqual(snapshot(f.store), before);
  const opened = f.json("patch", "--project", "alpha", "--id", alpha.id,
    "--revision", String(edited.revision), "--status", "open");
  assert.equal(opened.status, "open");
  assert.equal(opened.name, edited.name);
  const closed = f.json("patch", "--project", "beta", "--id", beta.id,
    "--revision", String(beta.revision), "--status", "closed");
  assert.equal(closed.status, "closed");
  assert.deepEqual(f.json("list", "--project", "alpha"), { observations: [] });
  assert.deepEqual(f.json("list", "--project", "beta"), { observations: [] });
  const after = snapshot(f.store);
  for (const row of [opened, closed]) {
    const project = row.id === opened.id ? "alpha" : "beta";
    refused(f.invoke(["get", "--project", project, "--id", row.id]));
    refused(f.invoke(["patch", "--project", project, "--id", row.id,
      "--revision", String(row.revision), "--text", "not an observation"]));
  }
  assert.deepEqual(snapshot(f.store), after);
});

test("human text rejects blank, multiline and control characters without writes", (t) => {
  const f = fixture(t);
  const row = f.json("create", "--project", "alpha", "--text", "Safe");
  const before = snapshot(f.store);
  for (const text of ["", "   ", "first\nsecond", "first\rsecond", "tab\ttext", "escape\u001btext", "delete\u007ftext"]) {
    refused(f.invoke(["create", "--project", "alpha", "--text", text]));
    refused(f.invoke(["patch", "--project", "alpha", "--id", row.id, "--revision", String(row.revision), "--text", text]));
  }
  refused(f.invoke(["--store", "relative-store", "projects"]));
  assert.deepEqual(snapshot(f.store), before);
});

test("patch atomically edits literal text and promotes an observation", (t) => {
  const f = fixture(t);
  const original = f.json("create", "--project", "alpha", "--text", "Original observation");
  const text = `Promote "retry"; $(literal) & [details]?`;
  const promoted = f.json("patch", "--project", "alpha", "--id", original.id,
    "--revision", String(original.revision), "--text", text, "--status", "open");
  assert.equal(promoted.id, original.id);
  assert.equal(promoted.name, text);
  assert.equal(promoted.status, "open");
  assert.notEqual(promoted.revision, original.revision);
  assert.deepEqual(f.issue("get", { id: original.id }), promoted);
  const before = snapshot(f.store);
  refused(f.invoke(["patch", "--project", "alpha", "--id", original.id,
    "--revision", String(original.revision), "--text", "Stale edit", "--status", "closed"]));
  assert.deepEqual(snapshot(f.store), before);
  assert.deepEqual(f.issue("get", { id: original.id }), promoted);
});

test("summary format projects only the five transport fields while default rows retain issue content", (t) => {
  const f = fixture(t);
  const original = f.issue("create", {
    project: "alpha", type: "task", status: "observation", name: "Existing observation",
    description: "Existing body content", notes: "Existing notes content",
  });
  const fields = ({ id, project, name, status, revision }) => ({ id, project, name, status, revision });
  const full = f.json("get", "--project", "alpha", "--id", original.id);
  assert.equal(full.description, "Existing body content");
  assert.equal(full.notes, "Existing notes content");
  assert.deepEqual(f.json("list", "--project", "alpha").observations, [full]);
  assert.deepEqual(f.json("--format", "summary", "projects"), f.json("projects"));
  assert.deepEqual(f.json("--store", f.store, "--format", "summary", "list", "--project", "alpha"),
    { observations: [fields(full)] });
  assert.deepEqual(f.json("--format", "summary", "get", "--project", "alpha", "--id", original.id), fields(full));

  const patched = f.json("--format", "summary", "patch", "--project", "alpha", "--id", original.id,
    "--revision", String(full.revision), "--text", "Edited observation");
  const current = f.json("get", "--project", "alpha", "--id", original.id);
  assert.deepEqual(patched, fields(current));
  assert.equal(current.description, full.description);
  assert.equal(current.notes, full.notes);
  const fullPatch = f.json("patch", "--project", "alpha", "--id", original.id,
    "--revision", String(current.revision), "--text", "Edited again");
  assert.equal(fullPatch.description, full.description);
  assert.equal(fullPatch.notes, full.notes);
  const created = f.json("--format", "summary", "create", "--project", "beta", "--text", "New observation");
  assert.deepEqual(created, fields(f.json("get", "--project", "beta", "--id", created.id)));
});

test("overview is empty when no registered project has observations", (t) => {
  const f = fixture(t);
  f.issue("create", { project: "alpha", type: "task", name: "Ordinary work" });
  assert.deepEqual(f.json("overview"), { observations: [], total: 0 });
});

test("overview is compact, bounded, and deterministically interleaves projects", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 9; i++) {
    f.issue("create", {
      project: "alpha", type: "task", status: "observation", name: `Alpha ${i}`,
      description: "Body omitted from overview", notes: "Notes omitted from overview",
    });
  }
  for (let i = 0; i < 3; i++) {
    f.issue("create", { project: "beta", type: "task", status: "observation", name: `Beta ${i}` });
  }
  f.issue("create", { project: "beta", type: "task", name: "Ordinary work" });
  const result = f.json("overview");
  assert.equal(result.total, 12);
  assert.equal(result.observations.length, 8);
  assert.deepEqual(result, f.json("--store", f.store, "overview"));
  assert.deepEqual(result, f.json("overview"));
  assert.deepEqual(result.observations.slice(0, 6).map((row) => row.project),
    ["alpha", "beta", "alpha", "beta", "alpha", "beta"]);
  assert.equal(new Set(result.observations.map((row) => row.id)).size, 8);
  for (const row of result.observations) {
    assert.deepEqual(Object.keys(row).sort(), ["id", "name", "project", "revision", "status"]);
    assert.equal(row.status, "observation");
    assert.ok(row.id);
    assert.ok(row.revision);
  }
});

test("overview truncates long Unicode titles without altering scoped reads", (t) => {
  const f = fixture(t);
  const name = `${"a".repeat(254)}😀${"🌱".repeat(60)} literal punctuation!`;
  const issue = f.issue("create", { project: "alpha", type: "task", status: "observation", name });
  const result = f.json("overview");
  assert.equal(result.total, 1);
  assert.equal(result.observations.length, 1);
  const preview = result.observations[0].name;
  assert.ok(Array.from(preview).length <= 256);
  assert.match(preview, /(?:…|\.{3})$/u);
  const prefix = preview.replace(/(?:…|\.{3})$/u, "");
  assert.ok(name.startsWith(prefix));
  assert.ok(Array.from(preview).every((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint < 0xd800 || codePoint > 0xdfff;
  }), "preview must not contain unpaired surrogates");
  assert.equal(f.json("get", "--project", "alpha", "--id", issue.id).name, name);
  assert.equal(f.json("list", "--project", "alpha").observations[0].name, name);
});

test("service observation rejects unconfigured project enumeration and explicit store overrides", (t) => {
  const f = fixture(t);
  const row = f.json("create", "--project", "alpha", "--text", "Safe");
  const before = snapshot(f.store);
  const overrides = {
    WAYSTATION_MODE: "service", WAYSTATION_SOCKET: join(f.directory, "absent.sock"), WAYSTATION_PROJECT: "alpha",
  };
  const projects = f.invoke(["projects"], { ...overrides, WAYSTATION_PROJECT: "" });
  refused(projects);
  assert.match(projects.stderr, /WAYSTATION_PROJECT/);
  for (const args of [
    ["projects"], ["overview"], ["list", "--project", "alpha"], ["get", "--project", "alpha", "--id", row.id],
    ["create", "--project", "alpha", "--text", "No remote write"],
    ["patch", "--project", "alpha", "--id", row.id, "--revision", String(row.revision), "--status", "open"],
  ]) {
    const result = f.invoke(["--store", f.store, ...args], overrides);
    refused(result);
    assert.equal(result.stderr.trim(), "waystation: Invalid observation store; service mode does not allow a store override");
  }
  assert.deepEqual(snapshot(f.store), before);
});
