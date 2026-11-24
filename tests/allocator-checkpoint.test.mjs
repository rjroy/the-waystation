import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fixture(t, checkoutStore, checkoutName = "checkout") {
  const directory = mkdtempSync("/tmp/opencode/projman-allocator-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const checkout = join(directory, checkoutName);
  mkdirSync(checkout);
  const project = join(directory, "project");
  mkdirSync(project);
  const store = checkoutStore ? join(checkout, "data") : join(directory, "store");
  const env = {
    PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", PROJMAN_STORE: store,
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
  const cli = (name, args, input) => run(process.execPath, [join(source, "bin", name), ...args], input);
  git("init", "-q");
  git("config", "user.name", "Allocator Test");
  git("config", "user.email", "allocator@example.invalid");
  ok(run("git", ["init", "-q"], undefined, project));
  ok(cli("projman.mjs", ["init"]));
  ok(cli("projman.mjs", ["register", "alpha", project]));
  const create = (fields = {}, cwd = checkout) => run(process.execPath, [join(source, "bin", "projman-issue.mjs"), "create"], JSON.stringify({
    project: "alpha", type: "task", name: "Allocator fixture", ...fields,
  }), cwd);
  return { checkout, store, project, run, ok, git, cli, create };
}

function image(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory() ? image(join(path, entry.name)) : readFileSync(join(path, entry.name))]));
}

test("a checkpointed child reservation missing from both live ledger and records blocks allocation", (t) => {
  const f = fixture(t, true);
  const parent = JSON.parse(f.ok(f.create()));
  const ledgerPath = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledgerPath);
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  assert.equal(child.id, `${parent.id}.1`);
  f.ok(f.cli("projman-backup.mjs", ["checkpoint"]));
  const tip = f.git("rev-parse", "refs/projman/backup");

  // Verify through the same public loader used for trusted checkpoint evidence.
  const moduleUrl = pathToFileURL(join(source, "src", "backup.mjs")).href;
  const script = `import { readVerifiedCheckpoint } from ${JSON.stringify(moduleUrl)};
    const { files } = readVerifiedCheckpoint(process.env.PROJMAN_STORE, "refs/projman/backup");
    process.stdout.write(JSON.stringify({
      ledger: files.get("issued-ids.md").toString("utf8"),
      child: files.has(${JSON.stringify(`issues/${child.id}.md`)})
    }));`;
  const checkpoint = JSON.parse(f.ok(f.run(process.execPath, ["--input-type=module", "-e", script])));
  assert.ok(checkpoint.ledger.split("\n").includes(`- ${child.id}`));
  assert.equal(checkpoint.child, true);

  unlinkSync(join(f.store, "issues", `${child.id}.md`));
  writeFileSync(ledgerPath, beforeChild);
  const before = image(f.store);
  assert.equal(f.run("git", ["show-ref", "--verify", "--quiet", "refs/projman/backup"], undefined, f.project).status, 1);
  const result = f.create({ parent: parent.id, name: "Must not reuse child ID" }, f.project);
  assert.notEqual(result.status, 0, "allocation must refuse the rolled-back reservation");
  assert.match(`${result.stdout}\n${result.stderr}`, /backup|checkpoint|reserv|ledger|recover/i);
  assert.deepEqual(image(f.store), before, "refusal must not mutate the store");
  assert.equal(f.git("rev-parse", "refs/projman/backup"), tip);

  const freshCheckpoint = f.cli("projman-backup.mjs", ["checkpoint"]);
  assert.deepEqual(image(f.store), before, "checkpoint attempt must not mutate the live store");
  if (freshCheckpoint.status !== 0) {
    assert.equal(f.git("rev-parse", "refs/projman/backup"), tip, "refused checkpoint must preserve the verified ref");
  } else {
    const retry = f.create({ parent: parent.id, name: "Must not reuse after checkpoint" }, f.project);
    assert.notEqual(retry.status, 0, "a new checkpoint must not erase historic reservation evidence");
    assert.match(`${retry.stdout}\n${retry.stderr}`, /backup|checkpoint|reserv|ledger|recover/i);
    assert.deepEqual(image(f.store), before, "refusal after checkpoint must not mutate the store");
  }
});

test("registered stores without a configured backup can allocate normally", (t) => {
  const f = fixture(t, false);
  const parent = JSON.parse(f.ok(f.create()));
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  assert.equal(child.id, `${parent.id}.1`);
  assert.ok(readFileSync(join(f.store, "issued-ids.md"), "utf8").split("\n").includes(`- ${child.id}`));
  assert.equal(f.run("git", ["show-ref", "--verify", "--quiet", "refs/projman/backup"]).status, 1);
});

test("checkpoint refuses an issue whose reservation is missing without publishing", (t) => {
  const f = fixture(t, true);
  const parent = JSON.parse(f.ok(f.create()));
  const ledgerPath = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledgerPath);
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  f.ok(f.cli("projman-backup.mjs", ["checkpoint"]));
  const tip = f.git("rev-parse", "refs/projman/backup");
  writeFileSync(ledgerPath, beforeChild);
  const before = image(f.store);

  const result = f.cli("projman-backup.mjs", ["checkpoint"]);
  assert.notEqual(result.status, 0, `checkpoint must refuse orphan issue ${child.id}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /ledger|reserv|issue|invalid|recover/i);
  assert.equal(f.git("rev-parse", "refs/projman/backup"), tip);
  assert.deepEqual(image(f.store), before);
});

test("a verified historic orphan issue prevents reuse after live issue loss", (t) => {
  const f = fixture(t, true);
  const parent = JSON.parse(f.ok(f.create()));
  const ledgerPath = join(f.store, "issued-ids.md");
  const beforeChild = readFileSync(ledgerPath);
  f.ok(f.cli("projman-backup.mjs", ["checkpoint"]));
  const previous = f.git("rev-parse", "refs/projman/backup");
  const child = JSON.parse(f.ok(f.create({ parent: parent.id })));
  assert.equal(child.id, `${parent.id}.1`);
  const childPath = join(f.store, "issues", `${child.id}.md`);

  // Model an older managed checkpoint that accepted an orphan record. Make it
  // a root commit so no other checkpoint ledger contains the child reservation.
  f.git("read-tree", previous);
  const blob = f.ok(f.run("git", ["hash-object", "-w", "--stdin"], readFileSync(childPath))).trim();
  f.git("update-index", "--add", "--cacheinfo", `100644,${blob},data/issues/${child.id}.md`);
  const tree = f.git("write-tree");
  const historic = f.git("commit-tree", tree, "-m", "Projman managed backup v1");
  f.git("update-ref", "refs/projman/backup", historic, previous);
  const moduleUrl = pathToFileURL(join(source, "src", "backup.mjs")).href;
  const script = `import { readVerifiedCheckpoint } from ${JSON.stringify(moduleUrl)};
    const { files } = readVerifiedCheckpoint(process.env.PROJMAN_STORE, "refs/projman/backup");
    process.stdout.write(JSON.stringify({
      ledger: files.get("issued-ids.md").toString("utf8"),
      child: files.has(${JSON.stringify(`issues/${child.id}.md`)})
    }));`;
  const checkpoint = JSON.parse(f.ok(f.run(process.execPath, ["--input-type=module", "-e", script])));
  assert.equal(checkpoint.child, true);
  assert.ok(!checkpoint.ledger.split("\n").includes(`- ${child.id}`));
  assert.equal(f.git("rev-list", "--count", historic), "1");

  unlinkSync(childPath);
  writeFileSync(ledgerPath, beforeChild);
  const before = image(f.store);
  const result = f.create({ parent: parent.id, name: "Must not reuse historic orphan" }, f.project);
  assert.notEqual(result.status, 0, "historic issue evidence must prevent reuse even without a ledger entry");
  assert.match(`${result.stdout}\n${result.stderr}`, /backup|checkpoint|reserv|ledger|issue|recover/i);
  assert.deepEqual(image(f.store), before);
  assert.equal(f.git("rev-parse", "refs/projman/backup"), historic);
});

test("the first checkpoint refuses a shallow checkout without publishing", (t) => {
  const f = fixture(t, true);
  f.git("commit", "--allow-empty", "-qm", "shallow fixture");
  const head = f.git("rev-parse", "HEAD");
  writeFileSync(join(f.checkout, ".git", "shallow"), `${head}\n`);
  assert.equal(f.git("rev-parse", "--is-shallow-repository"), "true");
  const before = image(f.store);
  const result = f.cli("projman-backup.mjs", ["checkpoint"]);
  assert.notEqual(result.status, 0, "a shallow checkout must not publish an unverifiable initial backup");
  assert.match(`${result.stdout}\n${result.stderr}`, /shallow|verif/i);
  assert.equal(f.run("git", ["show-ref", "--verify", "--quiet", "refs/projman/backup"]).status, 1);
  assert.deepEqual(image(f.store), before);
});

test("allocation and checkpoint work when the checkout directory ends in a space", (t) => {
  const f = fixture(t, true, "checkout ");
  const parent = JSON.parse(f.ok(f.create({}, f.project)));
  f.ok(f.cli("projman-backup.mjs", ["checkpoint"]));
  const child = JSON.parse(f.ok(f.create({ parent: parent.id }, f.project)));
  assert.equal(child.id, `${parent.id}.1`);
  f.ok(f.cli("projman-backup.mjs", ["checkpoint"]));
  assert.ok(f.git("show", `refs/projman/backup:data/issued-ids.md`).split("\n").includes(`- ${child.id}`));
});
