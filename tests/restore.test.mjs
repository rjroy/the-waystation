import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = (name) => join(root, "bin", `projman${name ? `-${name}` : ""}.mjs`);
const restoreExists = existsSync(bin("restore"));
const needsRestore = { skip: !restoreExists && "restore CLI not yet implemented" };

function run(f, executable, args, input, env = f.env) {
  const result = spawnSync(executable, args, { cwd: f.checkout, env, input, encoding: "utf8", timeout: 15_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function ok(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/projman-restore-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, "checkout");
  const store = join(checkout, "data");
  const stage = join(dir, "stage");
  mkdirSync(checkout);
  const env = {
    PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", PROJMAN_STORE: store,
  };
  const f = { dir, checkout, store, stage, env };
  f.git = (...args) => ok(run(f, "git", args));
  f.cli = (name, ...args) => run(f, process.execPath, [bin(name), ...args]);
  f.request = (name, op, data) => run(f, process.execPath, [bin(name), op], JSON.stringify(data));
  f.preview = () => f.cli("restore", "preview", "--ref", "refs/projman/backup", "--stage", stage);
  f.activate = () => f.cli("restore", "activate", "--stage", stage);
  f.git("init", "-q");
  f.git("config", "user.name", "Restore Test");
  f.git("config", "user.email", "restore@example.invalid");
  writeFileSync(join(checkout, "tracked.txt"), "original\n");
  f.git("add", "tracked.txt");
  f.git("commit", "-qm", "fixture");
  ok(f.cli("", "init"));
  ok(f.cli("", "register", "alpha", checkout));
  return f;
}

function issue(f, op, data) { return JSON.parse(ok(f.request("issue", op, data))); }
function checkpoint(f) {
  ok(f.cli("backup", "checkpoint"));
  return f.git("rev-parse", "refs/projman/backup");
}
function put(f, path, text) {
  const full = join(f.store, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}
function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory() ? snapshot(join(path, entry.name)) : readFileSync(join(path, entry.name), "hex")]));
}

async function interruptActivation(t, f, point = "restore-after-marker") {
  const child = spawn(process.execPath, [bin("restore"), "activate", "--stage", f.stage], {
    cwd: f.checkout, env: { ...f.env, PROJMAN_TEST_PAUSE_AT: point }, stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  let stderr = "";
  await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`activation did not reach marker: ${stderr}`)), 8000);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.includes(`PROJMAN_TEST_PAUSED ${point}`)) {
        clearTimeout(timer);
        resolvePromise();
      }
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error(`activation exited before marker: ${stderr}`)); });
  });
  const exited = new Promise((resolvePromise) => child.once("exit", resolvePromise));
  child.kill("SIGKILL");
  await exited;
  const marker = join(f.checkout, ".data.projman-restore");
  assert.ok(existsSync(marker), `durable activation marker missing: ${marker}`);
  return marker;
}

test("preview stages a verified backup snapshot without changing the live store", (t) => {
  const f = fixture(t);
  put(f, "knowledge/alpha/baseline.md", "# Restore fixture\n");
  const commit = checkpoint(f);
  const before = snapshot(f.store);
  const result = restoreExists ? f.preview() : null;
  assert.ok(result, "planned restore preview is missing: bin/projman-restore.mjs");
  const preview = JSON.parse(ok(result));
  assert.equal(preview.ref, "refs/projman/backup");
  assert.equal(preview.commit, commit);
  assert.deepEqual(preview.conflicts, []);
  assert.ok(existsSync(f.stage), "preview must create a separate staging location");
  const find = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? find(path) : [path];
  });
  assert.ok(find(f.stage).some((path) => readFileSync(path, "utf8") === "# Restore fixture\n"),
    "staging must contain the verified backup bytes");
  assert.deepEqual(snapshot(f.store), before);
});

test("offline preview and activation preserve later additions, deletions and issued IDs", needsRestore, (t) => {
  const f = fixture(t);
  const first = issue(f, "create", { project: "alpha", type: "task", name: "Before backup" });
  put(f, "knowledge/alpha/remove.md", "# Removed after backup\n");
  const backup = checkpoint(f);
  const originalEpoch = readFileSync(join(f.store, "epoch"), "utf8");
  const later = issue(f, "create", { project: "alpha", type: "task", name: "After backup" });
  put(f, "knowledge/alpha/add.md", "# Added after backup\n");
  rmSync(join(f.store, "knowledge/alpha/remove.md"));
  writeFileSync(join(f.checkout, "tracked.txt"), "staged\n");
  f.git("add", "tracked.txt");
  writeFileSync(join(f.checkout, "tracked.txt"), "unstaged\n");
  const head = f.git("rev-parse", "HEAD");
  const index = readFileSync(join(f.checkout, ".git", "index"));
  const live = snapshot(f.store);
  const preview = JSON.parse(ok(f.preview()));
  assert.equal(preview.ref, "refs/projman/backup");
  assert.equal(preview.commit, backup);
  assert.deepEqual(preview.conflicts, []);
  assert.deepEqual(snapshot(f.store), live, "preview must not modify live data");
  ok(f.activate());
  assert.notEqual(readFileSync(join(f.store, "epoch"), "utf8"), originalEpoch);
  assert.ok(existsSync(join(f.store, "issues", `${later.id}.md`)));
  assert.ok(existsSync(join(f.store, "knowledge/alpha/add.md")));
  assert.equal(existsSync(join(f.store, "knowledge/alpha/remove.md")), false);
  const ledger = readFileSync(join(f.store, "issued-ids.md"), "utf8");
  for (const id of [first.id, later.id]) assert.ok(ledger.includes(id), `missing reserved ID ${id}`);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.deepEqual(readFileSync(join(f.checkout, ".git", "index")), index);
  assert.equal(readFileSync(join(f.checkout, "tracked.txt"), "utf8"), "unstaged\n");
});

test("a deletion against edited pending proposal is a reported conflict, not an implicit choice", needsRestore, (t) => {
  const f = fixture(t);
  const proposal = JSON.parse(ok(f.request("knowledge", "import", {
    session: "fixture-session", project: "alpha", data: "Original pending import\n",
  })));
  const path = join(f.store, "proposals", `${proposal.id}.md`);
  checkpoint(f);
  // A valid later review edit on the backup side versus a local deletion.
  const assignment = JSON.parse(ok(f.request("knowledge", "assign", {
    proposal: proposal.id, role: "curator", session: "fixture-curator",
  })));
  ok(f.request("knowledge", "proposal-edit", {
    session: "fixture-curator", proposal: proposal.id, generation: assignment.generation,
    revision: assignment.revision, changes: [{ operation: "add", scope: "alpha", path: "guide.md", content: "New proposal material\n" }],
  }));
  checkpoint(f);
  rmSync(path);
  const before = snapshot(f.store);
  const preview = f.preview();
  assert.notEqual(preview.status, 0);
  assert.match(`${preview.stdout}\n${preview.stderr}`, new RegExp(proposal.id));
  assert.match(`${preview.stdout}\n${preview.stderr}`, /conflict|reconcil/i);
  assert.notEqual(f.activate().status, 0);
  assert.deepEqual(snapshot(f.store), before);
});

test("deletion after the latest checkpoint never resurrects its newly added note", needsRestore, (t) => {
  const f = fixture(t);
  const first = checkpoint(f);
  const path = "knowledge/alpha/later.md";
  put(f, path, "# Added between checkpoints\n");
  const second = checkpoint(f);
  assert.notEqual(first, second);
  rmSync(join(f.store, path));
  const before = snapshot(f.store);
  const preview = f.preview();
  assert.deepEqual(snapshot(f.store), before);
  if (preview.status !== 0) {
    assert.match(`${preview.stdout}\n${preview.stderr}`, /conflict|reconcil/i);
    assert.match(`${preview.stdout}\n${preview.stderr}`, /later\.md/);
    assert.notEqual(f.activate().status, 0);
    assert.deepEqual(snapshot(f.store), before);
  } else {
    const report = JSON.parse(preview.stdout);
    assert.equal(report.commit, second);
    assert.deepEqual(report.conflicts, []);
    ok(f.activate());
    assert.equal(existsSync(join(f.store, path)), false, "activation must not resurrect the deleted note");
  }
});

test("preview rejects a foreign ref and activation rejects stale staged data", needsRestore, (t) => {
  const f = fixture(t);
  issue(f, "create", { project: "alpha", type: "task", name: "Backup issue" });
  checkpoint(f);
  const before = snapshot(f.store);
  assert.notEqual(f.cli("restore", "preview", "--ref", "HEAD", "--stage", f.stage).status, 0);
  assert.deepEqual(snapshot(f.store), before);
  ok(f.preview());
  put(f, "knowledge/alpha/late.md", "# Changed after preview\n");
  const changed = snapshot(f.store);
  assert.notEqual(f.activate().status, 0, "a stale preview cannot authorize replacement");
  assert.deepEqual(snapshot(f.store), changed);
});

test("activation rejects a staged file changed after preview", needsRestore, (t) => {
  const f = fixture(t);
  put(f, "knowledge/alpha/tamper.md", "# Unique staged content\n");
  checkpoint(f);
  ok(f.preview());
  const find = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? find(path) : [path];
  });
  const staged = find(f.stage).filter((path) => readFileSync(path, "utf8") === "# Unique staged content\n");
  assert.ok(staged.length, "preview must stage the actual managed bytes");
  writeFileSync(staged[0], "# Tampered staged content\n");
  const before = snapshot(f.store);
  assert.notEqual(f.activate().status, 0);
  assert.deepEqual(snapshot(f.store), before);
});

test("activation clears old claims and refuses a pre-restore curator grant", needsRestore, (t) => {
  const f = fixture(t);
  const created = issue(f, "create", { project: "alpha", type: "task", name: "Old claim" });
  const claimed = issue(f, "claim-if-ready", { id: created.id, session: "old-worker" });
  const proposal = JSON.parse(ok(f.request("knowledge", "import", {
    session: "old-session", project: "alpha", data: "Pending review\n",
  })));
  const grant = JSON.parse(ok(f.request("knowledge", "assign", {
    proposal: proposal.id, role: "curator", session: "old-curator",
  })));
  checkpoint(f);
  ok(f.preview());
  ok(f.activate());
  const restored = issue(f, "get", { id: created.id });
  assert.equal(restored.status, "in-progress");
  assert.equal(restored.claim, null);
  assert.ok(claimed.claim.epoch, "fixture claim must carry its original epoch");
  const before = snapshot(f.store);
  const edit = f.request("knowledge", "proposal-edit", {
    session: "old-curator", proposal: proposal.id, generation: grant.generation, revision: grant.revision,
    changes: [{ operation: "add", scope: "alpha", path: "guide.md", content: "Unauthorized old grant\n" }],
  });
  assert.notEqual(edit.status, 0);
  assert.deepEqual(snapshot(f.store), before);
  const hostModule = JSON.stringify(new URL("../src/refresh.mjs", import.meta.url).href);
  const call = (op, input) => `import { sessionOperation } from ${hostModule}; sessionOperation(${JSON.stringify(f.checkout)}, "old-session", ${JSON.stringify(op)}, ${JSON.stringify(input)});`;
  ok(run(f, process.execPath, ["--input-type=module", "-e", call("get", { id: created.id })]));
  assert.notEqual(run(f, process.execPath, ["--input-type=module", "-e", call("patch", {
    id: created.id, revision: restored.revision, changes: { name: "Untrusted edit" },
  })]).status, 0, "resumed identity must not acquire write authority by first contact");
  assert.deepEqual(snapshot(f.store), before);
  // The issue service has no claim-release operation yet; the old-token replay
  // against a new claim requires a trusted post-restore admission path.
});

test("activation interruption leaves a durable fence and blocks CLI and host read/write paths", { ...needsRestore, timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  const created = issue(f, "create", { project: "alpha", type: "task", name: "Crash fixture" });
  checkpoint(f);
  ok(f.preview());
  await interruptActivation(t, f);
  assert.notEqual(f.request("issue", "get", { id: created.id }).status, 0);
  assert.notEqual(f.request("issue", "create", { project: "alpha", type: "task", name: "Must fail" }).status, 0);
  const host = `import { sessionOperation } from ${JSON.stringify(new URL("../src/refresh.mjs", import.meta.url).href)};\n` +
    `sessionOperation(${JSON.stringify(f.checkout)}, "old-session", "get", {id:${JSON.stringify(created.id)}});`;
  assert.notEqual(run(f, process.execPath, ["--input-type=module", "-e", host]).status, 0);
  const hostWrite = `import { sessionOperation } from ${JSON.stringify(new URL("../src/refresh.mjs", import.meta.url).href)};\n` +
    `sessionOperation(${JSON.stringify(f.checkout)}, "old-session", "patch", {id:${JSON.stringify(created.id)},revision:${JSON.stringify(created.revision)},changes:{name:"Must fail"}});`;
  assert.notEqual(run(f, process.execPath, ["--input-type=module", "-e", hostWrite]).status, 0);
});

for (const direction of ["resume", "abort"]) {
  test(`offline ${direction} recovers a partially promoted activation from its frozen transaction`, { ...needsRestore, timeout: 20_000 }, async (t) => {
    const f = fixture(t);
    const created = issue(f, "create", { project: "alpha", type: "task", name: "Recovery fixture" });
    checkpoint(f);
    const before = snapshot(f.store);
    const oldEpoch = readFileSync(join(f.store, "epoch"), "utf8");
    ok(f.preview());
    const guard = join(f.checkout, ".data.projman-read-only");
    assert.equal(existsSync(guard), false);
    const point = direction === "resume" ? "restore-after-park-old" : "restore-after-install";
    const marker = await interruptActivation(t, f, point);
    // Recovery must use the frozen transaction, not the mutable preview.
    writeFileSync(join(f.stage, "preview.json"), "changed after activation started\n");
    const outcome = JSON.parse(ok(f.cli("restore", direction)));
    assert.equal(outcome.outcome, direction === "resume" ? "activated" : "aborted");
    assert.equal(existsSync(marker), false);
    assert.equal(issue(f, "get", { id: created.id }).name, "Recovery fixture");
    if (direction === "resume") {
      assert.notEqual(readFileSync(join(f.store, "epoch"), "utf8"), oldEpoch);
      assert.ok(existsSync(guard), "resumed activation must retain the read-only fence");
      assert.ok(outcome.previous, "resume must retain the previous complete image");
      assert.deepEqual(snapshot(outcome.previous), before);
      assert.notEqual(f.request("issue", "create", { project: "alpha", type: "task", name: "Untrusted" }).status, 0);
    } else {
      assert.deepEqual(snapshot(f.store), before);
      assert.equal(existsSync(guard), false, "abort must restore the original absence of a read-only guard");
      issue(f, "create", { project: "alpha", type: "task", name: "Normal write after abort" });
    }
  });
}

test("restore reservation proof permits known missing IDs but refuses a stale ledger", needsRestore, (t) => {
  const f = fixture(t);
  const survivor = issue(f, "create", { project: "alpha", type: "task", name: "Survivor" });
  const missing = issue(f, "create", { project: "alpha", type: "task", name: "Reserved only" });
  checkpoint(f);
  rmSync(join(f.store, "issues", `${missing.id}.md`));
  checkpoint(f);
  ok(f.preview());
  ok(f.activate());
  assert.match(readFileSync(join(f.store, "issued-ids.md"), "utf8"), new RegExp(missing.id.replace(".", "\\.")));
  assert.equal(issue(f, "get", { id: survivor.id }).name, "Survivor", "verified reservation proof allows reads");
  const ledger = join(f.store, "issued-ids.md");
  writeFileSync(ledger, `${readFileSync(ledger, "utf8")}- alpha-zzz\n`);
  const before = snapshot(f.store);
  const result = f.request("issue", "get", { id: survivor.id });
  assert.notEqual(result.status, 0, "a stale reservation proof must not authorize incomplete ledger reads");
  assert.match(`${result.stdout}\n${result.stderr}`, /reserv|ledger|recover|invalid/i);
  assert.deepEqual(snapshot(f.store), before);
});

test("offline restore preserves an orphan issue reservation from verified ancestry", needsRestore, (t) => {
  const f = fixture(t);
  const parent = issue(f, "create", { project: "alpha", type: "task", name: "Parent" });
  const ledgerPath = join(f.store, "issued-ids.md");
  const cleanLedger = readFileSync(ledgerPath);
  const base = checkpoint(f);
  const child = issue(f, "create", { project: "alpha", type: "task", name: "Historic child", parent: parent.id });
  assert.equal(child.id, `${parent.id}.1`);
  const childPath = join(f.store, "issues", `${child.id}.md`);

  // Simulate a historical managed checkpoint produced before orphan records
  // were refused, followed by a clean tip that omitted the record entirely.
  f.git("read-tree", base);
  const blob = ok(run(f, "git", ["hash-object", "-w", "--stdin"], readFileSync(childPath)));
  f.git("update-index", "--add", "--cacheinfo", `100644,${blob},data/issues/${child.id}.md`);
  const orphanTree = f.git("write-tree");
  const ancestor = f.git("commit-tree", orphanTree, "-m", "Projman managed backup v1");
  const cleanTree = f.git("rev-parse", `${base}^{tree}`);
  const tip = f.git("commit-tree", cleanTree, "-p", ancestor, "-m", "Projman managed backup v1");
  f.git("update-ref", "refs/projman/backup", tip, base);

  const moduleUrl = pathToFileURL(join(root, "src", "backup.mjs")).href;
  const script = `import { readVerifiedCheckpoint } from ${JSON.stringify(moduleUrl)};
    const ancestor = readVerifiedCheckpoint(process.env.PROJMAN_STORE, ${JSON.stringify(ancestor)});
    const tip = readVerifiedCheckpoint(process.env.PROJMAN_STORE, "refs/projman/backup");
    const path = ${JSON.stringify(`issues/${child.id}.md`)};
    process.stdout.write(JSON.stringify({
      ancestorIssue: ancestor.files.has(path), tipIssue: tip.files.has(path),
      ancestorLedger: ancestor.files.get("issued-ids.md").toString("utf8"),
      tipLedger: tip.files.get("issued-ids.md").toString("utf8")
    }));`;
  const verified = JSON.parse(ok(run(f, process.execPath, ["--input-type=module", "-e", script])));
  assert.equal(verified.ancestorIssue, true);
  assert.equal(verified.tipIssue, false);
  for (const ledger of [verified.ancestorLedger, verified.tipLedger]) {
    assert.ok(!ledger.split("\n").includes(`- ${child.id}`));
  }

  rmSync(childPath);
  writeFileSync(ledgerPath, cleanLedger);
  ok(f.preview());
  ok(f.activate());
  assert.ok(readFileSync(ledgerPath, "utf8").split("\n").includes(`- ${child.id}`));
  assert.equal(existsSync(childPath), false);
  const beforeRead = snapshot(f.store);
  const missing = f.request("issue", "get", { id: child.id });
  assert.notEqual(missing.status, 0);
  assert.match(`${missing.stdout}\n${missing.stderr}`, /reserved.*unavailable|unavailable.*restore/i);
  assert.deepEqual(snapshot(f.store), beforeRead);
});
