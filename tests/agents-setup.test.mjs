import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { agentsBlock, writeAgentsBlock } from "../src/agents-setup.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "waystation.mjs");

function fixture(t, repositories = ["alpha"]) {
  const directory = mkdtempSync(join(tmpdir(), "waystation-agents-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  mkdirSync(join(directory, "cwd"));
  const repos = repositories.map((slug) => {
    const repo = join(directory, slug);
    mkdirSync(repo);
    const git = spawnSync("git", ["init", "-q", repo], { cwd: directory, encoding: "utf8" });
    assert.equal(git.status, 0, `fixture git init failed: ${git.error ?? git.stderr}`);
    return { slug, repo };
  });
  return { directory, store, repos };
}

function invoke(store, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: dirname(store),
    env: { ...process.env, WAYSTATION_STORE: store },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function initAndRegister(store, repos) {
  assert.equal(invoke(store, "init").status, 0);
  for (const { slug, repo } of repos) {
    const result = invoke(store, "register", slug, repo);
    assert.equal(result.status, 0, result.stderr);
  }
}

test("writeAgentsBlock appends the managed block and preserves surrounding content", () => {
  const directory = mkdtempSync(join(tmpdir(), "waystation-agents-unit-"));
  try {
    const file = join(directory, "AGENTS.md");
    writeFileSync(file, "# Project notes\n\nKeep this.\n", "utf8");
    assert.equal(writeAgentsBlock(file), "updated");
    const text = readFileSync(file, "utf8");
    assert.ok(text.startsWith("# Project notes\n\nKeep this.\n"));
    assert.ok(text.includes(agentsBlock()));
    assert.equal(text.match(/<!-- BEGIN WAYSTATION INTEGRATION/g).length, 1);
    assert.equal(text.match(/<!-- END WAYSTATION INTEGRATION -->/g).length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("writeAgentsBlock replaces the managed region in place, leaving other content intact", () => {
  const directory = mkdtempSync(join(tmpdir(), "waystation-agents-unit-"));
  try {
    const file = join(directory, "AGENTS.md");
    const stale = "<!-- BEGIN WAYSTATION INTEGRATION v:0 -->\nold body\n<!-- END WAYSTATION INTEGRATION -->\n";
    writeFileSync(file, `before\n${stale}after\n`, "utf8");
    assert.equal(writeAgentsBlock(file), "updated");
    const text = readFileSync(file, "utf8");
    assert.ok(text.startsWith("before\n"));
    assert.ok(text.endsWith("after\n"));
    assert.ok(!text.includes("old body"));
    assert.ok(text.includes(agentsBlock()));
    assert.equal(writeAgentsBlock(file), "unchanged");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("writeAgentsBlock replaces a legacy block in place without leaving the old name", () => {
  const directory = mkdtempSync(join(tmpdir(), "waystation-agents-unit-"));
  try {
    // The retired name is assembled so this repository keeps no literal old
    // name outside the frozen historical records while still exercising the
    // legacy marker migration.
    const legacyName = ["PRO", "JMAN"].join("");
    const legacyBegin = `<!-- BEGIN ${legacyName} INTEGRATION v:2 -->`;
    const legacyEnd = `<!-- END ${legacyName} INTEGRATION -->`;
    const file = join(directory, "AGENTS.md");
    const legacy = `${legacyBegin}\n## Legacy\n\nUse ${legacyName.toLowerCase()}_work().\n${legacyEnd}\n`;
    writeFileSync(file, `before\n${legacy}after\n`, "utf8");
    assert.equal(writeAgentsBlock(file), "updated");
    const text = readFileSync(file, "utf8");
    assert.ok(text.startsWith("before\n"));
    assert.ok(text.endsWith("after\n"));
    assert.equal(text.match(/<!-- BEGIN WAYSTATION INTEGRATION/g).length, 1);
    assert.equal(text.match(/<!-- END WAYSTATION INTEGRATION -->/g).length, 1);
    assert.ok(text.includes("waystation_work()"));
    assert.ok(!new RegExp(legacyName, "i").test(text), "legacy marker or name survived");
    assert.equal(writeAgentsBlock(file), "unchanged");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("writeAgentsBlock refuses two marked regions", () => {
  const directory = mkdtempSync(join(tmpdir(), "waystation-agents-unit-"));
  try {
    const file = join(directory, "AGENTS.md");
    const region = "<!-- BEGIN WAYSTATION INTEGRATION v:1 -->\nbody\n<!-- END WAYSTATION INTEGRATION -->\n";
    writeFileSync(file, `${region}${region}`, "utf8");
    assert.throws(() => writeAgentsBlock(file), /Malformed Waystation managed block/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("writeAgentsBlock refuses a malformed managed block", () => {
  const directory = mkdtempSync(join(tmpdir(), "waystation-agents-unit-"));
  try {
    const file = join(directory, "AGENTS.md");
    writeFileSync(file, "<!-- BEGIN WAYSTATION INTEGRATION v:1 -->\nunbalanced\n", "utf8");
    assert.throws(() => writeAgentsBlock(file), /Malformed Waystation managed block/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("waystation setup creates AGENTS.md for every registered project", (t) => {
  const { store, repos } = fixture(t, ["alpha", "beta"]);
  initAndRegister(store, repos);
  const result = invoke(store, "setup");
  assert.equal(result.status, 0, result.stderr);
  for (const { slug, repo } of repos) {
    const file = join(repo, "AGENTS.md");
    assert.ok(existsSync(file), `${slug} AGENTS.md missing`);
    const text = readFileSync(file, "utf8");
    assert.ok(text.includes(agentsBlock()), `${slug} AGENTS.md lacks the managed block`);
    assert.match(result.stdout, new RegExp(`${slug}: created`));
  }
});

test("waystation setup is idempotent and preserves hand-written content", (t) => {
  const { store, repos } = fixture(t);
  initAndRegister(store, repos);
  const { repo } = repos[0];
  const file = join(repo, "AGENTS.md");
  writeFileSync(file, "# Project notes\n\n- keep me\n", "utf8");
  assert.equal(invoke(store, "setup").status, 0);
  const first = readFileSync(file, "utf8");
  assert.ok(first.startsWith("# Project notes\n\n- keep me\n"));
  assert.equal(invoke(store, "setup").status, 0);
  assert.equal(readFileSync(file, "utf8"), first, "second setup changed the file");
});

test("waystation setup fails clearly with no registered projects", (t) => {
  const { store } = fixture(t);
  invoke(store, "init");
  const result = invoke(store, "setup");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No registered projects/);
});

test("waystation setup preserves content after the managed block", (t) => {
  const { store, repos } = fixture(t);
  initAndRegister(store, repos);
  const file = join(repos[0].repo, "AGENTS.md");
  assert.equal(invoke(store, "setup").status, 0);
  const block = readFileSync(file, "utf8");
  writeFileSync(file, `${block}## Trailing section\n\nkept\n`, "utf8");
  assert.equal(invoke(store, "setup").status, 0);
  const text = readFileSync(file, "utf8");
  assert.ok(text.endsWith("## Trailing section\n\nkept\n"));
  assert.equal(text.match(/<!-- BEGIN WAYSTATION INTEGRATION/g).length, 1);
});
