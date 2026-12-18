# Standalone Waystation installer

Use `scripts/waystation-install.mjs` from a trusted Waystation checkout to stage and activate a versioned deployment. The standalone release includes the daemon and CLI, the OpenCode plugin for the TUI, the Herdr layout and mods, and the optional Wick Daily scheduled service and reader. Herdr and OpenCode use the same Waystation daemon. The installer manages these components together from one artifact. External dotfiles or Ansible automation should invoke this installer rather than copy files, install packages, or maintain a parallel deployment. The script does not require that automation or CI and does not download packages, initialize a store, install credentials, or provision or change HTTPS ingress.

For a client that already has an approved Waystation HTTPS origin and needs only the OpenCode plugin, use the [OpenCode client setup](ai-install.md). That path does not install the standalone deployment.

## Prepare the payload

Use Linux with a systemd user manager, Node.js, util-linux `flock`, and `/usr/bin/python3`. Python is used to verify Linux Unix-socket peer credentials. Run as the account that owns the Waystation deployment, not as root. Install the checkout's locked dependencies before running the installer.

The release directory has exactly two entries:

```text
<artifact>/
  app/       Expanded npm package with production node_modules and wick-daily/
  herdr/     layouts/waystation.json and the version's four Waystation mods
```

Take both trees from the same release. Include the packaged CLI executables, including `app/bin/waystation-herdr.mjs`, and preserve their executable bits. Wick Daily runs from the staged `app/wick-daily/`, alongside the package's editorial documents, Waystation modules, and dependencies. Dependency symlinks must be relative and resolve inside `app/`; the installer rejects symlinks in the Herdr payload. Do not include environment files, credentials, stores, Wick Daily source approvals or editions, or host configuration.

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
    "herdr": true,
    "wickDaily": true
  }
}
```

The supported upgrade uses a user-owned unit registration symlink named `waystation-service.service`, pointing to `unitSource` outside the user unit search paths. The unit runs an absolute Node executable and the currently installed service entry point, using literal inline environment settings. Its store, private socket, and ingress must match the host file; choose `tailscale` only if it is already the unit's recorded ingress. The effective unit must be running without drop-ins before an upgrade. An existing direct unit using an environment file can be inspected, but the installer does not convert or activate it.

Top-level `waystationService` supplies the client HTTPS origin and, optionally, a registered `project`. It is required to upgrade a managed OpenCode entry or to activate Herdr. It is not the daemon's `service` block and does not create a Serve mapping, certificate, or access policy. Confirm the approved origin reaches the intended authority; do not point Serve at a daemon configured with `service.ingress: "local"`.

For a managed upgrade, OpenCode must already have one Waystation entry pointing to `appDir`. The installer advances its package path, removes the legacy `store` and `serviceSocket` options, and writes `serviceUrl` and the requested `project` (if supplied). Other plugin options and unrelated JSONC are preserved. Keep competing entries and project overlays out of the managed scope. Remove any legacy socket or local-mode setting from the OpenCode process environment separately. If protected knowledge is enabled, verify that its separately provisioned host credential is bound to the new HTTPS origin. The existing CLI link must resolve to `appDir/bin/waystation.mjs`.

If the host runs `waystation-backup.timer`, complete the [nightly cutover](waystation-nightly.md) before applying the upgrade or otherwise removing its launcher. The installer does not change the timer or its service. An existing `activation.backupCli` setting nominates a legacy launcher for removal during the approved upgrade; omit it to leave the launcher alone. An absent launcher needs no action. The installer removes only a verified symlink into a retained Waystation package, including npm-style relative links via `node_modules/the-waystation`. Approval binds the literal target, resolved executable, and retained package contents; rollback restores the original link. Existing wrappers, dangling links, and links into unrelated packages are refused. Use the prior release's installer and runbook if you still need to roll back a prior transaction that installed a backup launcher.

Set `activation.herdr` to `true` to update the managed Waystation Herdr files. The installer replaces legacy service props in the layout’s `spaces` block with `waystationService: { command, args, url, project? }`. It sets `command` to the absolute Node executable and `args` to a single absolute path to the new release’s `app/bin/waystation-herdr.mjs`. It leaves the selected layout, session state, unrelated mods, and unrelated user properties alone. It does not enable Wick in the daemon or grant direct store access. See the [Herdr documentation](../herdr/README.md#configure-the-waystation-service).

Set `activation.wickDaily` to `true` to include Wick Daily in the same deployment. This requires `activation.herdr: true`. The installer renders `wick-daily.service` and `wick-daily.timer` beside `service.unit` and manages the reader at `herdrHome/mods/wick-reader/`. The editor runs from the staged `app/wick-daily/` against the configured authority store. Use absolute staged app and store paths that can appear literally in a systemd unit, without spaces or systemd specifiers. Keep `activation.wickDaily` set on upgrades of a managed Wick Daily installation; omitting it does not uninstall the component. See [Wick Daily preparation and recovery](../wick-daily/README.md) for the tools, source policy, credentials, and archive that stay outside the installer transaction.

On first opt-in, the unit and reader files must be absent. On upgrade, an existing installation must be complete and match the current release. The installer rejects edited or foreign units, drop-ins, and enablement links. [Pause Wick Daily](../wick-daily/README.md#pause-for-maintenance) before applying, verifying, or rolling back a transaction that manages it: both units must be inactive, with no queued jobs, and the timer must be disabled, not just stopped. The installer does not pause or resume the schedule for you. Before migrating an older installation, account for its units and reader separately; a conflict is not permission to overwrite it.

### Fresh install

Use the same host settings shape with `"appDir": null` and an absolute `"node"` path in `service`, for example `"/usr/bin/node"`. Set `"ingress": "local"` and use the user manager's runtime directory, normally `/run/user/<uid>`. Put the socket one directory below it, for example `/run/user/1000/waystation/service.sock`. Prepare the private authority store separately before applying. If it does not exist, follow the [store runbook](ai-install.md#3-initialize-once-and-register-projects) using `node "$release/app/bin/waystation.mjs"` as your CLI. The installer never replaces or initializes the store.

The CLI link, socket, unit registration and unit source must not exist. Omit `activation.backupCli` on fresh hosts. A legacy setting pointing to an absent path is accepted but no launcher is created. The registration, source, CLI and OpenCode config parents must already exist and be controlled by the deployment user. Provision `default.target.wants/` as a sibling of the unit in the user unit directory. The installer adds only the managed Waystation link there so the service starts with that user manager. It does not enable linger.

For a fresh daemon and CLI only, omit `waystationService` and leave Herdr and Wick Daily activation off. For the full standalone configuration, start with no existing Waystation entry, supply `waystationService`, and set `activation.herdr` and `activation.wickDaily` to `true`. The installer adds an HTTPS OpenCode entry, creating the selected configuration file if absent, and installs the selected Herdr and Wick Daily components. A fresh install still starts a local-ingress daemon; the presence of client configuration does not make that daemon reachable over HTTPS. Ingress preparation is a separate operation, as described in the [service pilot](waystation-service-pilot.md).

Treat disagreement with this baseline as drift, not permission to overwrite an existing installation. For a later upgrade, use the staged release's `app/` as the current `appDir` and omit the fresh-only `service.node` field.

### Recover on a fresh host without an agent

Run this checklist as the deployment user. A personal dotfiles checkout, Ansible, and an AI agent are not required.

1. **Prepare the host and release.** Provision Linux with a systemd user manager and the [installer prerequisites](#prepare-the-payload). For Wick Daily, also provision its [pinned tools](../wick-daily/README.md#prepare-the-host-and-private-inputs). Verify the trusted release archive against its matching checksum, extract it privately, and follow [`stage`](#prepare-the-payload). Keep host settings private and adapt their absolute paths to the new host using [Fresh install](#fresh-install) with `appDir: null`. Do not reuse a receipt from another host as approval.
2. **Restore data separately.** Restore the Waystation authority store from the chosen private backup at `service.store`. Check its permissions, registered project paths, and [store health](waystation-doctor.md) before applying. If restoring Wick Daily, restore the owner-approved `sources.json`, dated HTML archive with its relative `latest.html` link, and the dated `.attempt` reservations and recovery workspaces. Check their ownership and modes, open a saved issue offline, and recheck source windows against the restored checkouts. If the latest reservation state is uncertain, leave the schedule disabled until you can rule out a second assignment for the same date.
3. **Restore access deliberately.** Re-establish the intended HTTPS ingress, certificate, and client access policy using the [service pilot](waystation-service-pilot.md); a client URL does not create ingress. Verify the replacement host's HTTPS origin before admitting clients. Restore any protected knowledge host credential via the [operator guide](waystation-protected-knowledge.md), and sign the Wick Daily service user into Codex with ChatGPT if using Wick Daily. Keep credentials out of the artifact, settings examples, and logs.
4. **Install and verify.** Follow [`plan`, `apply`, and `verify`](#activate-and-verify) with the new settings, approval digest, and private receipt. Check daemon readiness through `verify`. From the intended clients, confirm trusted HTTPS access, [OpenCode plugin loading](ai-install.md#5-verify-and-hand-off), and [Herdr connectivity](../herdr/README.md#configure-the-waystation-service). If installed, check Wick Daily's reader against the restored archive without starting the editor.
5. **Check backups and approve scheduling.** Confirm the intended backup job targets the restored store; use the [nightly backup runbook](waystation-nightly.md) to check its status and inspect the latest remote snapshot. Separately check that you can read the private Wick Daily backup and that it covers policy, editions, reservations, and any recovery workspaces you need. The installer does not verify those backups. Leave the timer disabled until verification is complete, reservation state is known, and the operator explicitly approves [starting or scheduling Wick Daily](../wick-daily/README.md#authorized-first-run-and-schedule).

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

Use absolute paths in `host.json`. Inspect the staged release and host settings before applying:

```sh
node scripts/waystation-install.mjs plan --artifact "$release" --config "$host"
```

Review the targets, current and next release, daemon ingress, and client changes. For Wick Daily, the plan lists `activation.wickDaily.servicePath`, `timerPath`, and `readerPaths`, with `scheduled: false`. `plan` does not write anything. It checks the supplied paths and unit files; apply also checks the effective user manager before publishing. Save the `activation.digest` separately from the transaction receipt. If an activation digest is missing, the reported plan is inspection-only.

Use a new receipt path in an existing private directory (mode `0700`), separate from the artifact and managed configuration:

```sh
node scripts/waystation-install.mjs apply \
  --artifact "$release" --config "$host" --receipt "$receipt" --approve "$digest"
node scripts/waystation-install.mjs verify \
  --config "$host" --receipt "$receipt" --approve "$digest"
```

Commands return JSON and exit nonzero on rejection. Keep the receipt private: it contains the before and after contents needed to restore managed files, which can include sensitive configuration. Keep the original host settings, receipt, digest, and release directories to verify, repeat, or roll back the same transaction. Record the trusted installer checkout and exact revision used for the plan and apply, and retain that checkout alongside the release and receipt for recovery. The installer renders and reconstructs Wick Daily units from templates in its own checkout. A later checkout with different templates may reject the original approval, even if the staged release is unchanged.

Apply reloads unit definitions in the user manager and starts or restarts only the Waystation daemon. It verifies the Waystation main process and checks Unix-socket peer credentials before publishing Herdr changes. This checks private daemon readiness, not HTTPS ingress, application connectivity, or a Wick Daily run. The installer does not restart Herdr or OpenCode, start the Wick Daily editor, or enable the timer. For client acceptance, verify trusted HTTPS access from the intended client and check plugin loading from a registered project using the [OpenCode verification steps](ai-install.md#5-verify-and-hand-off). Do not interrupt running sessions.

In a private OpenCode v2.5.1 rehearsal, replacing the watched config switched between two staged builds and back without changing the server PID or session ID. This verified plugin and tool registration, not continuity of an in-progress model response.

Repeating an approved, completed apply with the same receipt is a no-op if the release and installed files still match. To check whether the service is currently ready, run `verify`. For a later upgrade, make a new host settings file with the then-current `appDir` and use a new receipt. Keep the earlier host settings file unchanged for recovery.

### Previous rollback retention

For recognized private deployment pairs in `~/.local/lib/waystation-service`, a new checked upgrade keeps one rollback. If C replaces B and the applied receipts uniquely show that B replaced A, apply can retire just A and its dedicated transaction directory. This happens under the upgrade lock after C's applied receipt is durable. C can still roll back to B; the older B-to-A rollback is no longer available. Keep anything needed for longer-term recovery separately, outside the dedicated transaction directory.

Changing the recorded OpenCode profile or managed CLI path also keeps the older pair, because the previous path may still point to it.

The installer leaves the pair in place when it cannot validate the chain, finds an extra backup in the transaction, or finds a retained reference. These include legacy Wick Daily links, the effective Wick Daily or nightly units, local launchers and client settings, running processes, and C's rollback. The runtime resolves effective systemd working directories and editor paths when checking retirement pins; if it cannot determine a pin safely, it keeps the pair. A retained release archive is eligible only if its bytes match the checksum and its build and smoke records tie that checksum to the applied payload digest. Rotation reports its result on stderr without changing the successful apply result. If it reports incomplete removal, inspect the named pair before upgrading again. There is no scheduled cleanup or general sweep, and `verify`, repeated `apply`, and `rollback` do not retire older pairs.

## Roll back

```sh
node scripts/waystation-install.mjs rollback \
  --config "$host" --receipt "$receipt" --approve "$digest"
```

Use the original approval digest. For upgrades, retain the previous app at its original path. Pause Wick Daily first if installed. Rollback restores the approved previous files and service without starting Wick Daily or re-enabling its timer. For a fresh install, rollback stops the installed daemon and removes the transaction's managed files and links, restoring any pre-existing managed file contents. It leaves stores, credentials, private Wick Daily policy and data, staged releases, and directories intact. It refuses conflicting edits. On a recovery-required error, keep the receipt and releases, stop other configuration writers, and inspect the error before retrying rollback.

If the upgrade retired a configured backup launcher, retain its previous package and any package directory alias unchanged. Rollback restores the exact old link text, including a relative target. It does not restore or reactivate the old timer command. Verification and rollback refuse drift at the launcher path or in its retained target.

Creations history needs no manual migration. The first remember operation that changes history atomically seeds `$WAYSTATION_STORE/creation-checkouts-v2.json` from the existing entries, if any, and applies the change. Once that file is present, the new daemon uses it rather than falling back to `creation-checkouts.json`. The legacy file is left unchanged for older binaries. Rolling back to an older binary leaves both files in place, but entries saved only in v2 are not visible until a v2-aware daemon is restored.

Only run one deployment or recovery at a time. The installer serializes cooperating invocations with a lock and checks for drift, but it cannot atomically compare and replace every file against unrelated writers. Do not edit the target files or run dotfiles deployment, package updates, or Herdr configuration changes during cutover.
