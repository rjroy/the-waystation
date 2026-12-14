import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fixture(t, checkoutStore, checkoutName = "checkout") {
  const directory = mkdtempSync("/tmp/opencode/waystation-allocator-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const checkout = join(directory, checkoutName);
  mkdirSync(checkout);
  const project = join(directory, "project");
  mkdirSync(project);
  const store = checkoutStore ? join(checkout, "data") : join(directory, "store");
  const env = {
    PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", WAYSTATION_STORE: store,
  };
  const run = (program, args, input, cwd = checkout) => {
    const result = spawnSync(program, args, { cwd, env, input, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  };
  const ok = (result) => {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const git = (...args) => ok(run("git", args)).trim();
  const cli = (name, args) => run(process.execPath, [join(source, "bin", name), ...args]);
  const admin = (...args) => cli("waystation.mjs", args);
  git("init", "-q");
  git("config", "user.name", "Allocator Test");
  git("config", "user.email", "allocator@example.invalid");
  ok(run("git", ["init", "-q"], undefined, project));
  ok(admin("init"));
  ok(admin("register", "alpha", project));
  const create = (fields = {}, cwd = checkout) => run(process.execPath, [join(source, "bin", "waystation-issue.mjs"), "create"], JSON.stringify({
    project: "alpha", type: "task", name: "Allocator fixture", ...fields,
  }), cwd);
  const commitStore = () => {
    git("add", "--all", "--", "data");
    git("commit", "-qm", "Store fixture");
  };
  return { store, project, ok, git, admin, create, commitStore };
}

function image(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory() ? image(join(path, entry.name)) : readFileSync(join(path, entry.name))]));
}

test("a ledger reservation present only in Git history blocks allocation and project rename", (t) => {
  const f = fixture(t, true);
  const parent = JSON.parse(f.ok(f.create()));
  const ledgerPath = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledgerPath);
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  assert.equal(child.id, `${parent.id}.1`);
  f.commitStore();
  const committed = f.git("show", "HEAD:data/issued-ids.md");
  assert.ok(committed.split("\n").includes(`- ${child.id}`), "the commit must record the child reservation");
  const tip = f.git("rev-parse", "HEAD");

  // Roll the live store back: the reservation evidence now exists only in Git.
  unlinkSync(join(f.store, "issues", `${child.id}.md`));
  writeFileSync(ledgerPath, beforeChild);
  const before = image(f.store);
  const result = f.create({ parent: parent.id, name: "Must not reuse child ID" }, f.project);
  assert.notEqual(result.status, 0, "allocation must refuse the rolled-back reservation");
  assert.match(`${result.stdout}\n${result.stderr}`, /ledger|rollback|issued|missing|recover/i);
  assert.deepEqual(image(f.store), before, "refusal must not mutate the store");
  assert.equal(f.git("rev-parse", "HEAD"), tip);

  const rename = f.admin("rename-project", "alpha", "ap");
  assert.notEqual(rename.status, 0, "project rename must refuse the rolled-back reservation");
  assert.match(`${rename.stdout}\n${rename.stderr}`, /ledger|rollback|issued|missing|recover/i);
  assert.deepEqual(image(f.store), before, "a refused rename must not mutate the store");

  // Committing the rolled-back image cannot remove evidence in older commits.
  f.commitStore();
  const afterRollbackCommit = f.git("rev-parse", "HEAD");
  assert.notEqual(afterRollbackCommit, tip);
  const retry = f.create({ parent: parent.id, name: "Must not reuse child ID" }, f.project);
  assert.notEqual(retry.status, 0);
  assert.match(`${retry.stdout}\n${retry.stderr}`, /ledger|rollback|issued|missing|recover/i);
  assert.deepEqual(image(f.store), before);
  assert.equal(f.git("rev-parse", "HEAD"), afterRollbackCommit);
});

test("a store outside a checkout allocates normally", (t) => {
  const f = fixture(t, false);
  const parent = JSON.parse(f.ok(f.create()));
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  assert.equal(child.id, `${parent.id}.1`);
  assert.ok(readFileSync(join(f.store, "issued-ids.md"), "utf8").split("\n").includes(`- ${child.id}`));
});

test("allocation refuses an issue whose reservation was rolled back out of the ledger", (t) => {
  const f = fixture(t, true);
  const parent = JSON.parse(f.ok(f.create()));
  const ledgerPath = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledgerPath);
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  writeFileSync(ledgerPath, beforeChild);
  const before = image(f.store);
  const result = f.create({ parent: parent.id }, f.project);
  assert.notEqual(result.status, 0, `allocation must refuse orphan issue ${child.id}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /ledger|reserv|issued|invalid|recover/i);
  assert.equal(f.git("rev-list", "--all"), "", "a refused write must not create a commit");
  assert.deepEqual(image(f.store), before);
});

test("allocation reads Git history when the checkout directory ends in a space", (t) => {
  const f = fixture(t, true, "checkout ");
  const parent = JSON.parse(f.ok(f.create({}, f.project)));
  f.commitStore();
  const child = JSON.parse(f.ok(f.create({ parent: parent.id }, f.project)));
  assert.equal(child.id, `${parent.id}.1`);
  f.commitStore();
  assert.ok(f.git("show", "HEAD:data/issued-ids.md").split("\n").includes(`- ${child.id}`));
});
