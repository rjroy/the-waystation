# Beads export and staged migration rehearsal

## Scope and safety

This is a disposable acceptance rehearsal, not a cutover procedure. It creates a
new Beads database and a Git repository under `/tmp/opencode`, exports the
fixture, previews the migration, and writes a new isolated Waystation candidate.
It never points at a live Beads database or Waystation store. Do not substitute an
existing checkout, source, repository, or stage. The reproduction runs in a
clean environment, excluding inherited Beads, Git, and Waystation routing overrides.

Migration and candidate read-back here are authority-local operations. The
local issue helper checks the isolated stage directly; this does not exercise
the HTTPS application clients or make the staged store available to them.

Verified with `bd version 1.2.2 (6c124203e)` and Node.js v26. The export is
JSONL, not a full Beads database backup: it omits history and non-issue tables.
See `bd export --help` and `bd init --help` for version-specific behavior.

## Reproduce and verify

Run the following from the root of this plugin checkout with `bd` 1.2.2, Git,
Node.js and `sha256sum` installed. The source export is inside `source`, not at
the fixture root: the stage must not overlap the source directory. The target
stage must not exist before the stage command. IDs vary by run.

```sh
env -i PATH="$PATH" CHECKOUT="$(pwd -P)" bash <<'REHEARSAL_SCRIPT'
set -eu
REHEARSAL="$(mktemp -d /tmp/opencode/beads-rehearsal.XXXXXX)"
printf 'Fixture: %s\n' "$REHEARSAL"
mkdir -p "$REHEARSAL/home" "$REHEARSAL/source" "$REHEARSAL/repository"
export HOME="$REHEARSAL/home" XDG_CONFIG_HOME="$REHEARSAL/config"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=Rehearsal GIT_AUTHOR_EMAIL=rehearsal@example.invalid
export GIT_COMMITTER_NAME=Rehearsal GIT_COMMITTER_EMAIL=rehearsal@example.invalid
export USER=Rehearsal BEADS_ACTOR=Rehearsal
export WAYSTATION_STORE="$REHEARSAL/live"
git init -q "$REHEARSAL/repository"
cd "$REHEARSAL/source"
bd version
bd init --prefix demo --skip-agents --skip-hooks --non-interactive
bd where --json > "$REHEARSAL/where.json"
node - "$REHEARSAL" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const dir = process.argv[2];
const where = JSON.parse(fs.readFileSync(`${dir}/where.json`, 'utf8'));
assert.equal(fs.realpathSync(where.path), fs.realpathSync(`${dir}/source/.beads`));
assert.equal(fs.realpathSync(where.database_path), fs.realpathSync(`${dir}/source/.beads/embeddeddolt`));
assert.equal(where.prefix, 'demo');
console.log(`bd where verified: ${where.path}, ${where.database_path}`);
NODE
ROOT="$(bd create 'Root item' --type epic --priority 1 --description 'Root description' --notes 'Root notes' --silent)"
CHILD="$(bd create 'Child item' --type bug --priority 2 --description 'Child description' --notes 'Child notes' --labels legacy --silent)"
BLOCKER="$(bd create 'Blocker item' --type task --priority 4 --description 'Blocker description' --notes 'Blocker notes' --silent)"
test -n "$ROOT" && test -n "$CHILD" && test -n "$BLOCKER"
bd dep add "$CHILD" "$ROOT" --type parent-child
bd dep add "$CHILD" "$BLOCKER" --type blocks
bd update "$ROOT" --status in_progress
bd update "$BLOCKER" --status closed
bd export > "$REHEARSAL/source/export.jsonl"
sha256sum "$REHEARSAL/source/export.jsonl" > "$REHEARSAL/export.sha256"
cat "$REHEARSAL/export.sha256"
cd "$CHECKOUT"
node bin/waystation-migrate.mjs --project alpha "$REHEARSAL/source/export.jsonl" > "$REHEARSAL/preview.json"
echo 'preview exit=0'
test ! -e "$REHEARSAL/stage"
node bin/waystation-migrate.mjs --project alpha --stage "$REHEARSAL/stage" --repository "$REHEARSAL/repository" "$REHEARSAL/source/export.jsonl" > "$REHEARSAL/stage.json"
echo 'stage exit=0'
node - "$CHECKOUT" "$REHEARSAL" "$ROOT" "$CHILD" "$BLOCKER" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const [checkout, dir, root, child, blocker] = process.argv.slice(2);
const lines = fs.readFileSync(`${dir}/source/export.jsonl`, 'utf8').trimEnd().split('\n');
const source = new Map(lines.map(line => { const value = JSON.parse(line); return [value.id, { value, line }]; }));
const preview = JSON.parse(fs.readFileSync(`${dir}/preview.json`, 'utf8'));
const stage = JSON.parse(fs.readFileSync(`${dir}/stage.json`, 'utf8'));
assert.deepEqual(stage, preview);
assert.equal(source.size, 3);
assert.equal(stage.records.length, 3);
const records = new Map(stage.records.map(record => [record.original_id, record]));
assert.equal(records.size, 3);
const expected = new Map([[root, ['Root item', 'Root description', 'Root notes', 'in_progress', 1, 'epic']],
  [child, ['Child item', 'Child description', 'Child notes', 'open', 2, 'bug']],
  [blocker, ['Blocker item', 'Blocker description', 'Blocker notes', 'closed', 4, 'task']]]);
for (const [id, fields] of expected) {
  const s = source.get(id).value;
  assert.deepEqual([s.title, s.description, s.notes, s.status, s.priority, s.issue_type], fields);
  const record = records.get(id);
  const result = spawnSync(process.execPath, [`${checkout}/bin/waystation-issue.mjs`, 'get'], {
    env: { ...process.env, WAYSTATION_STORE: `${dir}/stage` }, input: JSON.stringify({ id: record.id }), encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr);
  const got = JSON.parse(result.stdout);
  assert.deepEqual([got.id, got.project, got.name, got.description, got.notes, got.status, got.priority, got.type],
    [record.id, 'alpha', s.title, s.description, s.notes, s.status.replaceAll('_', '-'), `P${s.priority}`, s.issue_type]);
  const edges = s.dependencies || [];
  const parents = edges.filter(edge => edge.type === 'parent-child');
  const blocks = edges.filter(edge => edge.type === 'blocks');
  assert.equal(got.parent, parents.length ? records.get(parents[0].depends_on_id).id : null);
  assert.deepEqual(got.blocked_by, blocks.map(edge => records.get(edge.depends_on_id).id));
  console.log(`get ${id} => ${got.id}: ${got.name}, ${got.status}, ${got.priority}, ${got.type}, parent=${got.parent}, blocked_by=${JSON.stringify(got.blocked_by)}, notes=${JSON.stringify(got.notes)}`);
}
const edges = source.get(child).value.dependencies;
assert.deepEqual(edges.map(e => [e.issue_id, e.depends_on_id, e.type]).sort(),
  [[child, root, 'parent-child'], [child, blocker, 'blocks']].sort());
assert.ok(stage.unmapped.length > 0);
for (const item of stage.unmapped) {
  const original = source.get(item.original_id);
  assert.ok(original && item.reason);
  assert.equal(item.source_line, original.line);
  const dependency = /^dependencies\[(\d+)\]$/.exec(item.field);
  assert.deepEqual(item.value, dependency ? original.value.dependencies[Number(dependency[1])] : original.value[item.field]);
  console.log(`unmapped ${item.original_id} ${item.field}: ${JSON.stringify(item.value)} (${item.reason})`);
}
assert.ok(stage.unmapped.some(item => item.original_id === child && item.field === 'labels'));
for (let i = 0; i < edges.length; i++) assert.ok(stage.unmapped.some(item => item.original_id === child && item.field === `dependencies[${i}]`));
console.log('source fields, edge intent, preview/stage and unmapped originals: OK');
NODE
sha256sum -c "$REHEARSAL/export.sha256"
REHEARSAL_SCRIPT
```

All commands must exit 0. Inspect the printed unmapped values and the full
`preview.json` and `stage.json`, including each `source_line`. This fixture
reports labels, audit/timestamp/count fields, and dependency metadata without
target equivalents. Edge metadata being unmapped does not mean the corresponding
parent or blocker edge was dropped; the `get` checks verify their intent. Resolve
all losses explicitly before considering a real migration.

## Discard and limits

After review, discard only the candidate, then verify rollback and the export:
The reproduction runs in a child shell, so first set `REHEARSAL` to the exact
fixture path it printed (not another path):

```sh
REHEARSAL='/tmp/opencode/beads-rehearsal.REPLACE_WITH_PRINTED_SUFFIX'
case "$REHEARSAL" in /tmp/opencode/beads-rehearsal.*) test -d "$REHEARSAL/stage" && printf 'Discard candidate: %s\n' "$REHEARSAL/stage" && rm -rf -- "$REHEARSAL/stage" ;; *) echo 'refusing unexpected path' >&2; exit 2 ;; esac
test ! -e "$REHEARSAL/stage" && echo 'candidate discarded'
test ! -e "$REHEARSAL/live" && echo 'isolated live store absent'
sha256sum -c "$REHEARSAL/export.sha256"
```

Retain the fixture and reports for diagnosis, or after verifying its exact path,
remove it with `case "$REHEARSAL" in /tmp/opencode/beads-rehearsal.*) rm -rf -- "$REHEARSAL" ;; *) echo 'refusing unexpected path' >&2; exit 2 ;; esac`.
If a command fails, stop; do not retry against a real project. This small fixture
does not cover all record kinds, custom fields, dependency graphs, scale, or
production data. A real cutover still requires loss resolution, a verified full
source snapshot, restore rehearsal, and explicit authorization. Beads remains
authoritative until then.
