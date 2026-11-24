# Projman for OpenCode (pilot)

Projman is a personal project-management plugin for OpenCode 2.4+, intended for one local, private Markdown checkout. This repository continues to use Beads as its authoritative issue tracker. This pilot is not a production cutover.

## Disposable pilot setup

Use two disposable Git checkouts: a plugin checkout and project A. The canonical store is `<plugin-checkout>/data`, ignored on the plugin source branch. Run the operator commands from the plugin checkout; do not put the store in project A. Linux, Git, `flock` (util-linux), Node.js, and OpenCode are required. The minimum supported Node.js version has not yet been established.

For example, make a disposable plugin checkout from this source tree and a separate disposable project checkout, then from the plugin checkout:

```sh
npm ci --ignore-scripts
node /absolute/path/to/disposable-plugin-checkout/bin/projman.mjs init
node /absolute/path/to/disposable-plugin-checkout/bin/projman.mjs register alpha /absolute/path/to/disposable-project-A
```

`PROJMAN_STORE` is required by the CLI and must be the absolute path to the plugin checkout's `data` directory:

```sh
export PROJMAN_STORE=/absolute/path/to/disposable-plugin-checkout/data
```

Set the same variable in the OpenCode process environment. Registration requires project A to be a Git repository and uses a lowercase alphanumeric project slug. Keep the plugin checkout private: `data/` is local project data, not source to commit or publish.

In project A, create a project-local `opencode.json` that loads the absolute plugin checkout path as one plugin entry:

```json
{
  "plugins": ["/absolute/path/to/disposable-plugin-checkout"]
}
```

The package loader and host fixture use this single entry for the server and TUI integrations; do not add `/tui` as a second plugin. Keep private data and credentials out of configuration.

## Using Projman

The server contributes a short primer to the session with the active project and pointers to `projman_help()` and `projman_work()`. Help describes the available tools; work lists in-progress and ready issues. `projman_refresh(...)` reads current work and selected issues/knowledge in the same chat without rewriting its transcript.

When another session changes an issue, refresh before editing. `projman_issue_patch` checks the revision supplied by a fresh read and rejects stale revisions. Re-read the issue, review the newer content, and intentionally retry with its current revision.

### Human edits to issue files

An issue is one Markdown file. If making a user-approved manual edit, preserve its frontmatter and exactly the per-issue comment already in that file; edit the description, notes, or both. If the comment is missing or duplicated, the system refuses to read or write rather than guess. Restore it deliberately from a known prior copy when safe; do not substitute an arbitrary replacement. Unambiguous legacy issue files are upgraded to the current format on their next system write.

With the TUI integration loaded, run `/projman-work`. The read-only panel shows project in-progress and ready issues, priority/block status, and selected issue description and notes. It refreshes periodically; Up/Down selects or scrolls, Enter opens details, `r` refreshes, and Esc backs out or closes.

Operator commands are separate from model-facing host tools. Operator CLIs: `projman` (`init`, `register`), `projman-backup`, and `projman-migrate` (preview). Host tools include `projman_help`, `projman_work`, `projman_issue_get`, `projman_issue_patch`, `projman_refresh`, and scoped knowledge tools.

## Version checks and evidence

Check the actual host binary and runtime with:

```sh
OPENCODE_HOST_BIN=/absolute/path/to/opencode node --test tests/host-readiness.test.mjs
OPENCODE_HOST_BIN=/absolute/path/to/opencode node --test tests/host-refresh.test.mjs
OPENCODE_HOST_BIN=/absolute/path/to/opencode node --test tests/host-knowledge.test.mjs
OPENCODE_HOST_BIN=/absolute/path/to/opencode node --test --test-name-pattern='Projman shows' tests/tui-work.test.mjs
OPENCODE_HOST_BIN --version
node --version
```

The installed-host checks and TUI fixture have passed on native OpenCode 2.4.0 and 2.4.1. Host refresh and native knowledge workflows have also passed on both versions. These are automated disposable-fixture results, not a production deployment or cutover decision.

## Backup and remaining limits

Run backup commands from the plugin checkout, where `PROJMAN_STORE` points to its `data/`:

```sh
node bin/projman-backup.mjs checkpoint
```

This creates a local checkpoint under `refs/projman/backup` in the plugin checkout. It does not automatically push. Publishing requires an explicit destination: `node bin/projman-backup.mjs push --remote <remote> --branch <branch>`. Do not push private data without approval.

The native host knowledge pipeline and both tested OpenCode versions (2.4.0 and 2.4.1) have been verified in disposable integration tests. The offline restore CLI's preview, activate, resume, and abort paths have also been tested in disposable stores (11/11). For example, run from the plugin checkout with no plugin/host writers running and a disposable store:

```sh
node bin/projman-restore.mjs preview --ref refs/projman/backup --stage /absolute/path/outside-plugin-checkout/restore-stage
node bin/projman-restore.mjs activate --stage /absolute/path/outside-plugin-checkout/restore-stage
```

Restore is an offline operator operation, not automatic cutover. Existing sessions have no write grant after restore; a trusted post-restore write-admission UX is not implemented. If multiple checkpoints have ambiguous divergent paths, restore stops rather than auto-merging. This is distinct from normal same-chat refresh, which reads current data and does not perform recovery. Restore testing does not make the overall readiness gate GO; keep evaluation disposable and do not replace Beads or cut over production data.
