# The Waystation

The Waystation is a personal creative engineering environment. This package currently ships Waystation, a personal project-management plugin for OpenCode, intended for one local, private Markdown checkout. The test suite runs against the installed OpenCode version; no supported-version range is declared. Waystation tracks this repository's work. This pilot is not a production cutover.

## Install

OpenCode installs and manages the plugin package itself. The released channel is pinned by tag:

```sh
opencode plugin add github:rjroy/the-waystation#v1.0.0
```

The command shims `waystation`, `waystation-backup` and `waystation-migrate` ship with the same release. [docs/ai-install.md](docs/ai-install.md) is the full runbook: the shared store, the configuration entry, and the development channel.

## Development channel

Two ways to work on the plugin without releasing it.

**Test the working copy.** The suite loads the working tree itself, drives a real OpenCode host and a real terminal, and keeps its own store. Nothing is released, nothing deployed, nothing shared:

```sh
node --test tests/*.test.mjs
```

**Run the working copy in a session.** OpenCode keeps the first plugin it loads under a given id, and it reads the global configuration before the project's. A project-local entry therefore cannot displace a released plugin: both load, the released one stays active, and the local one is reported as a duplicate. To run the working copy instead, give OpenCode a separate configuration scope whose plugin entry names the checkout:

```sh
XDG_CONFIG_HOME=~/.local/share/waystation/dev-config opencode
```

That scope is a separate configuration directory, and the host looks for `opencode/opencode.json` inside it, so the layout is:

```text
~/.local/share/waystation/dev-config/
└── opencode/
    ├── opencode.json      a copy of the global configuration
    └── plugins -> ~/.config/opencode/plugins
```

The copy differs from the global configuration in one entry: the plugin names the checkout and a disposable copy of the store, so a change to the plugin cannot reach the shared store. Refresh the copy when the global configuration changes.

## Disposable local install

This rehearsal installs the packed artifact from the working tree, not the released channel. Use only disposable checkouts for the plugin/store and project A. Linux, Git 2.31 or newer, `flock` (util-linux), Node.js, and OpenCode are required. Registration uses `git rev-parse --path-format=absolute` (Git 2.31+); backup checkpoints use plain Git plumbing. The local npm-pack/install/bin rehearsal was run with Node.js `v26.13.1` and Git `2.56.1`; these are tested runtimes, not declared minimums.

Pack the package from the source checkout and install its tarball under an isolated prefix (no publish step):

```sh
npm pack --ignore-scripts --pack-destination /tmp/opencode
npm install --prefix /tmp/opencode/waystation-install --ignore-scripts --no-audit --no-fund \
  /tmp/opencode/the-waystation-1.1.0.tgz
```

Create a disposable Git checkout for the store and another Git repository for project A. Set the absolute `WAYSTATION_STORE` path **before** initializing the store:

```sh
mkdir -p /tmp/opencode/waystation-checkout /tmp/opencode/project-A
git -C /tmp/opencode/waystation-checkout init
git -C /tmp/opencode/project-A init
export WAYSTATION_STORE=/tmp/opencode/waystation-checkout/data
export PATH="/tmp/opencode/waystation-install/node_modules/.bin:$PATH"
cd /tmp/opencode/waystation-checkout
waystation init
waystation register alpha /tmp/opencode/project-A
```

The installed package creates npm shims `waystation`, `waystation-backup`, and `waystation-migrate`. Registration requires a Git repository and a lowercase alphanumeric project slug. The store's `data/` directory is tracked content on the checkout's branch by design; keep credentials out of Git and out of the package.

### Managed AGENTS.md block

`waystation setup` installs a managed block into each registered project's root `AGENTS.md`, marked with `<!-- BEGIN/END WAYSTATION INTEGRATION -->` comments. The block is generated from the single content constant in `src/agents-setup.mjs`; running setup again replaces the marked region in place, keeps hand-written content before and after it, and appends to files that have no block yet. It is an explicit command, never run implicitly at session start.

Set the same `WAYSTATION_STORE` in the OpenCode process environment. In project A, create a project-local `opencode.json` with the absolute installed package path as **one** plugin entry:

```json
{
  "plugins": ["/tmp/opencode/waystation-install/node_modules/the-waystation"]
}
```

Do not add `/tui` as a second plugin. Keep private data and credentials out of configuration and package contents.

## Issue workflows

The server primer points to `waystation_help()` and `waystation_work()`. Find searches issue IDs and names in the active project, including blocked and closed issues; use an explicit project only for a deliberate cross-project read. Use `waystation_help({topic:"issues"})` to see the issue-tool names and inputs:

```js
waystation_issue_find({ query: "parser" })
waystation_issue_get({ id: "alpha-abc" })
waystation_issue_create({ type: "task", name: "Handle parser error" })
```

Claim a ready issue as the calling session. Keep the returned epoch and generation as the claim token. Release with that exact token; takeover must name the current claimant and token, and returns a new token that invalidates the old one:

```js
waystation_issue_claim({ id: "alpha-abc" })
waystation_issue_release({ id: "alpha-abc", epoch: "<claim epoch>", generation: 1 })
waystation_issue_takeover({
  id: "alpha-abc", previousSession: "<current session>",
  epoch: "<current claim epoch>", generation: 1
})
```

For an edit or reparent, first get the current revision. Reparenting changes the parent link, not the issue ID:

```js
waystation_issue_patch({
  id: "alpha-abc", revision: "<current revision>",
  changes: { parent: "alpha-def" }
})
```

Stale revisions fail without applying the edit. For subtree transfer, preview and inspect the affected IDs/token, then confirm with that token; if the preview is stale, make a new preview:

```js
waystation_issue_transfer_preview({ id: "alpha-abc", destination: "beta" })
waystation_issue_transfer_confirm({
  id: "alpha-abc", destination: "beta", token: "<preview token>"
})
```

When another session changes work, refresh without replacing the conversation, then review current content and revisions before editing:

```js
waystation_refresh({ issueIds: ["alpha-abc"] })
```

An issue is one Markdown file with frontmatter and a unique generated divider between description and notes. Preserve both when editing manually. A missing or duplicated divider is an error; do not guess the split. Unambiguous legacy records upgrade on their next successful system write.

With the TUI integration loaded, `/waystation-work` opens the read-only work view. Select an issue for details without claiming it; `r` refreshes, and Esc backs out or closes.

### Knowledge curation

Import source with `waystation_knowledge_import({project:"alpha",data:"..."})`. This creates a pending proposal and dispatches a curator; a distinct reviewer must accept or reject the exact candidate bytes. If rejected, inspect the proposal and have the curator revise it. If dispatch remains pending, use `waystation_knowledge_redispatch`. Preserve conflicting source claims and ask the operator to decide; do not infer a resolution.

## Version checks

Host tests resolve the installed OpenCode binary from PATH; set `OPENCODE_HOST_BIN` to override. The version command must expand the variable:

```sh
export OPENCODE_HOST_BIN=/absolute/path/to/opencode
"$OPENCODE_HOST_BIN" --version
node --version
OPENCODE_HOST_BIN="$OPENCODE_HOST_BIN" node --test tests/host-readiness.test.mjs
OPENCODE_HOST_BIN="$OPENCODE_HOST_BIN" node --test tests/host-refresh.test.mjs
OPENCODE_HOST_BIN="$OPENCODE_HOST_BIN" node --test tests/host-knowledge.test.mjs
OPENCODE_HOST_BIN="$OPENCODE_HOST_BIN" node --test --test-name-pattern='Waystation shows' tests/tui-work.test.mjs
```

Prior disposable host checks are documented in `.lore/work/validation/projman-readiness.md`; they are not deployment or cutover evidence.

## Backup

Backups are Git itself. `data/` is tracked on the checkout's branch; a checkpoint is a path-scoped commit of `data`; recovery is ordinary Git (`git checkout`, `git revert`, `git log`). The backup command binds to the Git checkout that contains `WAYSTATION_STORE`; it can be invoked from elsewhere, but running it from that checkout is recommended. Git checkpoints need a commit identity; set it **locally in the checkout only**, never globally:

```sh
cd /tmp/opencode/waystation-checkout
git config user.name "Waystation Fixture"
git config user.email "fixture@example.invalid"
waystation-backup checkpoint
```

A checkpoint commits `data` on the current branch and leaves unrelated staged checkout state untouched. An unchanged data directory is a clean no-op. The allocator continuity guard refuses creation when committed history carries an issued ID that the live ledger no longer lists: Git history is the reservation evidence, so a rolled-back or reverted ledger must be reconciled with Git, not by deleting IDs.

Publishing is a separate, explicit operation:

```sh
waystation-backup push --remote origin --branch master
```

Push publishes the current HEAD to the named branch of the configured remote. Nothing pushes automatically unless you schedule it.

## Beads migration rehearsal

[docs/beads-rehearsal.md](docs/beads-rehearsal.md) documents the disposable Beads v1.2.2 export-to-stage rehearsal. It exports a fresh fixture, previews, then stages into a disposable store with the actual command:

```sh
node bin/waystation-migrate.mjs --project alpha --stage "$REHEARSAL/stage" \
  --repository "$REHEARSAL/repository" "$REHEARSAL/source/export.jsonl"
```

The recorded fixture stage, normal issue-interface read-back, loss reports, and candidate discard passed. This rehearses an isolated import only; it does not change a live Beads database or authorize cutover. Beads remains authoritative.
