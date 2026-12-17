# Standalone Waystation installer

Use `scripts/waystation-install.mjs` from a trusted Waystation checkout to stage and activate a versioned deployment. This is separate from the [OpenCode package installer](ai-install.md). The script does not require Ansible or CI and does not download packages, initialize a store, install credentials, or provision or change HTTPS ingress.

## Prepare the payload

Use Linux with a systemd user manager, Node.js, util-linux `flock`, and `/usr/bin/python3`. Python is used to verify Linux Unix-socket peer credentials. Run as the account that owns the Waystation deployment, not as root. Install the checkout's locked dependencies before running the installer.

The release directory has exactly two entries:

```text
<artifact>/
  app/       Expanded npm package, with its production node_modules
  herdr/     layouts/waystation.json and the version's three Waystation mods
```

Take both trees from the same release. Include the packaged CLI executables, including `app/bin/waystation-herdr.mjs`, and preserve their executable bits. Dependency symlinks must be relative and resolve inside `app/`; the installer rejects symlinks in the Herdr payload. Do not include environment files, credentials, stores, or host configuration.

```sh
node scripts/waystation-install.mjs stage \
  --artifact /absolute/release-input \
  --destination /absolute/releases/waystation-1.2.0-example
```

The destination's parent must already exist and be owned by the deployment user, with no group or world write access. Stage publishes to a new destination; it leaves an identical existing payload unchanged and refuses to overwrite different contents. Keep staged releases at their published paths. The service, CLI, and OpenCode configuration point directly into them.

An interrupted publisher can leave a `.<destination-name>.stage-lock` directory next to the destination. If `stage` reports `stage_busy`, first confirm no publisher is running. Only then remove that empty lock with `rmdir` and retry. Do not remove an already published release.

## Describe the host

For an upgrade, `appDir` is the **currently installed** application, not the candidate and not a `current` symlink. Start with the existing unit, CLI link, and OpenCode config. Do not replace them to make preflight pass.

```json
{
  "appDir": "/home/operator/releases/waystation-1.1.0/app",
  "openCodeConfig": "/home/operator/.config/opencode/opencode.json",
  "herdrHome": "/home/operator/.config/herdr",
  "service": {
    "unit": "/home/operator/.config/systemd/user/waystation-service.service",
    "unitSource": "/home/operator/dotfiles/units/waystation-service.service",
    "runtimeDir": "/run/user/1000",
    "store": "/home/operator/waystation-data/data",
    "socket": "/run/user/1000/waystation/service.sock",
    "ingress": "tailscale"
  },
  "waystationService": {
    "url": "https://waystation.example.ts.net",
    "project": "orchard"
  },
  "activation": {
    "cli": "/home/operator/.local/bin/waystation",
    "herdr": true
  }
}
```

The supported upgrade uses a user-owned unit registration symlink named `waystation-service.service`, pointing to `unitSource` outside the user unit search paths. The unit runs an absolute Node executable and the currently installed service entry point, using literal inline environment settings. Its store, private socket, and ingress must match the host file; choose `tailscale` only if it is already the unit's recorded ingress. The effective unit must be running without drop-ins before an upgrade. An existing direct unit using an environment file can be inspected, but the installer does not convert or activate it.

Top-level `waystationService` supplies the client HTTPS origin and, optionally, a registered `project`. It is required to upgrade a managed OpenCode entry or to activate Herdr. It is not the daemon's `service` block and does not create a Serve mapping, certificate, or access policy. Confirm the approved origin reaches the intended authority; do not point Serve at a daemon configured with `service.ingress: "local"`.

For a managed upgrade, OpenCode must already have one Waystation entry pointing to `appDir`. The installer advances its package path, removes the legacy `store` and `serviceSocket` options, and writes `serviceUrl` and the requested `project` (if supplied). Other plugin options and unrelated JSONC are preserved. Keep competing entries and project overlays out of the managed scope. Remove any legacy socket or local-mode setting from the OpenCode process environment separately. If protected knowledge is enabled, verify that its separately provisioned host credential is bound to the new HTTPS origin. The existing CLI link must resolve to `appDir/bin/waystation.mjs`.

If the host runs `waystation-backup.timer`, complete the [nightly cutover](waystation-nightly.md) before applying the upgrade or otherwise removing its launcher. The installer does not change the timer or its service. An existing `activation.backupCli` setting nominates a legacy launcher for removal during the approved upgrade; omit it to leave the launcher alone. An absent launcher needs no action. The installer removes only a verified symlink into a retained Waystation package, including npm-style relative links via `node_modules/the-waystation`. Approval binds the literal target, resolved executable, and retained package contents; rollback restores the original link. Existing wrappers, dangling links, and links into unrelated packages are refused. Use the prior release's installer and runbook if you still need to roll back a prior transaction that installed a backup launcher.

Set `activation.herdr` to `true` to update the managed Waystation Herdr files. The installer replaces legacy service props in the layout’s `spaces` block with `waystationService: { command, args, url, project? }`. It sets `command` to the absolute Node executable and `args` to a single absolute path to the new release’s `app/bin/waystation-herdr.mjs`. It leaves the selected layout, session state, unrelated mods, and unrelated user properties alone. It does not enable Wick in the daemon or grant direct store access. See the [Herdr documentation](../herdr/README.md#configure-the-waystation-service).

### Fresh install

Use the same host settings shape with `"appDir": null` and an absolute `"node"` path in `service`, for example `"/usr/bin/node"`. Set `"ingress": "local"` and use the user manager's runtime directory, normally `/run/user/<uid>`. Put the socket one directory below it, for example `/run/user/1000/waystation/service.sock`. Prepare the private authority store separately before applying. If it does not exist, follow the [store runbook](ai-install.md#3-initialize-once-and-register-projects) using `node "$release/app/bin/waystation.mjs"` as your CLI. The installer never replaces or initializes the store.

The CLI link, socket, unit registration and unit source must not exist. Omit `activation.backupCli` on fresh hosts. A legacy setting pointing to an absent path is accepted but no launcher is created. The registration, source, CLI and OpenCode config parents must already exist and be controlled by the deployment user. Provision `default.target.wants/` as a sibling of the unit in the user unit directory. The installer adds only the managed Waystation link there so the service starts with that user manager. It does not enable linger.

For a fresh daemon and CLI only, omit `waystationService` and leave Herdr activation off. To configure clients as well, start with no existing Waystation entry and supply `waystationService`. The installer adds an HTTPS OpenCode entry, creating the selected configuration file if absent, and configures Herdr if requested. A fresh install still starts a local-ingress daemon; the presence of client configuration does not make that daemon reachable over HTTPS. Ingress preparation is a separate operation, as described in the [service pilot](waystation-service-pilot.md).

Treat disagreement with this baseline as drift, not permission to overwrite an existing installation. For a later upgrade, use the staged release's `app/` as the current `appDir` and omit the fresh-only `service.node` field.

### Optional local Magazine publishing

On a linked service, set `service.magazineSocket` to an absolute path such as `/run/user/1000/waystation/magazine.sock`, beside but distinct from `service.socket`. The shared directory must be private and owned by the deployment user. Leave the Magazine socket path absent when first enabling it. Review the path in `plan` before approving. The installer adds `WAYSTATION_MAGAZINE_SOCKET` to the unit, preserves an existing matching assignment on later upgrades, and rejects a conflicting assignment. Apply and verify check that both private sockets belong to the running service. Rollback restores the prior unit, including whether it had a Magazine socket. Omit the option if the installer should not enable or manage that socket.

After verifying the deployment, run the packaged operator CLI as the deployment user on the service host. Set `magazine_socket` to the configured path and `release` to the active release:

```sh
WAYSTATION_MAGAZINE_SOCKET="$magazine_socket" \
  node "$release/app/bin/waystation-magazine.mjs" publish < approved-manuscript.json
WAYSTATION_MAGAZINE_SOCKET="$magazine_socket" \
  node "$release/app/bin/waystation-magazine.mjs" status < job-id.json
```

Pass the reviewed manuscript as JSON on stdin. For status, put `{"jobId":"…"}` in `job-id.json` using the `job.id` from the publish reply. Keep inputs and replies private. If the publish reply is lost, check service logs and the current issue before retrying. Never forward the operator socket through ingress or put it in client configuration. This option enables local publication of authored manuscripts, not model generation or a spending grant.

## Activate and verify

**For a local-only dashboard archive, upgrade the daemon before opting in to Git tracking.** Keep the old daemon active for the installer preflight, and leave the archive local-only through apply and verify. The installer may restart the previous daemon if activation fails. Once you have verified the compatible daemon, seek separate approval for the [dashboard migration](waystation-dashboard-migration.md). If the nightly job still uses the old launcher, complete its cutover before applying the upgrade.

**Before upgrading a store with migrated dashboard history, identify a compatible rollback release.** Do not plan to fall back to a legacy release that writes dashboard editions to the sibling local archive. See the [coordinated dashboard rollback procedure](waystation-dashboard-migration.md#coordinated-rollback).

Use absolute paths in `host.json`. Inspect the staged release and host settings before applying:

```sh
node scripts/waystation-install.mjs plan --artifact "$release" --config "$host"
```

Review the targets, current and next release, daemon ingress, and any HTTPS client configuration changes. `plan` does not write anything. It checks the supplied paths and unit files; apply also checks the effective user manager before publishing. Save the `activation.digest` separately from the transaction receipt. If an activation digest is missing, the reported plan is inspection-only.

Use a new receipt path in an existing private directory (mode `0700`), separate from the artifact and managed configuration:

```sh
node scripts/waystation-install.mjs apply \
  --artifact "$release" --config "$host" --receipt "$receipt" --approve "$digest"
node scripts/waystation-install.mjs verify \
  --config "$host" --receipt "$receipt" --approve "$digest"
```

Commands return JSON and exit nonzero on rejection. Keep the receipt private: it contains the before and after contents needed to restore managed files, which can include sensitive configuration. Keep the original host settings, receipt, digest, and release directories to verify, repeat, or roll back the same transaction.

Apply reloads unit definitions in the user manager and starts or restarts only the Waystation unit. It verifies the Waystation main process and checks Unix-socket peer credentials before publishing Herdr changes. This checks private daemon readiness, not HTTPS ingress or application connectivity. The installer does not restart Herdr or OpenCode. For client acceptance, verify trusted HTTPS access from the intended client and check plugin loading from a registered project using the [OpenCode verification steps](ai-install.md#5-verify-and-hand-off). Do not interrupt running sessions.

In a private OpenCode v2.5.1 rehearsal, replacing the watched config switched between two staged builds and back without changing the server PID or session ID. This verified plugin and tool registration, not continuity of an in-progress model response.

Repeating an approved, completed apply with the same receipt is a no-op if the release and installed files still match. To check whether the service is currently ready, run `verify`. For a later upgrade, make a new host settings file with the then-current `appDir` and use a new receipt. Keep the earlier host settings file unchanged for recovery.

### Previous rollback retention

For recognized private deployment pairs in `~/.local/lib/waystation-service`, a new checked upgrade keeps one rollback. If C replaces B and the applied receipts uniquely show that B replaced A, apply can retire just A and its dedicated transaction directory. This happens under the upgrade lock after C's applied receipt is durable. C can still roll back to B; the older B-to-A rollback is no longer available. Keep anything needed for longer-term recovery separately, outside the dedicated transaction directory.

Changing the recorded OpenCode profile or managed CLI path also keeps the older pair, because the previous path may still point to it.

The installer leaves the pair in place when it cannot validate the chain, finds an extra backup in the transaction, or finds a reference from the nightly job, the Wick daily app link, a sibling launcher in the configured CLI directory, installed client settings, a running process, or C's rollback. A retained release archive is eligible only if its bytes match the checksum and its build and smoke records tie that checksum to the applied payload digest. Rotation reports its result on stderr without changing the successful apply result. If it reports incomplete removal, inspect the named pair before upgrading again. There is no scheduled cleanup or general sweep, and `verify`, repeated `apply`, and `rollback` do not retire older pairs.

## Roll back

**After dashboard migration, run installer rollback only if the target release supports the migrated `data/dashboard/` archive.** Installer rollback changes application files and the running service, not the store or its tracking policy. Do not allow a legacy service to write to the local archive. If the previous release is incompatible, stop and follow the [coordinated dashboard rollback procedure](waystation-dashboard-migration.md#coordinated-rollback) instead.

```sh
node scripts/waystation-install.mjs rollback \
  --config "$host" --receipt "$receipt" --approve "$digest"
```

Use the original approval digest. For upgrades, retain the previous app at its original path. Rollback restores the approved previous files and service. For a fresh install, rollback stops the installed unit and removes its managed files and links, restoring any pre-existing managed file contents. It leaves stores, credentials, staged releases, and directories intact. It refuses conflicting edits. On a recovery-required error, keep the receipt and releases, stop other configuration writers, and inspect the error before retrying rollback.

If the upgrade retired a configured backup launcher, retain its previous package and any package directory alias unchanged. Rollback restores the exact old link text, including a relative target. It does not restore or reactivate the old timer command. Verification and rollback refuse drift at the launcher path or in its retained target.

Creations history needs no manual migration. The first remember operation that changes history atomically seeds `$WAYSTATION_STORE/creation-checkouts-v2.json` from the existing entries, if any, and applies the change. Once that file is present, the new daemon uses it rather than falling back to `creation-checkouts.json`. The legacy file is left unchanged for older binaries. Rolling back to an older binary leaves both files in place, but entries saved only in v2 are not visible until a v2-aware daemon is restored.

Only run one deployment or recovery at a time. The installer serializes cooperating invocations with a lock and checks for drift, but it cannot atomically compare and replace every file against unrelated writers. Do not edit the target files or run dotfiles deployment, package updates, or Herdr configuration changes during cutover.
