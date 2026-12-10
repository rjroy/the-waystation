import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/waystation-migrate.mjs");

// Shape captured from bd 1.2.2 `bd --sandbox export`, using a disposable,
// isolated `bd init` repository. parent-child and blocks are outgoing edges.
// The extra fields and record exercise data that the target cannot represent.
const source = [
  { _type: "issue", id: "demo-root", title: "Parent", notes: "Parent notes", status: "open", priority: 1, issue_type: "epic", created_at: "2026-11-24T04:55:53Z", created_by: "unknown", updated_at: "2026-11-24T04:55:53Z", dependency_count: 0, dependent_count: 0, comment_count: 0 },
  { _type: "issue", id: "demo-root.1", title: "Child", description: "Details", notes: "Child notes", status: "in_progress", priority: 2, issue_type: "bug", created_at: "2026-11-24T04:56:00Z", created_by: "unknown", updated_at: "2026-11-24T04:56:00Z", started_at: "2026-11-24T04:56:00Z", dependencies: [
    { issue_id: "demo-root.1", depends_on_id: "demo-root", type: "parent-child", created_at: "2026-11-23T20:55:59Z", created_by: "unknown", metadata: "{}" },
    { issue_id: "demo-root.1", depends_on_id: "demo-block", type: "blocks", created_at: "2026-11-23T20:55:59Z", created_by: "unknown", metadata: "{}" },
  ], dependency_count: 1, dependent_count: 0, comment_count: 0 },
  { _type: "issue", id: "demo-block", title: "Blocker", status: "closed", priority: 4, issue_type: "task", labels: ["legacy-label"], external_ref: "external-123", created_at: "2026-11-24T04:56:00Z", created_by: "unknown", updated_at: "2026-11-24T04:56:00Z", dependency_count: 0, dependent_count: 1, comment_count: 0 },
  { _type: "issue", id: "demo-urgent", title: "Urgent", status: "open", priority: 0, issue_type: "feature" },
  { _type: "issue", id: "demo-odd", title: "Odd", status: "deferred", priority: 3, issue_type: "chore", surprise: "must-not-disappear" },
  { _type: "issue", id: "demo-root.2", title: "Sibling", status: "open", priority: 1, issue_type: "task", dependencies: [
    { issue_id: "demo-root.2", depends_on_id: "demo-root", type: "parent-child" },
  ] },
  { _type: "issue", id: "demo-root.1.1", title: "Grandchild", status: "open", priority: 1, issue_type: "task", dependencies: [
    { issue_id: "demo-root.1.1", depends_on_id: "demo-root.1", type: "parent-child" },
  ] },
  { _type: "issue", id: "demo-no-status", title: "Missing status", priority: 1, issue_type: "task" },
  { _type: "issue", id: "demo-bad-status", title: "Bad status", status: { unexpected: true }, priority: 1, issue_type: "task" },
  { _type: "issue", id: "demo-empty-status", title: "Empty status", status: "", priority: 1, issue_type: "task" },
  { _type: "issue", id: "demo-unsafe", title: "Unsafe integer", status: "open", priority: 1, issue_type: "task", estimate: "UNSAFE_INTEGER_TOKEN" },
  { _type: "issue", id: "demo-blank", title: "  ", status: "open", priority: 1, issue_type: "task" },
  { _type: "mystery", id: "demo-unknown", payload: "unknown-record-payload" },
];

function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/waystation-migration-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "export.jsonl");
  const lines = source.map((record) => JSON.stringify(record).replace('"UNSAFE_INTEGER_TOKEN"', "9007199254740993"));
  writeFileSync(file, `${lines.join("\n")}\n`);
  const dispatcher = join(dir, "preview-dispatcher.mjs");
  writeFileSync(dispatcher, `
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
const cli = ${JSON.stringify(cli)};
if (existsSync(cli)) {
  const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { encoding: "utf8" });
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;
}
`);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    WAYSTATION_STORE: join(dir, "store"),
  };
  return { dir, file, dispatcher, env };
}

function preview({ dir, file, dispatcher, env }) {
  const result = spawnSync(process.execPath, [dispatcher, "--project", "alpha", file], {
    cwd: dir, env, encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `preview failed:\n${result.stderr}`);
  return result.stdout;
}

function unmapped(report, id, field) {
  return report.unmapped.find((item) => item.original_id === id && item.field === field);
}

test("preview faithfully maps a Beads export and reports unresolved information", (t) => {
  const input = fixture(t);
  const before = readFileSync(input.file, "utf8");
  const entries = readdirSync(input.dir);
  const stdout = preview(input);
  assert.ok(stdout.trim(), "no preview available: expected a migration report");
  assert.equal(preview(input), stdout, "same export must produce byte-identical report");
  assert.equal(readFileSync(input.file, "utf8"), before, "preview must not change export");
  assert.deepEqual(readdirSync(input.dir), entries, "preview must not create a store or other files");

  const report = JSON.parse(stdout);
  assert.ok(Array.isArray(report.records), "records array is required");
  assert.ok(Array.isArray(report.unmapped), "unmapped array is required");
  for (const item of report.unmapped) {
    assert.ok(item.original_id && item.field && item.reason, "each unresolved item must identify its source and reason");
    assert.ok(Object.hasOwn(item, "value"), "unmapped source value must be retained");
  }
  const records = new Map(report.records.map((item) => [item.original_id, item]));
  for (const id of ["demo-root", "demo-root.1", "demo-block", "demo-urgent", "demo-odd"]) {
    assert.ok(records.has(id), `missing source issue ${id}`);
    assert.ok(records.get(id).id, `missing proposed ID for ${id}`);
    assert.equal(records.get(id).project, "alpha", "ownership must come from the explicit import context");
  }
  assert.equal(new Set([...records.values()].map((r) => r.id)).size, records.size, "IDs must be unique");
  const parent = records.get("demo-root");
  const child = records.get("demo-root.1");
  const blocker = records.get("demo-block");
  assert.equal(parent.type, "epic");
  assert.equal(child.type, "bug");
  assert.equal(blocker.type, "task");
  assert.equal(child.name, "Child");
  assert.equal(child.description, "Details");
  assert.equal(parent.notes, "Parent notes");
  assert.equal(child.notes, "Child notes");
  assert.equal(parent.status, "open");
  assert.equal(child.status, "in-progress");
  assert.equal(blocker.status, "closed");
  assert.equal(child.parent, parent.id);
  assert.deepEqual(child.blocked_by, [blocker.id]);
  const sibling = records.get("demo-root.2");
  const grandchild = records.get("demo-root.1.1");
  assert.ok(sibling && grandchild, "all descendants must have proposed mappings");
  assert.equal(sibling.parent, parent.id);
  assert.equal(grandchild.parent, child.id);
  for (const [descendant, mappedParent] of [[child, parent], [sibling, parent], [grandchild, child]]) {
    assert.match(descendant.id.slice(mappedParent.id.length), /^\.[1-9]\d*$/, "child IDs must extend their mapped parent with a numeric segment");
    assert.ok(descendant.id.startsWith(`${mappedParent.id}.`));
  }
  assert.notEqual(child.id, sibling.id, "siblings need distinct deterministic IDs");
  for (const id of ["demo-root", "demo-root.1", "demo-block", "demo-odd"]) {
    const record = records.get(id);
    const original = source.find((item) => item.id === id);
    assert.equal(record.priority, `P${original.priority}`, `${id} priority must preserve its numerical value`);
  }
  assert.ok(unmapped(report, "demo-urgent", "priority"), "P0 has no equivalent and must not be silently converted");
  assert.ok(unmapped(report, "demo-urgent", "issue_type"), "feature type requires an explicit decision");
  assert.ok(unmapped(report, "demo-odd", "status"), "unsupported status must be reported");
  assert.ok(unmapped(report, "demo-odd", "issue_type"), "unsupported type must be reported");
  for (const id of ["demo-no-status", "demo-bad-status", "demo-empty-status"]) {
    assert.ok(unmapped(report, id, "status"), `${id} invalid status must be reported without throwing`);
  }
  assert.ok(unmapped(report, "demo-unsafe", "estimate"), "unsafe integer field must be reported");
  assert.ok(JSON.stringify(report).includes("9007199254740993"), "report must preserve exact unsafe integer source evidence, for example in a raw source line");
  assert.equal(unmapped(report, "demo-blank", "title")?.value, "  ", "blank title must be reported with its original value");
  for (const [id, field, value] of [
    ["demo-block", "labels", ["legacy-label"]],
    ["demo-block", "external_ref", "external-123"],
    ["demo-odd", "surprise", "must-not-disappear"],
    ["demo-unknown", "record", source.at(-1)],
  ]) {
    assert.deepEqual(unmapped(report, id, field)?.value, value, `${id}.${field} must be reported without loss`);
  }
});

test("malformed JSONL fails with a line number without changing input", { skip: !existsSync(cli) && "preview CLI not yet available" }, (t) => {
  const input = fixture(t);
  const bytes = `${JSON.stringify(source[0])}\nnot-json\n`;
  writeFileSync(input.file, bytes);
  const result = spawnSync(process.execPath, [input.dispatcher, "--project", "alpha", input.file], {
    cwd: input.dir, env: input.env, encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /line\s*2/i);
  assert.equal(readFileSync(input.file, "utf8"), bytes);
  assert.deepEqual(readdirSync(input.dir), ["export.jsonl", "preview-dispatcher.mjs"]);
});

test("preview requires explicit project context", { skip: !existsSync(cli) && "preview CLI not yet available" }, (t) => {
  const input = fixture(t);
  const result = spawnSync(process.execPath, [input.dispatcher, input.file], {
    cwd: input.dir, env: input.env, encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--project/);
  assert.deepEqual(readdirSync(input.dir), ["export.jsonl", "preview-dispatcher.mjs"]);
});

test("preview rejects an invalid project slug", { skip: !existsSync(cli) && "preview CLI not yet available" }, (t) => {
  const input = fixture(t);
  const result = spawnSync(process.execPath, [input.dispatcher, "--project", "game-2", input.file], {
    cwd: input.dir, env: input.env, encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, "numeric suffix is not a valid project slug");
  assert.match(result.stderr, /project|slug/i);
  assert.deepEqual(readdirSync(input.dir), ["export.jsonl", "preview-dispatcher.mjs"]);
});

test("priority numeric lexemes are not silently rounded into a valid priority", (t) => {
  const input = fixture(t);
  const line = '{"_type":"issue","id":"demo-rounded","title":"Rounded","status":"open","priority":1.0000000000000001,"issue_type":"task"}';
  writeFileSync(input.file, `${line}\n`);
  const stdout = preview(input);
  assert.ok(stdout.trim(), "no preview available: expected a migration report");
  const report = JSON.parse(stdout);
  assert.ok(unmapped(report, "demo-rounded", "priority"), "rounded priority must be explicitly unmapped");
  assert.notEqual(report.records.find((r) => r.original_id === "demo-rounded")?.priority, "P1");
  assert.ok(JSON.stringify(report).includes("1.0000000000000001"), "report must retain the exact source lexeme");
});
