# The Waystation

The Waystation is a personal creative engineering environment. The Waystation service owns a private Markdown store. OpenCode, Herdr, and application CLI commands use the service over HTTPS, including when they run on the same machine as the daemon. The test suite runs against the installed OpenCode version; no supported-version range is declared. Waystation tracks this repository's work. This pilot is not a production cutover.

## Install

### Standalone Waystation

One script installs the service, the CLI, the OpenCode plugin, the Herdr layout and mods, and optionally Wick Daily:

```sh
./scripts/install.sh --build \
  --ingress tailscale --url https://<host>.<tailnet>.ts.net --wick-daily
```

`--build` builds the release from this checkout. Use `--release <dir-or-tar.gz>` instead to install a release you already have.

The release is installed to `~/.local/lib/waystation-service/release`, and every client points at that fixed path. An upgrade stops the service, moves the old release aside, installs the new one, starts the service, and probes it. If the probe fails the previous release is put back and the service restarted. The old release is deleted only after the new one answers. Run `--help` for all options, `--dry-run` to preview, or `--keep-bak` to retain the previous release.

Wick Daily is installed unscheduled. Enable it explicitly when you want it:
`systemctl --user enable --now wick-daily.timer`.

For CI, local artifact build and smoke tests, and GitHub publication, see the [release runbook](docs/waystation-release.md). The older staged-release installer, its plan and approval digest, and the rollback receipt format remain in `docs/waystation-installer.md` for deployments that already use them.

### OpenCode client only

If you already have a Waystation service and only need the OpenCode plugin, let OpenCode install and manage its own client package. This does not install the daemon, Herdr, or Wick Daily. Set `WAYSTATION_RELEASE_TAG` to the approved tag for a compatible build before running:

```sh
opencode plugin add "github:rjroy/the-waystation#${WAYSTATION_RELEASE_TAG:?Set the approved release tag}"
```

An existing tag does not include later working-tree changes. The [OpenCode setup runbook](docs/ai-install.md) describes the HTTPS configuration for a compatible build. Use `serviceUrl` in the OpenCode plugin options and `WAYSTATION_URL` for application CLI commands. Use an HTTPS origin with a trusted certificate, without credentials, a path, a query, or a fragment. There is no socket or direct-store fallback.

Only the daemon and authority-local commands need store access. On the authority, set `WAYSTATION_STORE` to the absolute store path alongside `WAYSTATION_URL` and leave `WAYSTATION_MODE` and `WAYSTATION_SOCKET` unset. Administration (`waystation init`, `register`, `setup`, and related commands) uses the explicit local store. A URL-only shell cannot run those commands, and explicit `WAYSTATION_MODE=service` blocks them even when a store is set. Application commands use HTTPS only and ignore the store setting. `waystation-migrate` remains a separate local rehearsal command with its own staging safeguards. See [Waystation doctor](docs/waystation-doctor.md) for read-only checks of the local store.

The daemon's private Unix socket is for ingress and operator readiness checks, not application configuration. Configuring a client URL does not provision ingress; see the [service pilot](docs/waystation-service-pilot.md) for the separate approval and verification steps.

## Development

Develop against the suite. It loads the working tree itself, drives a real OpenCode host and a real terminal, and keeps its own store. Nothing is released, nothing deployed, nothing shared:

```sh
node --test tests/*.test.mjs
```

The released plugin stays installed and untouched while you work, so a change in progress cannot reach the shared store. OpenCode keeps the first plugin it loads under a given id and reads the global configuration before the project's, so a project-local entry cannot displace the release: a second entry loads alongside it and is reported as a duplicate. Running the working copy in an interactive session would take a separate configuration directory, which is a copy of the global configuration and goes stale. The suite is the development channel.

## Disposable local install

This rehearsal installs the packed artifact from the working tree and exercises local administration, not HTTPS connectivity. Use only disposable checkouts for the store and project A. Linux, Git 2.31 or newer, `flock` (util-linux), and Node.js are required. Registration uses `git rev-parse --path-format=absolute` (Git 2.31+); backup checkpoints use plain Git plumbing. The earlier npm-pack/install/bin rehearsal used Node.js `v26.13.1` and Git `2.56.1`; these are tested runtimes, not declared minimums.

Pack the package from the source checkout and install its tarball under an isolated prefix (no publish step):

```sh
tarball="$(npm pack --ignore-scripts --pack-destination /tmp/opencode)"
npm install --prefix /tmp/opencode/waystation-install --ignore-scripts --no-audit --no-fund \
  "/tmp/opencode/$tarball"
```

Create a disposable Git checkout for the store and another Git repository for project A. In this scratch shell, unset any mode or socket override and set the absolute `WAYSTATION_STORE` path **before** initializing the store:

```sh
mkdir -p /tmp/opencode/waystation-checkout /tmp/opencode/project-A
git -C /tmp/opencode/waystation-checkout init
git -C /tmp/opencode/project-A init
unset WAYSTATION_MODE WAYSTATION_SOCKET
export WAYSTATION_STORE=/tmp/opencode/waystation-checkout/data
export PATH="/tmp/opencode/waystation-install/node_modules/.bin:$PATH"
cd /tmp/opencode/waystation-checkout
waystation init
waystation register alpha /tmp/opencode/project-A --name "Project Alpha"
```

This rehearsal exercises generic Waystation setup only. The synthetic `project-A` repository has no GitHub origin, so it cannot run Wick on its own. Use the [Wick prerequisites](#wick-whats-next) for that integration.

The installed package creates npm shims `waystation`, `waystation-service`, `waystation-migrate`, and `waystation-herdr`. Registration requires a Git repository and an alphanumeric project ID (`global` is reserved). The ID is stored lowercase. `--name` sets a separate display name; without it, the ID is the display name. The store's `data/` directory is tracked content on the checkout's branch by design; keep credentials out of Git and out of the package.

Run `waystation set-project-name <id> <display-name>` on the authority with `WAYSTATION_STORE` set to change only the display name. The command accepts the current project ID or a prior ID.

Use `waystation rename-project <old-id> <new-id> [--name <display-name>]` to change the ID. By default the display name stays the same. Supply `--name` to change both in one recoverable update. The command changes issue prefixes while keeping their suffixes and updates structured references. Old project and issue IDs remain valid links, and the prior project IDs cannot be registered or used as rename destinations. Re-read an affected issue before patching it, since rewriting its metadata changes its revision. Project knowledge keeps its original storage scope so existing revisions and reviews remain valid; use the canonical project ID or an alias to access it through Waystation. Save the change with [ordinary Git](#backup).

### Managed AGENTS.md block

`waystation setup` installs a managed block into each registered project's root `AGENTS.md`, marked with `<!-- BEGIN/END WAYSTATION INTEGRATION -->` comments. The block is generated from the single content constant in `src/agents-setup.mjs`; running setup again replaces the marked region in place, keeps hand-written content before and after it, and appends to files that have no block yet. It is an explicit command, never run implicitly at session start.

To continue with OpenCode, first make the disposable store available through an approved HTTPS origin. In a separate, isolated OpenCode configuration, use one plugin entry pointing to the installed package and that origin. Use an explicit `project` here because project A has no GitHub origin:

```json
{
  "plugins": [
    {
      "package": "/tmp/opencode/waystation-install/node_modules/the-waystation",
      "options": { "serviceUrl": "https://waystation.example.ts.net", "project": "alpha" }
    }
  ]
}
```

Do not add `/tui` as a second plugin. Keep private data and credentials out of configuration and package contents.

## Issue workflows

In a client shell, set `WAYSTATION_URL` to the approved HTTPS origin and
leave legacy `WAYSTATION_SOCKET` and `WAYSTATION_MODE=local` unset. From a
registered GitHub checkout or any of its subdirectories, list issues from the
service:

```sh
export WAYSTATION_URL=https://waystation.example.ts.net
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
Use `--project <slug>` or set `WAYSTATION_PROJECT` to select a project
explicitly. When both are set, they must match. Otherwise, the service
matches the checkout's GitHub `origin` to its registrations. If it cannot
find one unique match, use `--project <slug>`. Listing does not require a
session or write access.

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

For Herdr capture, configure the [shared HTTPS adapter](herdr/README.md#configure-the-waystation-service). Observation writes require `WAYSTATION_OBSERVATION_WRITE=1`; issue writes, new Creations history entries, and [shared Wick model changes](#shared-wick-model) separately require `WAYSTATION_APPLICATION_WRITE=1`. These writes are off by default. Trusted programs may assert session context for claims; OpenCode supplies session and scope from host context. Protected knowledge writes, imports, and redispatch also require host authentication; see the [protected knowledge operator guide](docs/waystation-protected-knowledge.md). No live deployment or native Windows acceptance is claimed here.

The Observation CLI requires the HTTPS origin. Set `WAYSTATION_PROJECT` and use the same slug with `--project` for project-specific operations. With `WAYSTATION_URL` set:

```sh
export WAYSTATION_PROJECT=alpha
waystation observation create --project alpha --text "Maybe retry hides the error"
waystation observation overview
waystation observation list --project alpha
waystation observation get --project alpha --id alpha-abc
waystation observation patch --project alpha --id alpha-abc \
  --revision "<revision returned by get>" --text "Edited thought"
waystation observation patch --project alpha --id alpha-abc \
  --revision "<revision returned by the preceding patch>" --status open
```

The overview returns at most eight rows with the exact total. `overview` and `projects` can run with `WAYSTATION_PROJECT` unset to read across projects. Use `list` for a project's full list. Re-read with `get` when needed and use the fresh opaque revision it returns; after each successful patch, use its returned revision for the next patch. Text and status may be changed together in one revision-checked patch; the human UI may present editing and promotion/closure as separate actions. Promotion is an explicit status change to `open`; closure is explicit `--status closed`. Observations are no longer returned by the observation list after promotion or closure.

### Wick: What's next?

Wick is an optional background agent that recommends what deserves attention in each project. Waystation keeps only the latest answer per project. After the first evaluation, Wick waits at least one hour after the project's last completed evaluation, even if it failed or its result was discarded. Wick evaluates again only if the project's Waystation work has changed, using the latest state. Opening the sidebar or its detail view reads the saved answer; neither sidebar actions nor repository file changes alone trigger an evaluation.

Set `WAYSTATION_WICK=1` in the **Waystation service process** environment to opt in. See [Shared Wick model](#shared-wick-model) to choose the model.

Before trying Wick:

1. Use an existing local checkout with its real GitHub `origin`. If it isn't already registered in the Waystation service's store, register the absolute checkout path with `waystation register <slug> <absolute-checkout-path>` against that store. Wick only uses a checkout whose GitHub identity Waystation can verify against the registered project.
2. Use an already running shared OpenCode **2.5.1** service. It must load the updated Waystation plugin and reach the Waystation authority over HTTPS. Its guard verifies that the checkout resolves to the same registered project. Wick uses the registered checkout on the daemon's side, not Herdr's Creations history.

Wick connects through the official `@opencode/client` and reuses the shared service's normal project configuration, server plugins, and saved provider connection. No duplicate provider credentials are needed. Wick does not automatically approve reads or writes. If it cannot verify the checkout or reach the shared service and its guard, Wick defers without calling the model. It never starts or replaces the OpenCode service.

Read the saved answer for a registered project through the same HTTPS origin:

```sh
WAYSTATION_URL=https://waystation.example.ts.net waystation service wick latest --project alpha
```

For the sidebar, see [Configure Wick in Herdr](herdr/README.md#configure-wick-in-herdr). Wick's mascot reference is `public/assets/moth-atlas.webp` from the `rjroy.github.io` vault. The sprite sheet is not a runtime dependency.

### Wick Magazine

[Open Wick Magazine in Herdr](herdr/README.md#read-wick-magazine) to read a saved issue. The native reader uses HTTPS `POST /v1/wick/magazine/manifest` and `POST /v1/wick/magazine/page`. A project pin is a selector, **not authentication**: admit only readers trusted with the whole portfolio. An empty feed, missing edition, or failed read never starts a job.

**The packaged daemon reads saved issues by default.** To publish an authored JSON manuscript without calling a model, [configure the private Magazine socket](docs/waystation-installer.md#optional-local-magazine-publishing) and use `waystation-magazine publish` on the service host. Never forward the socket through ingress.

[Wick Daily](wick-daily/README.md) is Waystation's optional scheduled offline HTML edition. It does not use the JSON publisher. Installing it does not start a run or enable the timer. The separate [`schedule` command](docs/waystation-installer.md#schedule-wick-daily) verifies the applied deployment, requires explicit consent to daily publication, and may start a catch-up run immediately.

#### Commissioned Magazine

**Commissioning is separate from manual publication.** A saved Wick model, an environment variable, and the operator CLI do not authorize spending. Commissioning requires a separately approved authority integration calling `startService` with `magazine: { operatorSocket, magazineDirectory, reserveInference }`. The trusted reservation implementation must enforce the approved HTTPS provider, configuration revision, model, and spending ceiling for each run, verify the binding before disclosure, and settle the reservation even on cancellation. No live provider grant is included. Do not substitute a local estimate or a model's assertion of its cost.

Use a dedicated, absolute neutral directory outside Git and Mercurial checkouts. Set `magazineDirectory` in the existing Waystation plugin entry's `options` on the guarded OpenCode host to the same canonical path used by the authority. Keep the existing HTTPS configuration, do not add a second plugin entry, and do not register the neutral directory as a project. `WAYSTATION_MAGAZINE_DIRECTORY` configures the daemon-side path when set; it is not required for manual publishing and does not enable commissioning.

The guard uses `POST /v1/wick/magazine/investigate` for scoped evidence reads with a temporary capability bound to the run. This endpoint is not a reader or operator API, and access to the HTTPS origin or a project pin does not provide the capability. Keep private data out of the run's evidence scope unless disclosure to the approved provider is intended.

On the commissioning host, set `WAYSTATION_MAGAZINE_SOCKET` to the separate owner-only (0600) Unix socket in a private directory. The CLI takes one JSON object on stdin; keep approvals and replies private:

```sh
waystation-magazine commission < approved-request.json
waystation-magazine status < job-id.json
```

- A commission contains `requestId`, an absolute `deadline` in Unix milliseconds (within 24 hours), and `authorization`. The latter contains `scope` (`project` or null plus the exact `projects` list), `knowledge` (eligible `{project,path}` pairs), `provider` (`endpoint`, `model`, `revision`), and `budget` (`maxAssignments` up to 8, positive `maxCost` in provider units, `maxActiveMs` up to 2,400,000). Treat submitted evidence and drafts as provider disclosures. No automatic scheduling or image calls.
- `status`, `pause`, `resume`, and `cancel` take `{"jobId":"…"}`. Pause drains an admitted assignment; resume never extends a deadline. Jobs run serially. Retry a lost acknowledgement with the **same** request ID and approval. A held or unknown outcome does not automatically retry. Reconcile uncertain charges with the provider by run ID; an unconfirmed guard also blocks new opens until cleanup succeeds.
- The private sibling `.<store-name>.magazine/` holds the ledger, temporary drafts and immutable issues. Keep it out of Git. Only the atomically switched head index makes a bundle readable. Standalones have their own edition IDs and never replace the full issue. Reads require current exact membership and identity. Retention is seven days plus eligible heads, with a 64-bundle/128 MiB archive ceiling. The ledger retains ordinary outcomes for seven days and unresolved outcomes for operator review. Capacity exhaustion holds publication rather than discarding a readable issue.

Roll out the service reader, adapter, Creations sidebar, and Magazine mod before any writer. Verify empty and saved reads with generation off. For rollback, stop commissions and retain compatible readers and bundles.

### Shared Wick model

One model applies to periodic **What's next?** recommendations for all projects
on the Waystation service. A Magazine commission uses the model in its own
provider approval. To view or change the shared setting from the desktop, see
[Change the shared Wick model](herdr/README.md#change-the-shared-wick-model).
Use a model configured on the shared OpenCode host, in
`provider/model[#variant]` form, up to 256 characters
(for example, `openai/gpt-6.2-sol#medium`). Saving validates the format, not
provider availability; the existing OpenCode checks still apply at run time.

The service saves the model in a private sibling of its store, for example
`/srv/waystation/.data.wick/.settings.json` for a store at `/srv/waystation/data`.
The saved value survives service restarts and takes precedence over
`WAYSTATION_WICK_MODEL`. If no value is saved, the service uses that environment
value or, if unset, `openai/gpt-6.2-sol#medium`. The normal Git backup of `data/`
does not include this setting.

**Model writes use the service-wide application gate.** Anyone who can
reach the service can read the effective model. With
`WAYSTATION_APPLICATION_WRITE=1`, every reachable client can change it.
There is no separate admin role, credential, or project restriction for this
setting. Leave application writes off unless all clients admitted by the
[ingress policy](docs/waystation-service-pilot.md#safety-boundary) are trusted
with them. Observation writes use their own gate.

A save takes effect for subsequent recommendation runs without a restart. It
does not enable generation, start a run, change a run in progress, or rewrite
saved recommendations or editions.

Clients can read settings with `POST /v1/settings/get` and an empty JSON
object. The reply contains `wickModel` and `canWrite`, which reports the
application-write gate. To save, send `{"wickModel":"provider/model#variant"}`
to `POST /v1/settings/update` on the same trusted HTTPS origin. If a save is
unconfirmed, read the current value before retrying.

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

Backups are ordinary Git commits of `data/`, excluding the retired
`data/dashboard/` archive, on the store checkout's branch. For a manual
snapshot, coordinate with writers so they do not change the store while you
stage and commit. Configure the commit identity locally in that checkout,
not globally:

```sh
cd "$WAYSTATION_CHECKOUT"
git config user.name "Waystation Fixture"
git config user.email "fixture@example.invalid"
git add --all -- data ':(top,exclude)data/dashboard'
git commit --only -m "Save Waystation data" -- data ':(top,exclude)data/dashboard'
```

Publish explicitly with `git push origin HEAD:refs/heads/master` if that is the intended destination. Recovery uses ordinary Git (`git checkout`, `git revert`, `git log`). Git history also records issue ID reservations. Creation and project rename refuse to proceed if a historical reservation is missing from the live ledger. Reconcile a rolled-back ledger with Git history, not by deleting IDs.

The [nightly runbook](docs/waystation-nightly.md) replaces the retired `waystation-backup` job. The job requires a local store and passing integrity checks before staging. It uses the same archive exclusion, preserves unrelated staged files, and pushes to `origin/master` even on an unchanged run so failed pushes can be retried. Installing Waystation does not activate the timer.

### Historical Wick Dashboard data

Wick Dashboard is retired. The service ignores old Dashboard configuration,
exposes no Dashboard routes, and does not read, write, migrate, or prune its
archives. Preserve any historical `data/dashboard/` archive, sibling
`.<store-name>.dashboard/` archive, and recovery backups in place. Previously
committed archive history remains in Git. The backup job leaves local and
staged archive files untouched and does not recover or delete them. Do not
publish orphaned archive evidence. Keep the archives and any Git history
or remotes containing their evidence private. Do not move local archives
into Git or convert them to Magazine issues as part of an upgrade.
Magazine still uses the private
`.<store-name>.dashboard.lock` to avoid overlapping with a legacy producer.

### Observation reader rollout

No live deployment or installed-version inventory has been verified. Older local plugins or services that scan canonical issue files may reject an `observation` status, even though the work query and remote work payload intentionally filter observations out. Roll out readers before writers: first ship compatible canonical-store scanners without enabling human capture or exposing observation creation through agent tools. If the packaged artifact bundles readers and writers together, stage a reader-only artifact/entrypoint before making the writer reachable. Then verify the prior Windows remote-work client against a persisted fixture and the new readers; this is fixture evidence only, not a Windows or native-UI support claim. Activate human writers only after those checks. Do not roll back to an old store scanner after observations have been persisted; retain compatible readers or perform an explicitly validated reverse migration. No restore compatibility or restore procedure is claimed here.

## Beads migration rehearsal

[docs/beads-rehearsal.md](docs/beads-rehearsal.md) documents the disposable Beads v1.2.2 export-to-stage rehearsal. It exports a fresh fixture, previews, then stages into a disposable store with the actual command:

```sh
node bin/waystation-migrate.mjs --project alpha --stage "$REHEARSAL/stage" \
  --repository "$REHEARSAL/repository" "$REHEARSAL/source/export.jsonl"
```

The recorded fixture stage, normal issue-interface read-back, loss reports, and candidate discard passed. This rehearses an isolated import only; it does not change a live Beads database or authorize cutover. Beads remains authoritative.
