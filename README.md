# The Waystation

The Waystation is a personal creative engineering environment. This package currently ships Waystation, a personal project-management plugin for OpenCode, intended for one local, private Markdown checkout. The test suite runs against the installed OpenCode version; no supported-version range is declared. Waystation tracks this repository's work. This pilot is not a production cutover.

## Install

OpenCode installs and manages the plugin package itself. The released channel is pinned by tag:

```sh
opencode plugin add github:rjroy/the-waystation#v1.2.0
```

The command shims `waystation`, `waystation-backup` and `waystation-migrate` ship with the same release. [docs/ai-install.md](docs/ai-install.md) is the full runbook: the shared store, the configuration entry, and the development channel.

For an operator-managed Linux user service, CLI, OpenCode plugin, and Herdr profile from a versioned artifact, see the [standalone installer](docs/waystation-installer.md).

For the focused CI suite, local artifact build and smoke test, and GitHub publication, see the [release runbook](docs/waystation-release.md).

## Development

Develop against the suite. It loads the working tree itself, drives a real OpenCode host and a real terminal, and keeps its own store. Nothing is released, nothing deployed, nothing shared:

```sh
node --test tests/*.test.mjs
```

The released plugin stays installed and untouched while you work, so a change in progress cannot reach the shared store. OpenCode keeps the first plugin it loads under a given id and reads the global configuration before the project's, so a project-local entry cannot displace the release: a second entry loads alongside it and is reported as a duplicate. Running the working copy in an interactive session would take a separate configuration directory, which is a copy of the global configuration and goes stale. The suite is the development channel.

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

This rehearsal exercises generic Waystation setup only. The synthetic `project-A` repository has no GitHub origin, so it cannot run Wick on its own. Use the [Wick prerequisites](#wick-whats-next) for that integration.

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

From a registered Git checkout or any of its subdirectories, list issues in
the configured local store:

```sh
waystation issue list
waystation issue list --priority P2 --json
waystation issue list --project alpha --all
waystation issue list --project alpha --status closed
```

Each row shows the issue ID, priority, status, and title. The default includes
open and in-progress issues, even when blocked. `--all` also includes closed
issues. `--status` selects exactly one status, and `--priority` filters by
`P1`, `P2`, `P3`, or `P4`. JSON output uses the same filters and returns
`{ project, issues }` with the title in each issue's `name` field.
Use `--project <slug>` to override detection or when the checkout cannot be
matched to one registered project. For observations, use `waystation observation list`.

With `WAYSTATION_SOCKET` or `WAYSTATION_URL` configured, issue listing reads
from the Waystation service and never falls back to a local store. Use
`--project <slug>` or set `WAYSTATION_PROJECT` to select a project explicitly.
When both are set, they must match. Otherwise, the service matches the
checkout's GitHub `origin` to its registrations. If it cannot find one unique
match, use `--project <slug>`. Listing does not require a session or write access.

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

### Observations

An observation is an existing issue with status `observation`: capture a thought before deciding whether it is work. It is excluded from `waystation_work()` and the remote work response. The existing agent issue-create tool permits an explicit `observation` status while defaulting to `open`; find/get/patch use the existing issue tools. No new agent tool is added. If packaging a temporary reader-only artifact for rollout, suppress observation creation there until the human writer is activated.

The authority-local Observation CLI can also read across registered projects without writing: its compact overview returns at most eight rows with the exact total. Ordering is stable, not chronological; browse a selected project for its full list.

For remote Herdr capture, configure the [Windows observation service adapter](herdr/README.md#configure-windows-observation-capture-through-the-service) with one registered project and a Unix-socket or HTTPS service endpoint. HTTPS requires verified TLS. Service mode does not fall back to direct store access. Observation writes require `WAYSTATION_OBSERVATION_WRITE=1`; issue writes separately require `WAYSTATION_APPLICATION_WRITE=1`. Both are read-only by default. Trusted programs may assert session context for claims; OpenCode supplies the actual session and scope from host context, with no extra login. Read-only knowledge lookup and refresh are available. Protected knowledge writes/import/redispatch require host authentication; see the [protected knowledge operator guide](docs/waystation-protected-knowledge.md). No live deployment is authorized or claimed. Native Windows acceptance remains outstanding.

The human CLI also operates on the configured authority-local store and requires an explicit registered project. For local use:

```sh
waystation observation create --project alpha --text "Maybe retry hides the error"
waystation observation projects
waystation observation list --project alpha
waystation observation get --project alpha --id alpha-abc
waystation observation patch --project alpha --id alpha-abc \
  --revision "<revision returned by get>" --text "Edited thought"
waystation observation patch --project alpha --id alpha-abc \
  --revision "<revision returned by the preceding patch>" --status open
```

Re-read with `get` when needed and use the fresh opaque revision returned by that command; after each successful patch, use its returned revision for the next patch. Text and status may be changed together in one revision-checked patch; the human UI may present editing and promotion/closure as separate actions. Promotion is an explicit status change to `open`; closure is explicit `--status closed`. Observations are no longer returned by the observation list after promotion or closure. The current source/test contract is exercised by `tests/observation-cli.test.mjs`; do not assume the installed/released package includes this CLI until its package manifest and artifact have been verified.

### Wick: What's next?

Wick is an optional background agent that recommends what deserves attention in each project. Waystation keeps only the latest answer per project. After the first evaluation, changes to that project's Waystation work items trigger another one. Opening the sidebar or its detail view reads the saved answer; neither sidebar actions nor repository file changes alone trigger an evaluation.

Set `WAYSTATION_WICK=1` in the **Waystation service process** environment to opt in. `WAYSTATION_WICK_MODEL` defaults to `openai/gpt-6.2-sol#medium`; set it to override the model.

Before trying Wick:

1. Use an existing local checkout with its real GitHub `origin`. If it isn't already registered in the Waystation service's store, register the absolute checkout path with `waystation register <slug> <absolute-checkout-path>` against that store. Wick only uses a checkout whose GitHub identity Waystation can verify against the registered project.
2. Use an already running shared OpenCode **2.5.1** service. It must load the updated Waystation plugin, which guards Wick's recommendation-only sessions and must resolve that checkout to the same Waystation project in the same store.

Wick connects through the official `@opencode/client` and reuses the shared service's normal project configuration, server plugins, and saved provider connection. No duplicate provider credentials are needed. Wick does not automatically approve reads or writes. If it cannot verify the checkout or reach the shared service and its guard, Wick defers without calling the model. It never starts or replaces the OpenCode service.

For a new disposable local Waystation service, use an initialized store with a project that meets the prerequisites above and a private, writable socket directory. Substitute your own absolute paths:

```sh
WAYSTATION_WICK=1 \
  WAYSTATION_STORE=/absolute/path/to/disposable/store \
  WAYSTATION_SOCKET=/absolute/path/to/private/run/service.sock \
  WAYSTATION_INGRESS=local \
  node bin/waystation-service.mjs
```

Read the saved answer for a registered project with `waystation service wick latest --project <slug>`. The command uses one explicit endpoint: `WAYSTATION_SOCKET` (an absolute local socket path) or `WAYSTATION_URL` (an HTTPS origin). For a local query without setting either variable, pass the socket just to the command:

```sh
waystation service wick latest --project alpha \
  --service-socket /absolute/path/to/private/run/service.sock
```

For the sidebar, see [Configure Wick in Herdr](herdr/README.md#configure-wick-in-herdr). Wick's mascot reference is `public/assets/moth-atlas.webp` from the `rjroy.github.io` vault. The sprite sheet is not a runtime dependency.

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

### Observation reader rollout

No live deployment or installed-version inventory has been verified. Older local plugins or services that scan canonical issue files may reject an `observation` status, even though the work query and remote work payload intentionally filter observations out. Roll out readers before writers: first ship compatible canonical-store scanners without enabling human capture or exposing observation creation through agent tools. If the packaged artifact bundles readers and writers together, stage a reader-only artifact/entrypoint before making the writer reachable. Then verify the prior Windows remote-work client against a persisted fixture and the new readers; this is fixture evidence only, not a Windows or native-UI support claim. Activate human writers only after those checks. Do not roll back to an old store scanner after observations have been persisted; retain compatible readers or perform an explicitly validated reverse migration. No restore compatibility or restore procedure is claimed here.

## Beads migration rehearsal

[docs/beads-rehearsal.md](docs/beads-rehearsal.md) documents the disposable Beads v1.2.2 export-to-stage rehearsal. It exports a fresh fixture, previews, then stages into a disposable store with the actual command:

```sh
node bin/waystation-migrate.mjs --project alpha --stage "$REHEARSAL/stage" \
  --repository "$REHEARSAL/repository" "$REHEARSAL/source/export.jsonl"
```

The recorded fixture stage, normal issue-interface read-back, loss reports, and candidate discard passed. This rehearses an isolated import only; it does not change a live Beads database or authorize cutover. Beads remains authoritative.
