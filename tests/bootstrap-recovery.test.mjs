import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/waystation.mjs");

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "waystation-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const cwd = join(directory, "cwd");
  mkdirSync(cwd);
  const env = { ...process.env, WAYSTATION_STORE: store };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  function repo(name) {
    const path = join(directory, name);
    mkdirSync(path);
    const result = spawnSync("git", ["init", "-q", path], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, `fixture git init failed: ${result.error ?? result.stderr}`);
    return path;
  }
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.signal, null, `CLI terminated by ${result.signal}`);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
    return result;
  }
  return { store, repo, run };
}

function success(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
}

function refused(result) {
  assert.notEqual(result.status, 0, "corrupt store unexpectedly accepted a write");
  assert.match(`${result.stdout}\n${result.stderr}`, /invalid|damag|corrupt|metadata|record/i);
}

function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const child = join(path, entry.name);
      assert.ok(entry.isFile() || entry.isDirectory(), `unexpected entry: ${child}`);
      return [entry.name, entry.isDirectory() ? snapshot(child) : readFileSync(child).toString("hex")];
    }));
}

test("registration recovers a published writer temp left by an interrupted cleanup", (t) => {
  const { store, repo, run } = fixture(t);
  const first = repo("first");
  const second = repo("second");
  success(run("init"));
  success(run("register", "alpha", first));
  const projects = join(store, "projects");
  const published = join(projects, "alpha.md");
  const original = readFileSync(published);
  const temp = join(projects, ".waystation-01234567-89ab-4cde-8fab-0123456789ab.tmp");
  // Publication links the temporary file to its final name before unlinking it.
  linkSync(published, temp);
  success(run("register", "beta", second));
  assert.deepEqual(readFileSync(published), original, "recovery must preserve the published record");
  assert.equal(existsSync(temp), false, "recovery must remove the abandoned writer temp");
  assert.ok(existsSync(join(projects, "beta.md")), "registration must continue after recovery");
});

test("retrying the published registration clears its verified abandoned temp", (t) => {
  const { store, repo, run } = fixture(t);
  const project = repo("project");
  success(run("init"));
  success(run("register", "alpha", project));
  const projects = join(store, "projects");
  const published = join(projects, "alpha.md");
  const original = readFileSync(published);
  const temp = join(projects, ".waystation-01234567-89ab-4cde-8fab-0123456789ab.tmp");
  linkSync(published, temp);
  const result = run("register", "alpha", project);
  if (result.status !== 0) {
    assert.match(`${result.stdout}\n${result.stderr}`, /already|registered|duplicate/i);
  }
  assert.equal(existsSync(temp), false, "retry must clear the verified temp even when registration already exists");
  assert.deepEqual(readFileSync(published), original, "retry must preserve the published record");
  assert.deepEqual(readdirSync(projects).sort(), ["alpha.md"], "no temporary record may remain to block readers");
});

test("identical but independently created temp is not erased", (t) => {
  const { store, repo, run } = fixture(t);
  const project = repo("project");
  success(run("init"));
  success(run("register", "alpha", project));
  const projects = join(store, "projects");
  const published = join(projects, "alpha.md");
  const temp = join(projects, ".waystation-01234567-89ab-4cde-8fab-0123456789ab.tmp");
  writeFileSync(temp, readFileSync(published), { flag: "wx" });
  const before = snapshot(store);
  const result = run("register", "alpha", project);
  assert.notEqual(result.status, 0, "unverified temp must not be silently accepted");
  assert.deepEqual(snapshot(store), before, "unverified temp and published data must remain unchanged");
});

test("malformed project records block registration without mutation", (t) => {
  const { store, repo, run } = fixture(t);
  const project = repo("project");
  success(run("init"));
  writeFileSync(join(store, "projects", "broken.md"), "---\nslug: broken\n");
  const before = snapshot(store);
  refused(run("register", "alpha", project));
  assert.deepEqual(snapshot(store), before);
});

for (const [name, header] of [["issued-ids.md", "# Issued IDs\n"], ["workers.md", "# Workers\n"]]) {
  test(`malformed ${name} body blocks registration without mutation`, (t) => {
    const { store, repo, run } = fixture(t);
    const project = repo("project");
    success(run("init"));
    writeFileSync(join(store, name), `${header}\0not valid metadata\n`);
    const before = snapshot(store);
    refused(run("register", "alpha", project));
    assert.deepEqual(snapshot(store), before);
  });
}
