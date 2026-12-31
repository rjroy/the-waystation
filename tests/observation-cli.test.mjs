import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { runIssueOperationLocked } from "../src/issue-store.mjs";
import { startService } from "../src/service-socket.mjs";
import { withStoreLock } from "../src/store-init.mjs";
import { readSnapshot } from "../src/work-query.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
const exec = promisify(execFile);

function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory()
      ? snapshot(join(path, entry.name)) : readFileSync(join(path, entry.name), "utf8")]));
}

async function fixture(t) {
  const directory = mkdtempSync("/tmp/opencode/ws-observation-");
  let daemon;
  let closeHttps;
  t.after(async () => {
    try {
      try {
        await closeHttps?.();
      } finally {
        if (daemon?.listening) {
          daemon.stopWorkers();
          await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const store = join(directory, "store");
  const env = { PATH: process.env.PATH, HOME: directory, WAYSTATION_STORE: store };
  function run(executable, args) {
    const result = spawnSync(executable, args, {
      cwd: directory, env: { ...env, WAYSTATION_MODE: "local" }, encoding: "utf8", timeout: 10000,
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
  const socket = join(directory, "service.sock");
  daemon = await startService({ store, socket, observationWrite: true });
  const { url, caFile, close } = await startHttpsFixture(t, directory, { socket });
  closeHttps = close;
  async function invoke(args, overrides = {}) {
    const projectFlag = args.indexOf("--project");
    const project = projectFlag < 0 ? "alpha" : args[projectFlag + 1];
    try {
      const output = await exec(process.execPath, [admin, "observation", ...args], {
        cwd: directory, env: { ...env, WAYSTATION_URL: url, WAYSTATION_PROJECT: project,
          NODE_EXTRA_CA_CERTS: caFile, ...overrides }, timeout: 10000,
      });
      return { status: 0, ...output };
    } catch (error) {
      assert.equal(error.signal, null, error.message);
      assert.equal(error.code, 1, error.message);
      assert.doesNotMatch(error.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
      return { status: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  }
  const json = async (...args) => JSON.parse(ok(await invoke(args)));
  const issue = (operation, request) => withStoreLock(store, () => runIssueOperationLocked(store, operation, request));
  return { directory, store, invoke, json, issue, url };
}

function refused(result) {
  assert.notEqual(result.status, 0, `command unexpectedly succeeded: ${result.stdout}`);
}

test("observation CLI uses the scoped HTTPS authority, not a local store", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.json("projects")).projects, ["alpha"]);
  const explicit = await f.invoke(["--service-url", f.url, "--service-project", "beta", "projects"], {
    WAYSTATION_URL: undefined, WAYSTATION_PROJECT: undefined, WAYSTATION_STORE: join(f.directory, "absent-store"),
  });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.deepEqual(JSON.parse(explicit.stdout).projects, ["beta"]);
  assert.deepEqual(await f.json("list", "--project", "alpha"), { observations: [] });
  const text = `  Maybe "retry" hides $error; $(literal) & [details]?  `;
  const alpha = await f.json("create", "--project", "alpha", "--text", text);
  const beta = await f.json("create", "--project", "beta", "--text", "Beta observation");
  const normal = f.issue("create", { project: "alpha", type: "task", name: "Ordinary task" });
  assert.equal(alpha.name, text);
  assert.equal(alpha.status, "observation");
  assert.ok(alpha.id);
  assert.ok(alpha.revision);
  assert.deepEqual(await f.json("get", "--project", "alpha", "--id", alpha.id), alpha);
  assert.deepEqual((await f.json("list", "--project", "alpha")).observations.map((row) => row.id), [alpha.id]);
  assert.deepEqual((await f.json("list", "--project", "beta")).observations.map((row) => row.id), [beta.id]);
  const work = readSnapshot(f.store, join(f.directory, "alpha"));
  assert.ok(work.ready.some((row) => row.id === normal.id));
  assert.ok(!work.ready.some((row) => row.id === alpha.id));
  assert.ok(!work.inProgress.some((row) => row.id === alpha.id));
});

test("patch requires current revision and selected observation, with explicit transitions", async (t) => {
  const f = await fixture(t);
  const alpha = await f.json("create", "--project", "alpha", "--text", "Original");
  const beta = await f.json("create", "--project", "beta", "--text", "Other project");
  const edited = await f.json("patch", "--project", "alpha", "--id", alpha.id,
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
  ]) refused(await f.invoke(args));
  assert.deepEqual(snapshot(f.store), before);
  const opened = await f.json("patch", "--project", "alpha", "--id", alpha.id,
    "--revision", String(edited.revision), "--status", "open");
  assert.equal(opened.status, "open");
  assert.equal(opened.name, edited.name);
  const closed = await f.json("patch", "--project", "beta", "--id", beta.id,
    "--revision", String(beta.revision), "--status", "closed");
  assert.equal(closed.status, "closed");
  assert.deepEqual(await f.json("list", "--project", "alpha"), { observations: [] });
  assert.deepEqual(await f.json("list", "--project", "beta"), { observations: [] });
  const after = snapshot(f.store);
  for (const row of [opened, closed]) {
    const project = row.id === opened.id ? "alpha" : "beta";
    refused(await f.invoke(["get", "--project", project, "--id", row.id]));
    refused(await f.invoke(["patch", "--project", project, "--id", row.id,
      "--revision", String(row.revision), "--text", "not an observation"]));
  }
  assert.deepEqual(snapshot(f.store), after);
});

test("human text rejects blank, multiline and control characters without writes", async (t) => {
  const f = await fixture(t);
  const row = await f.json("create", "--project", "alpha", "--text", "Safe");
  const before = snapshot(f.store);
  for (const text of ["", "   ", "first\nsecond", "first\rsecond", "tab\ttext", "escape\u001btext", "delete\u007ftext"]) {
    refused(await f.invoke(["create", "--project", "alpha", "--text", text]));
    refused(await f.invoke(["patch", "--project", "alpha", "--id", row.id, "--revision", String(row.revision), "--text", text]));
  }
  assert.deepEqual(snapshot(f.store), before);
});

test("patch atomically edits literal text and promotes an observation", async (t) => {
  const f = await fixture(t);
  const original = await f.json("create", "--project", "alpha", "--text", "Original observation");
  const text = `Promote "retry"; $(literal) & [details]?`;
  const promoted = await f.json("patch", "--project", "alpha", "--id", original.id,
    "--revision", String(original.revision), "--text", text, "--status", "open");
  assert.equal(promoted.id, original.id);
  assert.equal(promoted.name, text);
  assert.equal(promoted.status, "open");
  assert.notEqual(promoted.revision, original.revision);
  assert.deepEqual(f.issue("get", { id: original.id }), promoted);
  const before = snapshot(f.store);
  refused(await f.invoke(["patch", "--project", "alpha", "--id", original.id,
    "--revision", String(original.revision), "--text", "Stale edit", "--status", "closed"]));
  assert.deepEqual(snapshot(f.store), before);
  assert.deepEqual(f.issue("get", { id: original.id }), promoted);
});

test("summary format projects only the five transport fields while detail retains issue content", async (t) => {
  const f = await fixture(t);
  const original = f.issue("create", {
    project: "alpha", type: "task", status: "observation", name: "Existing observation",
    description: "Existing body content", notes: "Existing notes content",
  });
  const fields = ({ id, project, name, status, revision }) => ({ id, project, name, status, revision });
  const full = await f.json("get", "--project", "alpha", "--id", original.id);
  assert.equal(full.description, "Existing body content");
  assert.equal(full.notes, "Existing notes content");
  const expectedList = { observations: [fields(full)] };
  assert.deepEqual(await f.json("list", "--project", "alpha"), expectedList);
  assert.deepEqual(await f.json("--format", "summary", "projects"), await f.json("projects"));
  assert.deepEqual(await f.json("--format", "summary", "list", "--project", "alpha"), expectedList);
  assert.deepEqual(await f.json("--format", "summary", "get", "--project", "alpha", "--id", original.id), fields(full));

  const patched = await f.json("--format", "summary", "patch", "--project", "alpha", "--id", original.id,
    "--revision", String(full.revision), "--text", "Edited observation");
  const current = await f.json("get", "--project", "alpha", "--id", original.id);
  assert.deepEqual(patched, fields(current));
  assert.equal(current.description, full.description);
  assert.equal(current.notes, full.notes);
  const fullPatch = await f.json("patch", "--project", "alpha", "--id", original.id,
    "--revision", String(current.revision), "--text", "Edited again");
  assert.equal(fullPatch.description, full.description);
  assert.equal(fullPatch.notes, full.notes);
  const created = await f.json("--format", "summary", "create", "--project", "beta", "--text", "New observation");
  assert.deepEqual(created, fields(await f.json("get", "--project", "beta", "--id", created.id)));
});

test("overview is empty when the selected project has no observations", async (t) => {
  const f = await fixture(t);
  f.issue("create", { project: "alpha", type: "task", name: "Ordinary work" });
  f.issue("create", { project: "beta", type: "task", status: "observation", name: "Other project" });
  assert.deepEqual(await f.json("overview"), { observations: [], total: 0 });
});

test("overview is compact, bounded, and deterministic within the selected project", async (t) => {
  const f = await fixture(t);
  const alpha = [];
  for (let i = 0; i < 9; i++) {
    alpha.push(f.issue("create", {
      project: "alpha", type: "task", status: "observation", name: `Alpha ${i}`,
      description: "Body omitted from overview", notes: "Notes omitted from overview",
    }));
  }
  for (let i = 0; i < 3; i++) {
    f.issue("create", { project: "beta", type: "task", status: "observation", name: `Beta ${i}` });
  }
  f.issue("create", { project: "beta", type: "task", name: "Ordinary work" });
  const result = await f.json("overview");
  assert.equal(result.total, 9);
  assert.equal(result.observations.length, 8);
  assert.deepEqual(result, await f.json("overview"));
  assert.deepEqual(result.observations.map((row) => row.id),
    alpha.map(({ id }) => id).sort((a, b) => a.localeCompare(b)).slice(0, 8));
  assert.equal(new Set(result.observations.map((row) => row.id)).size, 8);
  for (const row of result.observations) {
    assert.deepEqual(Object.keys(row).sort(), ["id", "name", "project", "revision", "status"]);
    assert.equal(row.project, "alpha");
    assert.equal(row.status, "observation");
    assert.ok(row.id);
    assert.ok(row.revision);
  }
});

test("overview truncates long Unicode titles without altering scoped reads", async (t) => {
  const f = await fixture(t);
  const name = `${"a".repeat(254)}😀${"🌱".repeat(60)} literal punctuation!`;
  const issue = f.issue("create", { project: "alpha", type: "task", status: "observation", name });
  const result = await f.json("overview");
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
  assert.equal((await f.json("get", "--project", "alpha", "--id", issue.id)).name, name);
  assert.equal((await f.json("list", "--project", "alpha")).observations[0].name, name);
});

test("observation reads accept an explicit project, writes require a pin, and all commands respect pins and reject store overrides", async (t) => {
  const f = await fixture(t);
  const row = await f.json("create", "--project", "alpha", "--text", "Safe");
  const before = snapshot(f.store);
  const reads = [
    ["list", "--project", "alpha"], ["get", "--project", "alpha", "--id", row.id],
  ];
  const writes = [
    ["create", "--project", "alpha", "--text", "No remote write"],
    ["patch", "--project", "alpha", "--id", row.id, "--revision", String(row.revision), "--status", "open"],
  ];
  const scoped = [...reads, ...writes];
  for (const args of reads) {
    const result = await f.invoke(args, { WAYSTATION_PROJECT: undefined });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), await f.json(...args));
  }
  for (const [project, commands] of [[undefined, writes], ["beta", scoped]]) {
    for (const args of commands) {
      const result = await f.invoke(args, { WAYSTATION_PROJECT: project });
      refused(result);
      assert.match(result.stderr, /WAYSTATION_PROJECT/);
    }
  }
  for (const args of [["projects"], ["overview"], ...scoped]) {
    const result = await f.invoke(["--store", f.store, ...args]);
    refused(result);
    assert.match(result.stderr, /invalid observation (?:command or options|store)/i);
  }
  assert.deepEqual(snapshot(f.store), before);
});
