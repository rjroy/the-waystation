# Updating a Waystation client over `hc`

Use this procedure for an installed Herdr profile on an explicitly authorized
remote machine. The goal is **one visible cutover, none on a no-op**. The
watched profile is not a staging area. Never switch layouts, restart the app,
or close terminals to make an upgrade pass.

## Discover and plan without touching the live profile

1. Run `hc --skill`, then `hc machine ls`. Match the requested machine to
   a connected target. Use that connection, not a guessed SSH user. For example:

   ```sh
   hc exec --on gsspace -- hostname
   hc exec --on gsspace -- whoami
   hc exec --on gsspace -- herdr-app status
   ```

   Verify the interactive user, actual profile, native Node and Herdr paths,
   versions, selected layout and existing errors. Read the profile's `AGENTS.md`
   and local notes. If the command cannot see the desktop instance, stop and
   resolve the context rather than launching a second instance.
2. Pin one verified release and checksum. Identify the installed release and
   rollback receipt. Reuse the maintained updater; do not run a hardcoded
   prior-release script or invent a replacement during cutover. On supported
   Linux hosts use the [standalone installer](waystation-installer.md).
   Windows is a **client**, not a target for the Linux service installer.
   Use its shared `planHerdr` logic on a private Linux snapshot of the managed
   profile, preserving the Windows executable and argument paths in the final
   client plan. A single reusable `hc` command is tracked in `ws-x3m`.
3. Record the exact managed file diff and preimage hashes, including absent
   files. Check individual managed paths, not whole directory hashes or
   directory absence. Herdr may create `gpui-kit.d.ts` and `jsconfig.json`
   inside a new mod directory. Leave app-generated files in place, including
   on rollback. Stop on unknown conflicts or unexpected links.
   Review the layout as JSON. Preserve the HTTPS origin, project pin,
   custom blocks and dimensions unless explicitly changing them. Never replace
   an installed layout with the stock one. Keep the daemon, ingress, CLI and
   OpenCode outside a client-only update.
4. Stage the adapter and its dependencies in a versioned directory. Rehearse
   the planned profile in isolation, run `herdr-app check` on changed mods,
   and exercise a read-only request such as `dashboard.latest` with the
   staged adapter on the target. Do not trigger generation. Re-plan against
   the result: expect zero changes. Stop before publication on failure.

## Publish once and verify

- Keep a private recovery receipt outside watched folders. Record release,
  machine, profile, managed before/after hashes, backups and verification
  results. Check for concurrent deployments and recheck preimages immediately
  before writing. Leave identical files alone.
- Install new dependencies, icons and complete mod folders before code that
  uses them. Atomically replace each changed file on its own filesystem.
  Publish the layout **last**, only when its planned content changes.
- **Herdr owns `layouts/.state/`, window state and sessions.** Never publish
  or restore these files. Herdr can rewrite them during hot reload. A changed
  hash is not an installation failure. Compare the selected layout, settings
  and existing terminal/session identities before and after instead.
- Allow a bounded reload interval. Verify managed hashes, native status,
  preserved user settings and sessions, and a read through the installed
  adapter. After a lost acknowledgment, inspect the receipt and target first.
  Do not replay an apply to find out whether it succeeded.
- Stop and report unexplained user-visible changes. For a confirmed deployment
  failure, roll back only files this transaction changed and that still match
  its published hashes. Refuse to overwrite intervening edits. Verify recovery;
  do not automatically apply again. Clean up private scratch, retaining the
  receipt, backups and referenced releases.

## Regression check for every updater

In a disposable profile, start with only Herdr-generated editor files in the
target mod directory. Simulate Herdr rewriting `layouts/.state/waystation.json`
between publication and verification. Assert preserved editor files, one layout publication, no
rollback, preserved terminals and settings, and zero writes on a second run.
Also test an interrupted acknowledgment, a concurrent managed edit and a
broken mod. Only the last case should require restoring an unchanged, known
bad publication.
