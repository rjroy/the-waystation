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
  git("init", "-q");
  git("config", "user.name", "Allocator Test");
  git("config", "user.email", "allocator@example.invalid");
  ok(run("git", ["init", "-q"], undefined, project));
  ok(cli("waystation.mjs", ["init"]));
  ok(cli("waystation.mjs", ["register", "alpha", project]));
  const create = (fields = {}, cwd = checkout) => run(process.execPath, [join(source, "bin", "waystation-issue.mjs"), "create"], JSON.stringify({
    project: "alpha", type: "task", name: "Allocator fixture", ...fields,
  }), cwd);
  return { checkout, store, project, run, ok, git, cli, create };
}

function image(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory() ? image(join(path, entry.name)) : readFileSync(join(path, entry.name))]));
}

test("a rolled-back ledger reservation blocks allocation and checkpoint", (t) => {
  const f = fixture(t, true);
  const parent = JSON.parse(f.ok(f.create()));
  const ledgerPath = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledgerPath);
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  assert.equal(child.id, `${parent.id}.1`);
  f.ok(f.cli("waystation-backup.mjs", ["checkpoint"]));
  const committed = f.git("show", "HEAD:data/issued-ids.md");
  assert.ok(committed.split("\n").includes(`- ${child.id}`), "the checkpoint must commit the child reservation");
  const tip = f.git("rev-parse", "HEAD");

  // Roll the live store back below the checkpoint: the reservation evidence
  // now exists only in Git history.
  unlinkSync(join(f.store, "issues", `${child.id}.md`));
  writeFileSync(ledgerPath, beforeChild);
  const before = image(f.store);
  const result = f.create({ parent: parent.id, name: "Must not reuse child ID" }, f.project);
  assert.notEqual(result.status, 0, "allocation must refuse the rolled-back reservation");
  assert.match(`${result.stdout}\n${result.stderr}`, /ledger|rollback|issued|missing|recover/i);
  assert.deepEqual(image(f.store), before, "refusal must not mutate the store");
  assert.equal(f.git("rev-parse", "HEAD"), tip);

  // The checkpoint refuses too: committed history still carries the reservation,
  // so a checkpoint cannot launder a rolled-back ledger.
  const freshCheckpoint = f.cli("waystation-backup.mjs", ["checkpoint"]);
  assert.notEqual(freshCheckpoint.status, 0);
  assert.match(`${freshCheckpoint.stdout}\n${freshCheckpoint.stderr}`, /ledger|rollback|issued|missing|recover/i);
  assert.deepEqual(image(f.store), before);
  assert.equal(f.git("rev-parse", "HEAD"), tip);
});

test("a store outside a checkout allocates normally", (t) => {
  const f = fixture(t, false);
  const parent = JSON.parse(f.ok(f.create()));
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  assert.equal(child.id, `${parent.id}.1`);
  assert.ok(readFileSync(join(f.store, "issued-ids.md"), "utf8").split("\n").includes(`- ${child.id}`));
});

test("checkpoint refuses an issue whose reservation was rolled back out of the ledger", (t) => {
  const f = fixture(t, true);
  const parent = JSON.parse(f.ok(f.create()));
  const ledgerPath = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledgerPath);
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  writeFileSync(ledgerPath, beforeChild);
  const before = image(f.store);
  const result = f.cli("waystation-backup.mjs", ["checkpoint"]);
  assert.notEqual(result.status, 0, `checkpoint must refuse orphan issue ${child.id}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /ledger|reserv|issued|invalid|recover/i);
  assert.equal(f.git("rev-list", "--all"), "", "a refused checkpoint must not create a commit");
  assert.deepEqual(image(f.store), before);
});

test("allocation and checkpoint work when the checkout directory ends in a space", (t) => {
  const f = fixture(t, true, "checkout ");
  const parent = JSON.parse(f.ok(f.create({}, f.project)));
  f.ok(f.cli("waystation-backup.mjs", ["checkpoint"]));
  const child = JSON.parse(f.ok(f.create({ parent: parent.id }, f.project)));
  assert.equal(child.id, `${parent.id}.1`);
  f.ok(f.cli("waystation-backup.mjs", ["checkpoint"]));
  assert.ok(f.git("show", "HEAD:data/issued-ids.md").split("\n").includes(`- ${child.id}`));
});