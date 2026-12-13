import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrate = join(root, "bin/waystation-migrate.mjs");
const admin = join(root, "bin/waystation.mjs");
const issue = join(root, "bin/waystation-issue.mjs");

function command(f, executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: f.dir, env: f.env, encoding: "utf8", ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
  return result;
}

function success(result) {
  assert.equal(result.status, 0, `command failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/waystation-stage-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repository");
  const sourceDir = join(dir, "source");
  const live = join(dir, "live");
  const stage = join(dir, "stage");
  const file = join(sourceDir, "export.jsonl");
  mkdirSync(repo);
  mkdirSync(sourceDir);
  const env = {
    PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", WAYSTATION_STORE: live,
  };
  const f = { dir, repo, sourceDir, live, stage, file, env };
  for (const [exe, args] of [
    ["git", ["init", "-q", repo]],
    [process.execPath, [admin, "init"]],
    [process.execPath, [admin, "register", "alpha", repo]],
  ]) {
    const result = command(f, exe, args);
    assert.equal(result.status, 0, result.stderr);
  }
  return f;
}

function exportLines(f, records) {
  const lines = records.map((record) => JSON.stringify(record));
  writeFileSync(f.file, `${lines.join("\n")}\n`);
  return lines;
}

function stage(f, path = f.stage, repository = f.repo) {
  return command(f, process.execPath, [
    migrate, "--project", "alpha", "--stage", path, "--repository", repository, f.file,
  ]);
}

function get(f, id) {
  return command(f, process.execPath, [issue, "get"], {
    env: { ...f.env, WAYSTATION_STORE: f.stage }, input: JSON.stringify({ id }),
  });
}

// Snapshot files and directory names, including dotfiles, to detect any change
// outside the candidate rather than only checking the exported JSONL.
function snapshot(path) {
  const entries = readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  return entries.map((entry) => {
    const name = join(path, entry.name);
    return [entry.name, entry.isDirectory() ? snapshot(name) : readFileSync(name).toString("base64")];
  });
}

test("migration previews and stages a real import with both the local store and HTTPS configured", (t) => {
  const f = fixture(t);
  const both = { ...f, env: { ...f.env, WAYSTATION_URL: "https://127.0.0.1:1" } };
  const lines = exportLines(f, [
    { _type: "issue", id: "old-parent", title: "Parent", status: "open", priority: 1, issue_type: "epic", notes: "Parent notes\né" },
    { _type: "issue", id: "old-block", title: "Blocker", status: "closed", priority: 4, issue_type: "task" },
    { _type: "issue", id: "old-child", title: "Child", description: "Details", notes: "Child notes\n<!-- waystation:notes -->", status: "in_progress", priority: 2, issue_type: "bug", dependencies: [
      { issue_id: "old-child", depends_on_id: "old-parent", type: "parent-child", created_at: "2026-11-24T07:57:02Z", created_by: "Fixture Actor", metadata: "{}" },
      { issue_id: "old-child", depends_on_id: "old-block", type: "blocks", created_at: "2026-11-24T07:57:02Z", created_by: "Fixture Actor", metadata: "{}" },
    ], labels: ["legacy"] },
    { _type: "mystery", id: "unknown", payload: "retain me" },
  ]);
  const before = [snapshot(f.live), snapshot(f.repo), snapshot(f.sourceDir)];
  const preview = success(command(both, process.execPath, [migrate, "--project", "alpha", f.file]));
  assert.equal(existsSync(f.stage), false, "default invocation must remain read-only");
  const nested = join(f.live, "candidate");
  const overlapping = stage(both, nested);
  assert.notEqual(overlapping.status, 0);
  assert.match(overlapping.stderr, /protected store/i);
  assert.equal(existsSync(nested), false);
  const report = success(stage(both));
  assert.ok(Array.isArray(report.records));
  assert.ok(Array.isArray(report.unmapped));
  const mapped = new Map(report.records.map((record) => [record.original_id, record]));
  const proposed = new Map(preview.records.map((record) => [record.original_id, record]));
  for (const id of ["old-parent", "old-child", "old-block"]) {
    assert.equal(mapped.get(id)?.id, proposed.get(id)?.id, "stage must use preview mappings");
    assert.ok(mapped.get(id)?.id);
  }
  for (const [id, field, line] of [["old-child", "labels", lines[2]], ["unknown", "record", lines[3]]]) {
    const detail = report.unmapped.find((item) => item.original_id === id && item.field === field);
    assert.equal(detail?.source_line, line);
    assert.ok(detail.reason);
    assert.ok(Object.hasOwn(detail, "value"));
  }
  const sourceEdges = JSON.parse(lines[2]).dependencies;
  for (const [index, edge] of sourceEdges.entries()) {
    const detail = report.unmapped.find((item) => item.original_id === "old-child" && item.field === `dependencies[${index}]`);
    assert.equal(detail?.source_line, lines[2]);
    assert.deepEqual(detail.value, edge);
    assert.match(detail.reason, /metadata/i);
  }
  const parent = success(get(f, mapped.get("old-parent").id));
  const child = success(get(f, mapped.get("old-child").id));
  const blocker = success(get(f, mapped.get("old-block").id));
  assert.equal(parent.notes, "Parent notes\né");
  assert.equal(parent.status, "open");
  assert.equal(blocker.status, "closed");
  assert.equal(child.id, mapped.get("old-child").id);
  assert.equal(child.project, "alpha");
  assert.equal(child.name, "Child");
  assert.equal(child.description, "Details");
  assert.equal(child.notes, "Child notes\n<!-- waystation:notes -->");
  assert.equal(child.status, "in-progress");
  assert.equal(child.parent, parent.id);
  assert.deepEqual(child.blocked_by, [blocker.id]);
  assert.equal(child.priority, "P2");
  assert.equal(child.type, "bug");
  const ledger = readFileSync(join(f.stage, "issued-ids.md"), "utf8").split("\n");
  for (const item of [parent, child, blocker]) assert.ok(ledger.includes(`- ${item.id}`));
  const created = success(command(f, process.execPath, [issue, "create"], {
    env: { ...f.env, WAYSTATION_STORE: f.stage },
    input: JSON.stringify({ project: "alpha", type: "task", name: "After import", parent: parent.id }),
  }));
  assert.equal(created.id, `${parent.id}.2`, "imported child IDs must remain reserved");
  assert.deepEqual([snapshot(f.live), snapshot(f.repo), snapshot(f.sourceDir)], before);
  rmSync(f.stage, { recursive: true, force: true });
  assert.equal(existsSync(f.stage), false, "discarding the isolated stage rolls back the rehearsal");
  assert.deepEqual([snapshot(f.live), snapshot(f.repo), snapshot(f.sourceDir)], before);
});

test("unrepresentable required fields and unsafe graph edges are never silently imported", (t) => {
  const f = fixture(t);
  const lines = exportLines(f, [
    { _type: "issue", id: "bad", title: "Unsupported", status: "deferred", issue_type: "task" },
    { _type: "issue", id: "dependent", title: "Dependent", status: "open", issue_type: "task", dependencies: [
      { issue_id: "dependent", depends_on_id: "missing", type: "blocks" },
    ] },
  ]);
  const before = [snapshot(f.live), snapshot(f.repo), snapshot(f.sourceDir)];
  const result = stage(f);
  if (result.status === 0) {
    const report = JSON.parse(result.stdout);
    for (const [id, field, line] of [["bad", "status", lines[0]], ["dependent", "dependencies[0]", lines[1]]]) {
      const detail = report.unmapped.find((item) => item.original_id === id && item.field === field);
      assert.equal(detail?.source_line, line);
      assert.ok(detail.reason);
    }
    const bad = report.records.find((record) => record.original_id === "bad");
    if (bad?.id) assert.notEqual(get(f, bad.id).status, 0, "unsupported status must not become a default status");
    const dependent = report.records.find((record) => record.original_id === "dependent");
    if (dependent?.id) assert.notEqual(get(f, dependent.id).status, 0, "unresolved graph must not be silently imported without its edge");
  } else {
    assert.match(`${result.stderr}\n${result.stdout}`, /unrepresentable|unsupported|unresolved|unsafe|status|dependenc/i);
  }
  assert.deepEqual([snapshot(f.live), snapshot(f.repo), snapshot(f.sourceDir)], before);
});

test("stage rejects existing and protected paths, including symlink aliases", (t) => {
  const f = fixture(t);
  exportLines(f, [{ _type: "issue", id: "one", title: "One", status: "open", issue_type: "task" }]);
  const existing = join(f.dir, "existing");
  mkdirSync(existing);
  writeFileSync(join(existing, "sentinel"), "do not modify");
  const alias = join(f.dir, "repo-alias");
  symlinkSync(f.repo, alias);
  const reservedMarkers = [
    join(f.dir, ".live.waystation-journal"),
  ];
  const paths = [
    existing, f.live, join(f.live, "nested"), join(f.repo, "nested"),
    join(f.repo, ".git", "nested"), join(alias, "nested"),
    join(f.sourceDir, "nested"), f.file, "relative-stage",
    ...reservedMarkers, join(f.dir, ".live.waystation.lock"),
  ];
  for (const marker of reservedMarkers) assert.equal(existsSync(marker), false);
  const before = [snapshot(f.live), snapshot(f.repo), snapshot(f.sourceDir), snapshot(existing)];
  for (const path of paths) {
    const result = stage(f, path);
    assert.notEqual(result.status, 0, `must refuse stage path ${path}`);
    assert.match(`${result.stderr}\n${result.stdout}`, /stage|path|exist|absolute|unsafe|protect|store|repository|source/i);
    assert.deepEqual([snapshot(f.live), snapshot(f.repo), snapshot(f.sourceDir), snapshot(existing)], before);
    for (const marker of reservedMarkers) assert.equal(existsSync(marker), false, `must not create ${marker}`);
  }
});

test("exported text is data, not executable content", (t) => {
  const f = fixture(t);
  const marker = join(f.dir, "executed");
  const payload = `$(touch ${marker})`;
  exportLines(f, [{ _type: "issue", id: "literal", title: payload, notes: payload, status: "open", issue_type: "task" }]);
  const report = success(stage(f));
  const mapped = report.records.find((record) => record.original_id === "literal");
  const imported = success(get(f, mapped.id));
  assert.equal(imported.name, payload);
  assert.equal(imported.notes, payload);
  assert.equal(existsSync(marker), false);
});

test("stage refuses an unpaired surrogate rather than replacing source text", (t) => {
  const f = fixture(t);
  const [line] = exportLines(f, [{
    _type: "issue", id: "surrogate", title: "Surrogate", status: "open",
    issue_type: "task", notes: "before\ud800after",
  }]);
  const result = stage(f);
  assert.notEqual(result.status, 0, "unrepresentable source text must be refused");
  assert.match(`${result.stderr}\n${result.stdout}`, /unicode|surrogate|text|represent/i);
  assert.equal(existsSync(f.stage), false, "refusal must occur before staging or publication");
  assert.equal(readFileSync(f.file, "utf8"), `${line}\n`, "original JSONL must remain exact and available");
});

test("preview and stage reject invalid UTF-8 in source notes without changing bytes", (t) => {
  const f = fixture(t);
  const bytes = Buffer.concat([
    Buffer.from('{"_type":"issue","id":"invalid","title":"Invalid","status":"open","issue_type":"task","notes":"before'),
    Buffer.from([0xff]),
    Buffer.from('after"}\n'),
  ]);
  writeFileSync(f.file, bytes);
  const preview = command(f, process.execPath, [migrate, "--project", "alpha", f.file]);
  assert.notEqual(preview.status, 0, "preview must refuse invalid UTF-8");
  assert.deepEqual(readFileSync(f.file), bytes);
  assert.equal(existsSync(f.stage), false);
  const result = stage(f);
  assert.notEqual(result.status, 0, "stage must refuse invalid UTF-8");
  assert.deepEqual(readFileSync(f.file), bytes);
  assert.equal(existsSync(f.stage), false, "invalid source must not be staged");
});
