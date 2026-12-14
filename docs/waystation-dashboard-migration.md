# Dashboard history in a private Git store

This procedure changes the **store checkout**, not the Waystation application repository. Apply it in a disposable private checkout first. A live store migration, remote push, or change to a remote's access needs separate authorization.

## Decide what can enter Git

Approval opts this store epoch into tracking **future captures**, not only the editions on the migration plan. A bundle includes the rendered document and captured evidence together. Evidence may contain excerpts from checkout files, Git output, issues, knowledge, and earlier editions. Review all evidence in the listed source bundles, including sources the document does not cite. If that content or future captures are not suitable for everyone who can read the Git history, keep dashboards local.

Prefer a private checkout with no remote. Check every effective fetch and push destination, including URL rewrites, and verify who can read the remote repository and backups. Inspect this privately: Git can print credentials embedded in a URL. The migration plan gives destination fingerprints rather than raw URLs, and never contacts a remote. A private working directory does not make a remote private, and removing a remote or deleting an edition cannot erase existing Git objects, clones, or backups.

## Prepare and apply

On an existing authority, [cut over the nightly job](waystation-nightly.md) before retiring its launcher. Then upgrade and verify a dashboard-compatible daemon **while the archive is still local-only**. Leave the old daemon running until the installer takes over: the installer checks the running daemon and may restart it if the upgrade fails. If the upgrade or verification fails, do not adopt the tracked archive.

Set `CHECKOUT` to the absolute root of a dedicated Git checkout whose store is `$CHECKOUT/data`. Use `umask 077`. To create a store, initialize Git without a remote and use `waystation init` with `WAYSTATION_STORE="$CHECKOUT/data"`. For an existing store, do not reinitialize it or change its epoch. Save a private recovery copy of the checkout, including `data/`, `.data.dashboard/`, `.data.wick/`, and Git configuration.

After verifying the upgrade and before reviewing or applying migration, stop the daemon and pause all dashboard producers, store writers, and Git backup automation. The daemon must be stopped because it can prune dashboard history even when production is disabled. Keep the checkout and Git configuration unchanged during review and apply. From the compatible Waystation application checkout or release directory, run:

```bash
node scripts/waystation-dashboard-migrate.mjs --checkout "$CHECKOUT"
```

This does not write to the store. Privately inspect the files identified by `reviewSource` and the configured remotes. If you approve the reviewed history, remote access, and future captured evidence, copy the displayed token and apply it:

```bash
node scripts/waystation-dashboard-migrate.mjs --checkout "$CHECKOUT" \
  --apply --approve "$APPROVAL_TOKEN"
```

A changed archive, Git index, ignore configuration, or effective remote destination requires a fresh plan. Apply puts the linked heads and editions under `data/dashboard/` and writes an epoch-bound `tracking.json`. It does not stage, commit, or push anything. It preserves the old local archive as a recovery copy; the dashboard no longer reads it for that epoch. Run state, retention work, and Wick recommendations stay outside `data/`. The root `.gitignore` covers these local paths. Only the old `/.data.*` entry is removed from `.git/info/exclude`; any unrelated exclusions remain.

Review `git -C "$CHECKOUT" status --short` and verify that `data/epoch`, the policy, and the approved history are eligible for a normal Git commit. Verify that `git -C "$CHECKOUT" check-ignore -v --no-index .data.dashboard/runs.json .data.wick/example.json .data.waystation.lock` reports the root `.gitignore`. Stage only the reviewed store paths and inspect the staged paths and changes in a private terminal before committing. If an existing local path depends solely on the legacy wildcard, add an explicit ignore for that path and get a fresh plan. Do not force-add ignored paths.

After migration, resume only the daemon and nightly job versions verified to support the tracked dashboard archive. Do not restart an incompatible daemon or re-enable a legacy nightly launcher.

## Local-only setup

If you do not approve tracking, do not apply the migration or create `data/dashboard/tracking.json`. Add or merge these explicit rules into the store checkout's root `.gitignore` and commit that ignore file as part of setup:

```gitignore
/.data.dashboard/
/.data.dashboard.lock
/.data.dashboard-migrate-*
/.data.wick/
/.data.wick.lock
/.data.waystation.lock
/.data.waystation-journal
/.data.waystation-journal.*.tmp
/.data.waystation-knowledge-journal
/.data.waystation-knowledge-journal.*.tmp
/.data.issue-*.tmp
/.data.creation-checkouts-*.tmp
/data/**/.waystation-*.tmp
/data/dashboard/.*.tmp
```

Verify that the committed rules cover existing ignored files before removing only the legacy wildcard from `.git/info/exclude`. Do not remove `.data.wick/` or existing dashboard or recovery data.

## Recovery and restore

- If apply fails before `data/dashboard/` appears, the local archive is still authoritative. The root ignore file may already have changed. Keep the local archive, inspect the failure, and regenerate the plan. A killed process may leave a private, ignored `.data.dashboard-migrate-*` staging directory. Do not use it as a recovery archive; remove only a confirmed abandoned staging directory after verification.
- If `data/dashboard/` exists with a valid policy but local exclude cleanup did not finish, review a fresh plan and reapply it. Do not copy the stale legacy archive over the tracked archive.
- For a restore, clone into a private directory with `umask 077`. Keep `data/epoch` unchanged. Verify that history and individual editions replay in the right scope, and that no source `runs.json`, Wick state, or locks came from Git. A fresh clone does not need the legacy exclusion. Do not copy another host's run or cleanup state into it.
- Keep backups serialized with dashboard publication and the canonical store lock. If a dashboard publication was interrupted, let the store recover its publication intent before staging. Do not manually stage a bundle whose head did not commit. Replay retention still applies after restore. Expired evidence can remain in old Git commits.

## Coordinated rollback

Before rollback, stop the daemon, disable dashboard producers and scheduled backups, and take a private recovery copy of both `data/dashboard/` and `.data.dashboard/`. Record the head IDs and file checksums in each archive separately. The retained legacy archive is a recovery copy, not a second writable archive.

Do not start a daemon from a release that cannot honor the tracked policy, even with producers disabled. Older releases can write or prune the legacy archive. For an adopted store, use only a release verified to read the policy and publish to `data/dashboard/`, or restore a verified store snapshot and use a release compatible with that snapshot. Keep the migrated checkout intact if restoring an older snapshot into a separate recovery checkout. Do not remove `tracking.json` to make a rollback start.

Before re-upgrading or re-enabling producers and backups, compare each archive with its own pre-rollback snapshot or checksum record. The two archives are expected to differ from each other after tracked publication. A new or altered legacy head or bundle, or a missing legacy file, indicates activity that must be accounted for. If either archive changed unexpectedly or no reliable baseline exists, keep writers stopped and preserve both copies. Identify the affected store epoch, scopes, heads, and linked editions, then restore the last verified compatible snapshot or have the store owner approve a reconciliation. Do not overwrite the tracked archive with legacy files or rerun migration to merge divergent histories. Verify replay and that a disposable publication reaches the intended archive before restarting live writers.
