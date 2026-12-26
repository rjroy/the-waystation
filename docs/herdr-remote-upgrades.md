# Upgrade a remote Waystation Herdr client

Use this runbook for an explicitly authorized upgrade of an existing Herdr
desktop over its `hc` connection. It does not install Herdr or change the
Waystation daemon, store, HTTPS ingress, CLI, or OpenCode. Do not switch
layouts, restart the desktop, or close terminals to make an upgrade pass.
For a new install of both the Herdr and OpenCode clients on Linux, use the
[standalone installer in client-only mode](waystation-installer.md#install-clients-on-another-linux-desktop).

## Confirm the target and stage the release

- Run the updater from a trusted Waystation checkout on Linux with the
  [release tooling's Node.js version](waystation-release.md#run-the-ci-gates-locally)
  and `hc` on `PATH`. Run `hc --skill`, then `hc machine ls`. Match the
  authorized machine by exact name or ID. The updater requires one
  unambiguous, connected match and uses that connection, not a separate SSH
  login. `hc` may show a target such as `user@192.0.2.44`; use the name or
  ID for `--machine`. The remote Node process identifies its own platform.
- The target must be native Linux or native Windows, with native `node`,
  `herdr-app`, and `hc` on the remote execution account's `PATH`, not shell
  aliases or Windows `.cmd` wrappers. Confirm that account is the
  interactive desktop user and can see the running desktop. Read the
  profile's `AGENTS.md` and local notes. Check `herdr-app status` for the
  intended profile: layout `waystation` and no load errors. Both
  `herdr-app ls` and `hc ls --json` must return valid desktop inventories
  from that account. If the desktop is not visible, stop; do not launch
  another instance.
- Use the actual target profile path. If `--profile` is omitted, the updater
  uses the target's `HERDR_APP_HOME`, then `.config/herdr-app` under the
  target user's home. Prefer an explicit absolute path for all four
  commands. On Windows use a local drive path such as
  `C:\Users\operator\.config\herdr-app`, not a UNC share or a WSL path.
  Profile and managed directories must be real directories, not links or
  junctions; managed files must be regular files without hard links. On
  Linux the desktop account must own the managed directories and files, and
  they must not be group- or world-writable. On Windows restrict access
  through filesystem permissions; the updater does not check Windows access
  rules. The profile must not overlap `~/.waystation-herdr-remote` on the
  target, where the updater keeps private releases, receipts, and backups.
- The installed `layouts/waystation.json` must already have a Waystation
  service configured in the Spaces block: a default HTTPS origin (no
  credentials, path other than `/`, query, or fragment), an absolute native Node
  executable named `node`, `nodejs`, or `node.exe`, and one absolute adapter
  script argument. Confirm the effective URL under
  [Waystation settings](../herdr/README.md#change-the-service-url-for-this-profile).
  An existing `<profile>/waystation-local-service.json` overrides the layout
  URL, not the project pin. If absent, the layout URL applies. An invalid,
  unsafe, or unreadable file stops the plan rather than falling back. The
  target must reach and trust the effective origin.
- Keep the existing adapter and its dependencies at their original paths.
  Before any managed write, a changing apply requires that adapter to return
  a project list from the effective origin via read-only `projects.list`,
  nonempty if a project is configured.
  The old adapter does not need to support `magazine.manifest`. If it
  cannot pass `projects.list`, stop; rollback would not be verifiable.

The automated tests use Linux fixtures with stand-ins for Herdr and `hc`;
native Windows operation has not been verified. Do not test the updater
or simulate failures on a live profile.

Pin one release and verify its archive against the release checksum. Use
the [standalone installer's payload procedure](waystation-installer.md#prepare-the-payload)
on the Linux controller, not its host install. The updater needs the
verified, expanded `app/` and `herdr/` trees from that release. Expand the
archive privately and point `artifact` at it:

```sh
artifact='/absolute/path/to/verified-expanded-release'
```

Keep that directory unchanged. `--artifact` is its absolute Linux
path, not a tarball, a symlink, or a path on the desktop. The updater reads
only the packaged layout, listed mod files and assets, the package version,
and the adapter and its approved local imports. It does not copy
`node_modules`. Limits are 99 managed files, 8 MiB per file, and 24 MiB for
the changed-file transfer before compression, including encoding overhead.

## Plan, approve, and apply

Set the machine and native profile below, and set `artifact` to your staged
release path. Run only one upgrade or recovery at a time. Pause other
writers to the managed files, including dotfiles deployment and manual edits.
Do not save a service URL change while an approved upgrade or recovery is
in progress.

```sh
machine='REPLACE_WITH_CONNECTED_MACHINE_NAME_OR_ID'
profile='/absolute/target/path/to/herdr-app'
# Windows example: profile='C:\Users\operator\.config\herdr-app'
node scripts/waystation-herdr-remote.mjs plan \
  --machine "$machine" --profile "$profile" --artifact "$artifact"
```

`plan` is read-only. Its JSON lists `changes` (native paths and SHA-256
hashes before and after; `null` means absent), `digest`, and `receipt`. It
does not show a text diff or check desktop health. Review the paths and
hashes against the intended release and profile. **Save the receipt ID
before apply.** It is the same string as the approval digest. Planning does
not create the receipt file. If `changes` is empty, there is no update to apply.
Stop on unexpected paths, layout structure, or file conflicts.

The digest also binds whether the local URL file exists and its saved URL and
revision. The file is not listed under `changes` because the updater never
writes it. Saving even the current layout URL as an override can change the
digest without changing the list of files. If the preference changes before
apply, make a new plan and get approval for the new digest.

After explicit approval of that exact plan, copy the two values:

```sh
digest='REPLACE_WITH_PLAN_DIGEST'
receipt='REPLACE_WITH_PLAN_RECEIPT'
node scripts/waystation-herdr-remote.mjs apply \
  --machine "$machine" --profile "$profile" --artifact "$artifact" \
  --approve "$digest"
```

Apply recalculates the plan and rejects the approval if the target,
client payload, managed hashes, approved Linux file permissions, or local URL
preference changed. It records the desktop baseline and checks the previous
adapter, then runs `herdr-app check` on changed mods and a read-only
`magazine.manifest` through the candidate adapter in private scratch
outside the watched profile. Both probes use the approved effective URL and
the layout pin. The worker checks the preference around probes and before
managed writes.

After backing up changed files, apply replaces them one at a time.
Adapter imports precede its entry point, assets precede code, and the
open-book icon and complete Magazine mod (including its manifest) precede the
Creations sidebar that uses them. The layout is replaced once, last, and
only if changed. Apply merges the installed layout rather than copying
the stock one. It preserves the layout's default HTTPS origin, optional
project, and unrelated local blocks and sizes. The profile override remains
separate and does not affect any other profile or client.

**Herdr owns** `layouts/.state/`, window and session state, and generated
editor files such as `gpui-kit.d.ts` and `jsconfig.json`. The updater never
publishes or restores them. A rewrite of Herdr's layout state is not a
failure. The updater checks `settings.json` without changing it.

## Verify and recover

```sh
node scripts/waystation-herdr-remote.mjs verify \
  --machine "$machine" --profile "$profile" --receipt "$receipt"
```

Commands print JSON on success and exit nonzero on rejection. Successful
apply and verify report `phase: "verified"`; verify after rollback
reports `phase: "rolled-back"`. Verify does not write or advance the
receipt. It checks managed hashes and, on Linux, file permissions. After
publication, apply allows a short reload interval. The updater samples
`herdr-app status` up to five times, waiting 400 ms after a sample with
errors before trying again. Each sample must report layout `waystation`;
only errors on all five count as repeated load errors. A status command
failure is not a load error.

Apply and verify also check unchanged `settings.json` and the continued
presence of each original space, tab, and terminal listed by `herdr-app ls`
and each original live terminal address still marked `live` in `hc ls --json`.
A replacement terminal does not count. Unrecognized inventories fail
the check. A read-only `magazine.manifest` at the approved effective URL
confirms the installed adapter responds; an empty feed is valid.
Verify rejects preference drift even if the managed files are unchanged.
These checks do not prove rendered UI behavior or uninterrupted terminal
processes. Native commands have a
10-second timeout and each `hc` worker request has a 120-second timeout.

**If an apply or rollback reply is lost, run `verify` with the saved
receipt. Do not reapply or roll back to find out what happened.** A
successful verification is enough; a receipt still marked `publishing`
does not by itself mean the write was incomplete. If verify cannot
establish the result, inspect the desktop, managed files, and any reported
transfer directory. A missing receipt or held lock does not prove nothing
was written. Look for
`~/.waystation-herdr-remote/<profile-hash>/receipts/<receipt>/receipt.json`
on the target, with backups in the same directory. Keep them private and
do not edit them. The updater checks that the receipt matches this
connection and the approved plan, including write order, original
hashes, permissions, and the recorded progress. If preference drift blocks
verification after apply may have started, stop and inspect the profile and
receipt. Do not reapply, reset the preference, or edit the receipt to bypass
the check.

### Roll back after a confirmed failure

Rollback requires separate authorization. It can recover either:

- **A confirmed partial publication.** A `publishing` receipt records
  completed writes and the next write in progress. Rollback checks the
  files and can include that last rename even if the worker stopped before
  recording its completion. It restores only the files proven to have
  been written at the start of the approved write order. All remaining
  managed files must still match their original state.
- **A complete publication with repeated native load errors.** If all
  changes landed, even if the receipt still says `publishing`, rollback
  requires errors on all five status samples. A lost reply alone, failed
  adapter read, or changed selected layout does not qualify.

In both cases rollback refuses changed settings, including the recorded URL
preference, missing session identities, managed-file drift, or invalid backups.
It never restores or removes the URL preference file. It undoes completed
writes in reverse order, restoring the layout and sidebar, if changed,
before reverting their dependencies. The candidate adapter's imports go
last. It removes a file only if this publication created it and the file
still matches the plan.

If `verify` reports an interrupted rollback (receipt phase `rolling-back`
or `rollback-interrupted`), inspect the receipt. To resume the authorized
rollback, rerun `rollback` with the same receipt. The updater checks
every managed file against the recorded progress, including whether the
last pending restore already happened. It continues from there without
requiring new load errors. If the files or backups do not match, stop for
manual review.

```sh
node scripts/waystation-herdr-remote.mjs rollback \
  --machine "$machine" --profile "$profile" --receipt "$receipt"
```

After rollback, run `verify` again with the same receipt. Recovery checks
the restored files and desktop, then uses `projects.list` through the
restored adapter at the same approved effective URL, not `magazine.manifest`.

### Handle abandoned locks and new attempts

A later authorized apply or rollback can reclaim a lock only after its
recorded worker has exited. For a receipt marked `publishing`, `published`,
or `verified`, the updater must confirm that every planned write landed
and the publication passes the normal health checks. This includes a
final rename that landed before its completion was recorded. For a
`rolled-back` receipt, it must verify the restored files, desktop, and
previous adapter. Rollback can also reclaim the lock for its own
incomplete receipt, then check that recovery is safe.

`verify` is read-only: it does not reclaim the lock or advance the receipt,
even when it reports a healthy publication. Do not replay apply just to
clear a lock. If the updater refuses a lock, stop. Do not remove it manually
or clean up scratch while a worker may still be running.

After a verified rollback, run `plan` again before another attempt, even
for the same staged release. Get explicit approval for the new digest and
save the new receipt ID before `apply`. The file changes may be identical,
but the old approval cannot be reused. Keep the old receipt, backups, and
referenced releases intact.
