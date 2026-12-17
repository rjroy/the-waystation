# Cut over the nightly Waystation Git job

The existing user `waystation-backup.timer` runs at 03:00 and uses
`Persistent=true`. Keep that timer and its service name. Replace the service's
two obsolete launcher commands with the [plain Git drop-in](units/waystation-backup.service.d/10-plain-git.conf).
The Waystation installer does not do this. Live changes and a manual job run
require separate approval.

The job uses an explicit `WAYSTATION_STORE`, the top-level `data/` directory
of the authority checkout. Leave `WAYSTATION_MODE` and `WAYSTATION_SOCKET`
unset. The job refuses service mode before taking a lock. It commits changes
to `data/` on the current branch, excluding the retired `data/dashboard/`
archive. It preserves unrelated staged files and pushes the resulting
commit to `origin/master`. With no changes it skips the commit, but still pushes.
If a push fails, the local commit remains for the next run. It does not
force-push. The local snapshot uses the canonical store lock to coordinate
with Waystation writers. The push happens after the lock is released.

Previously committed archive history remains in Git. Local and staged legacy
files stay untouched and are not included in new backup commits, so orphaned
evidence is not picked up by the job. The job does not automatically recover
or delete archive data.

The job requires every store integrity check to pass before staging. Use a
full checkout with a committed, trackable `data/issued-ids.md` and intact
store metadata. Git must also accept the issue, project, knowledge, and
other durable records. Keep the normal ignore rules for local runtime files. A failed or
incomplete check stops the job before any staging or push. Logs name the
failed operation without printing private Git or recovery details. Run
`waystation doctor` privately for store diagnostics, and keep any recovery
journal until the failure is understood.

For an ignore failure, inspect `git ls-files --others --ignored
--exclude-standard -- data ':(top,exclude)data/dashboard'` privately in the
store checkout. Correct rules that hide durable records; do not force-add
ignored files.

## Before applying the upgrade

1. Verify and stage the release with the [installer](waystation-installer.md).
   Keep the staged `app/` at its versioned path so the scheduled script and its
   dependencies remain available, including across daemon rollback. Verify the
   checkout, current branch, local commit identity, and the configured `origin`
   and its push access. Run `node "$release/app/bin/waystation.mjs" doctor` privately with
   `WAYSTATION_STORE` set to the absolute store path. Confirm the remote is
   approved for the data and history it will receive.
2. On the authority as the service user, inspect `systemctl --user cat
   waystation-backup.timer waystation-backup.service`. Preserve the original
   service and any drop-ins for recovery. Stop the timer with
   `systemctl --user stop waystation-backup.timer` and let any running
   `waystation-backup.service` finish; do not terminate it mid-commit.
3. Install the drop-in as
   `~/.config/systemd/user/waystation-backup.service.d/10-plain-git.conf`
   (or in the host's managed user unit directory). Set the actual store
   path, absolute Node executable and absolute staged script path. Keep
   the original Git and SSH runtime settings. Run `systemctl --user
   daemon-reload` and inspect the effective `ExecStart` and `Environment`
   for `waystation-backup.service`. There must be one start command, and it
   must not depend on the retired launcher.
4. With commit and push approval, run `systemctl --user start
   waystation-backup.service`. Inspect `journalctl --user -u
   waystation-backup.service` and verify that `git ls-remote origin
   refs/heads/master`, run in the authority checkout, reports the commit
   logged by the job. Restart the timer with `systemctl --user start
   waystation-backup.timer` and confirm the next run in `systemctl --user
   list-timers waystation-backup.timer`. A persistent timer can start the
   job immediately if a run was missed.
5. Only after that verification, remove the old package dependency through
   the separately authorized upgrade. If the host has a legacy
   `activation.backupCli` setting, review the launcher's removal in the
   installer plan. Keep the old daemon active for installer preflight.
   Activation can restart the old daemon on failure.

If cutover fails **before** removing the old launcher, stop the timer,
restore the saved service settings, reload the user manager and verify
the old command still resolves before restarting the timer. After removing
the launcher, keep using a verified staged nightly script. Do not restore
the old service command without first verifying a compatible retained
launcher and store.
