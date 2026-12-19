# Standalone Waystation installer

Use `scripts/waystation-install.mjs` from a trusted Waystation checkout to stage and activate a versioned deployment. One artifact contains the daemon and CLI, the OpenCode plugin, the Herdr layout and mods, and Wick Daily. Herdr and OpenCode use the same daemon; installing their configuration is optional. The installer does not download packages, initialize a store, install credentials, or provision HTTPS ingress. Apply leaves Wick Daily unscheduled; the separate [`schedule` command](#schedule-wick-daily) requires explicit publication consent.

For a client that already has an approved Waystation HTTPS origin and needs only the OpenCode plugin, use the [OpenCode client setup](ai-install.md). That path does not install the standalone deployment.

## Command reference

Run `node scripts/waystation-install.mjs <command> …` from the installer checkout. The CLI is noninteractive and does not read stdin or prompt for approval. Use one `--flag value` pair for each flag listed below, in any order. No aliases, `--flag=value`, `--help`, or force flags are accepted. Missing or unsupported arguments return a `usage` error with the synopsis.

| Command | Required flags | What it does |
| --- | --- | --- |
| [`stage`](#prepare-the-payload) | `--artifact <expanded-dir> --destination <versioned-dir>` | Validates and publishes a versioned copy without activating it. |
| [`plan`](#activate-and-verify) | `--artifact <release-dir> --config <host.json>` | Inspects inputs and prints a read-only preview. For a supported activation, returns the approval digest. |
| [`apply`](#activate-and-verify) | `--artifact <release-dir> --config <host.json> --receipt <file> --approve <digest>` | Applies the reviewed plan or checks an identical completed apply. |
| [`verify`](#activate-and-verify) | `--config <host.json> --receipt <file> --approve <digest>` | Checks an applied receipt, installed files, and local daemon readiness without reloading or restarting. |
| [`schedule`](#schedule-wick-daily) | `--config <host.json> --receipt <file> --approve <digest> --consent daily-publication` | Rechecks the applied Wick Daily deployment and daemon, then enables and starts the timer if not already scheduled. |
| [`rollback`](#roll-back) | `--config <host.json> --receipt <file> --approve <digest>` | Reverses or recovers the original authorized transaction. |

Prefer absolute paths. Relative CLI paths resolve from the current directory; only `plan` accepts `..` in raw path arguments. Paths inside `host.json` must already be normalized absolute paths with no trailing slash. The installer rejects symlink path components except at explicitly supported links, such as the managed CLI and linked unit registration. The approval is the plan's exact 64-character lowercase hexadecimal digest, not the archive checksum or the staged artifact digest.

## Prepare the payload

Use Linux and a compatible Node.js (the [release runbook](waystation-release.md) uses 26.14.0). Install the trusted checkout's locked dependencies before running the installer. For `apply`, `verify`, `schedule`, and `rollback`, run as the deployment user, not root, with a running local systemd user manager, `/usr/bin/systemctl`, util-linux `flock` on `PATH`, `/proc`, and `/usr/bin/python3` for Unix-socket peer credentials. The installer selects that user's manager at `/run/user/<uid>` rather than inheriting bus overrides. A GUI, interactive terminal, or running desktop client is not required. `stage` and `plan` do not contact the user manager.

Use the expanded release, not a `.tar.gz` or raw npm tarball. The staged release has exactly two entries:

```text
<artifact>/
  app/       Expanded npm package with production node_modules and wick-daily/
  herdr/     layouts/waystation.json and the version's four Waystation mods
```

Take both trees from the same release. The installer checks the `the-waystation` package name and SemVer, ES module entry points, CLI and TUI exports, listed package files and production dependencies, and required Herdr assets. Preserve executable bits. Where symlinks are needed, they must be relative npm links under `app/node_modules/` that resolve within `app/`; Herdr files and the rest of the application payload do not allow symlinks. Special files and special permission bits are rejected. Keep environment files, credentials, stores, source approvals, saved editions, and host settings out of the payload.

```sh
node scripts/waystation-install.mjs stage \
  --artifact /absolute/release-input \
  --destination /absolute/releases/waystation-1.2.0-example
```

Source and destination must not overlap. The destination's parent must already exist, be writable by the deployment user, and not be writable by others. Stage copies only `app/` and `herdr/`, checks the copy against its inventory, and publishes it as one directory. It returns `staged` for a new copy or `unchanged` for a matching destination, and refuses to overwrite different contents. Keep staged releases at their published paths; installed components point directly into them.

An interrupted publisher can leave a `.<destination-name>.stage-lock` directory next to the destination. If `stage` reports `stage_busy`, first confirm no publisher is running. Only then remove that empty lock with `rmdir` and retry. Do not remove an already published release.

## Describe the host

The installer reads a UTF-8 JSON object, not JSONC. Unknown keys are rejected. There are three modes:

- **Fresh activation:** `appDir: null`, explicit `activation`, and a linked daemon with `service.ingress: "local"`. The installer creates the approved registration and starts the daemon.
- **Linked upgrade:** `appDir` is the **currently installed** application directory, not the candidate or a `current` symlink. Supply `activation` and an explicitly linked daemon. The installer preserves the ingress mode and restarts that daemon on the staged candidate.
- **Inspection only:** With an existing deployment, omit `activation` to inspect without proposing a cutover. A directly installed unit using `service.environmentFile` can be inspected but cannot be applied or converted by the installer. Any plan without `activation.digest` is inspection-only.

### Host settings reference

| Field | Meaning and defaults |
| --- | --- |
| `appDir` | Required. Set to the current release's `app/` for an upgrade or inspection, or `null` for fresh activation. |
| `openCodeConfig`, `herdrHome` | Required explicit OpenCode JSONC path and Herdr profile directory, even when not managing either client. |
| `service.unit` | Required registration path. Use `waystation-service.service` in the active systemd user unit directory for activation. |
| `service.unitSource`, `service.runtimeDir` | Required for linked units. Name the owner-controlled source file outside the registration directory and the user-manager runtime directory represented by `%t`. Do not also set `environmentFile`. |
| `service.environmentFile` | Required for direct-unit inspection only. Name the literal environment file used by the unit. Do not set `unitSource` or `runtimeDir` in this form. |
| `service.node` | Required for a fresh install only: the executable regular file named `node` or `nodejs`. On upgrade, the installer reads Node's path from the existing unit. |
| `service.store`, `service.socket` | Required initialized store directory and private daemon Unix socket path. The installer does not choose, move, or replace the store. |
| `service.ingress` | Required: `local` or `tailscale`. Fresh requires `local`; inspection and upgrade must match the recorded mode. |
| `service.magazineSocket` | Optional linked-unit setting for the [local Magazine operator socket](#optional-local-magazine-publishing), not the client transport or Wick Daily. |
| `waystationService.url`, `waystationService.project` | Optional object, required when managing either client. If present, `url` is a bare HTTPS origin (optional final slash), without credentials, path, query, or fragment. `project` is an optional registered slug of lowercase ASCII letters and digits, not `global`. Omit it for no installer-supplied project pin. |
| `activation.cli` | Required when `activation` is present. Absolute managed CLI link path. |
| `activation.backupCli` | Optional, distinct absolute path to a [legacy backup launcher](#optional-legacy-backup-launcher-retirement). Omit to leave it alone. |
| `activation.herdr`, `activation.wickDaily` | Optional booleans; omitted or `false` leaves that component unmanaged, not uninstalled. Wick Daily requires Herdr. |

Keep the release, configuration, store, and managed output paths separate, except for the documented socket and unit locations. Use owner-controlled files and directories. For systemd arguments use simple literal paths without spaces, shell syntax, or systemd specifiers. The linked unit's recorded sockets may use the supported `%t/` prefix, which the installer resolves against `service.runtimeDir`.

### Linked upgrade example

```json
{
  "appDir": "/home/operator/releases/waystation-1.1.0/app",
  "openCodeConfig": "/home/operator/.config/opencode/opencode.json",
  "herdrHome": "/home/operator/.config/herdr-app",
  "service": {
    "unit": "/home/operator/.config/systemd/user/waystation-service.service",
    "unitSource": "/home/operator/.local/share/waystation-units/waystation-service.service",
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

Start with the real installed files; do not replace them to make a plan pass. The user-owned registration symlink must point directly to the configured `unitSource` by its exact absolute path. The source must have a single literal `ExecStart` in the form `/usr/bin/env -i NAME=value ... /absolute/node /current/app/bin/waystation-service.mjs`, without `EnvironmentFile`, shell wrappers, command hooks, or extra arguments. The installer replaces the service entry point and preserves the other settings, except for the explicit Magazine socket opt-in. The recorded store, socket, and ingress must match the host file. Upgrades require the effective unit to be running without drop-ins, with the expected process and private socket. The existing managed CLI link must point to `appDir/bin/waystation.mjs`, either absolutely or by its exact relative path.

For inspection of a direct unit, use `service.environmentFile` and the exact `EnvironmentFile=` path in the real unit file. The installer reads single-line literal assignments and checks the recorded store, socket, and ingress. The unit must run the absolute Node executable and current service entry point directly. This form does not receive an approval digest.

### Optional client and feature settings

**OpenCode.** Supplying `waystationService` manages the selected OpenCode file. On fresh activation it adds a single Waystation entry, creating the file if absent. On upgrade it requires exactly one entry pointing to `appDir` and advances it to the candidate. It refuses competing registrations or a Waystation disable marker when opting in. It preserves unrelated JSONC and options; it replaces `serviceUrl`, removes the legacy `store` and `serviceSocket` options, and removes the old project pin if `project` is omitted. Without `waystationService`, a daemon-and-CLI upgrade is allowed only if the inspected config has no managed Waystation entry. Keep separate profiles and overlays free of competing entries. Remove any legacy socket or local-mode settings from the OpenCode process environment separately. For protected knowledge, check the separately provisioned host credential against the new HTTPS origin.

The client origin does not create DNS, a certificate, Tailscale Serve, or access policy. Confirm it reaches the intended authority. Do not point Serve at a daemon configured with `service.ingress: "local"`; see the [service pilot](waystation-service-pilot.md).

**Herdr.** Set `activation.herdr: true` for the linked service with a client HTTPS origin. The installer publishes the managed mods and `layouts/waystation.json`, retaining unrelated files and user preferences. It updates the layout's `spaces` client props to `waystationService: { command, args, url, project? }`, using the daemon's Node and the next release's `app/bin/waystation-herdr.mjs`. It can migrate the supported older sidebar layout, restore the known empty Magazine observer slot, and update the packaged Space marks choices without changing saved choices. It refuses ambiguous anchors instead of rearranging an unknown layout. It leaves layout selection and session state alone and does not enable the daemon's other Wick features. See [Herdr configuration](../herdr/README.md#configure-the-waystation-service).

**Wick Daily.** Set `activation.wickDaily: true` together with `activation.herdr: true`. The installer renders `wick-daily.service` and `wick-daily.timer` beside `service.unit`, installs `herdrHome/mods/wick-reader/`, and points the service into the staged `app/wick-daily/` and at the configured store. It requires matching unit templates and an executable packaged preview. On first opt-in the managed files must be absent. An existing installation must be complete and match the current release. Herdr-generated `gpui-kit.d.ts` and `jsconfig.json` are left unmanaged and may remain beside the reader if they are owner-controlled regular files without links. Other unexpected files still block installation. Keep the flag on to upgrade its managed files. The Wick tools, policy, credentials, and archive remain outside the installer transaction.

Apply neither runs Wick Daily nor enables its timer. A new deployment rejects edits, foreign units, drop-ins, active or queued jobs, enablement, and effective dependencies that could pull in Wick Daily during daemon activation. [Pause Wick Daily](../wick-daily/README.md#pause-for-maintenance) before planning or applying a new upgrade that manages it, or before rollback. `verify` and an unchanged reapply with the same completed receipt can inspect an already scheduled deployment without pausing it.

### Optional legacy backup launcher retirement

If the host runs `waystation-backup.timer`, complete the [nightly cutover](waystation-nightly.md) before applying the upgrade or otherwise removing its launcher. The installer does not change the timer or its service. An existing `activation.backupCli` setting nominates a legacy launcher for removal during the approved upgrade; omit it to leave the launcher alone. An absent launcher needs no action. The installer removes only a verified symlink into a retained Waystation package, including npm-style relative links via `node_modules/the-waystation`. Approval binds the literal target, resolved executable, and retained package contents; rollback restores the original link. Existing wrappers, dangling links, and links into unrelated packages are refused. Use the prior release's installer and runbook if you still need to roll back a prior transaction that installed a backup launcher.

### Fresh install

The smallest fresh configuration installs the daemon and local admin CLI only:

```json
{
  "appDir": null,
  "openCodeConfig": "/home/operator/.config/opencode/opencode.json",
  "herdrHome": "/home/operator/.config/herdr-app",
  "service": {
    "unit": "/home/operator/.config/systemd/user/waystation-service.service",
    "unitSource": "/home/operator/.local/share/waystation-units/waystation-service.service",
    "node": "/usr/bin/node",
    "runtimeDir": "/run/user/1000",
    "store": "/home/operator/waystation-data/data",
    "socket": "/run/user/1000/waystation/service.sock",
    "ingress": "local"
  },
  "activation": {
    "cli": "/home/operator/.local/bin/waystation"
  }
}
```

Replace the paths and UID with those of the deployment user. Put `service.socket` in a single private subdirectory of `/run/user/<uid>`; the full socket path must fit in 107 bytes. If the socket's parent already exists, it must be private and owned by the service user and group. The generated daemon unit uses `Type=exec`, `Restart=on-failure`, a private runtime directory that survives stopping the unit, and `UMask=0077`. Prepare the private initialized store separately using the [store runbook](ai-install.md#3-initialize-once-and-register-projects) and the staged `app/bin/waystation.mjs`.

The CLI link, socket, unit registration, source file, and daemon's `default.target.wants/waystation-service.service` link must be absent, including dangling symlinks. The user manager must not already have a loaded or queued Waystation service. Prepare owner-controlled parents for the CLI, unit source, registration, `default.target.wants/`, and OpenCode config if requested. The installer writes the daemon's wants link so it starts with the user manager; it does not enable linger. Omit `activation.backupCli`, or specify an absent path; no backup launcher is created.

For a full standalone install, add `waystationService` and both opt-in flags as shown in the linked upgrade example. The installer still installs a **local-ingress daemon** on a fresh host. Client configuration does not make it reachable via HTTPS. A later upgrade uses the staged release's `app/` as the current `appDir` and omits `service.node`.

### Recover on a fresh host without an agent

Run this checklist as the deployment user. No automation or agent is required.

1. **Prepare the host and release.** Provision Linux with a systemd user manager and the [installer prerequisites](#prepare-the-payload). For Wick Daily, also provision its [pinned tools](../wick-daily/README.md#prepare-the-host-and-private-inputs). Verify the trusted release archive against its matching checksum, extract it privately, and follow [`stage`](#prepare-the-payload). Keep host settings private and adapt their absolute paths to the new host using [Fresh install](#fresh-install) with `appDir: null`. Do not reuse a receipt from another host as approval.
2. **Restore data separately.** Restore the Waystation authority store from the chosen private backup at `service.store`. Check its permissions, registered project paths, and [store health](waystation-doctor.md) before applying. If restoring Wick Daily, restore the owner-approved `sources.json`, dated HTML archive with its relative `latest.html` link, and the dated `.attempt` reservations and recovery workspaces. Check their ownership and modes, open a saved issue offline, and recheck source windows against the restored checkouts. If the latest reservation state is uncertain, leave the schedule disabled until you can rule out a second assignment for the same date.
3. **Restore access deliberately.** Re-establish the intended HTTPS ingress, certificate, and client access policy using the [service pilot](waystation-service-pilot.md); a client URL does not create ingress. Verify the replacement host's HTTPS origin before admitting clients. Restore any protected knowledge host credential via the [operator guide](waystation-protected-knowledge.md), and sign the Wick Daily service user into Codex with ChatGPT if using Wick Daily. Keep credentials out of the artifact, settings examples, and logs.
4. **Install and verify.** Follow [`plan`, `apply`, and `verify`](#activate-and-verify) with the new settings, approval digest, and private receipt. Check daemon readiness through `verify`. From the intended clients, confirm trusted HTTPS access, [OpenCode plugin loading](ai-install.md#5-verify-and-hand-off), and [Herdr connectivity](../herdr/README.md#configure-the-waystation-service). If installed, check Wick Daily's reader against the restored archive without starting the editor.
5. **Check backups and approve scheduling.** Confirm the intended backup job targets the restored store; use the [nightly backup runbook](waystation-nightly.md) to check its status and inspect the latest remote snapshot. Separately check that you can read the private Wick Daily backup and that it covers policy, editions, reservations, and any recovery workspaces you need. The installer does not verify those backups. Leave the timer disabled until verification is complete, reservation state is known, and the operator explicitly approves [starting or scheduling Wick Daily](../wick-daily/README.md#authorized-first-run-and-schedule).

### Optional local Magazine publishing

On a fresh or existing linked service, set `service.magazineSocket` to a literal absolute path such as `/run/user/1000/waystation/magazine.sock`, beside but distinct from `service.socket`. The path must fit in 107 bytes and must not be a service lock path. The shared directory must be private and user-owned. The socket must be absent when first enabling it. The release must include the executable `waystation-magazine` CLI. Check `targets.magazineSocket` in the plan. The installer writes `WAYSTATION_MAGAZINE_SOCKET`, preserves a matching assignment on later upgrades, and rejects a different assignment. Apply and verify check that both mode-`0600` sockets belong to the running service. Rollback restores the prior unit, including whether it had a Magazine socket. Omission does not remove an existing setting; keep the field on subsequent upgrades so the socket stays in scope.

After verifying the deployment, run the packaged operator CLI as the deployment user on the service host. Set `magazine_socket` to the configured path and `release` to the active release:

```sh
WAYSTATION_MAGAZINE_SOCKET="$magazine_socket" \
  node "$release/app/bin/waystation-magazine.mjs" publish < approved-manuscript.json
WAYSTATION_MAGAZINE_SOCKET="$magazine_socket" \
  node "$release/app/bin/waystation-magazine.mjs" status < job-id.json
```

Pass the reviewed manuscript as JSON on stdin. For status, put `{"jobId":"…"}` in `job-id.json` using the `job.id` from the publish reply. Keep inputs and replies private. If the publish reply is lost, check service logs and the current issue before retrying. Never forward the operator socket through ingress or put it in client configuration. This option enables local publication of authored manuscripts, not model generation or a spending grant.

## Activate and verify

Use a private directory for the host settings, reports, and receipt, outside the release and other managed paths. For example, with `release` set to the staged release directory and `transaction` set to an existing owner-private directory (use mode `0700`):

```sh
umask 077
host="$transaction/host.json"
receipt="$transaction/receipt.json"
node scripts/waystation-install.mjs plan --artifact "$release" --config "$host" \
  > "$transaction/plan.json"
```

Read the successful plan before approving it. Review `artifact`, `targets`, `ingress`, and, when present, `activation.current`, `next`, and `components`. Optional details under `activation` include `backupCli`, per-file `herdrActions`, and `wickDaily` with `servicePath`, `timerPath`, `readerPaths`, `scheduled: false`, an `enableCommand` with placeholders, and a `warning`. The plan describes the proposed unscheduled installation, not live timer state. A plan without `activation.digest` cannot be applied. `plan` does not check live daemon readiness, client connectivity, or the user manager.

**Approval is separate from planning.** Save only the reviewed `activation.digest` in `activation.digest` (one line), separate from the receipt. Automation can then run these commands without a terminal. Do not automatically approve whatever digest a new plan returns. A first apply needs an unused receipt path and recomputes the plan before making changes.

```sh
set -e
umask 077
digest=$(cat "$transaction/activation.digest")
node scripts/waystation-install.mjs apply \
  --artifact "$release" --config "$host" --receipt "$receipt" --approve "$digest" \
  > "$transaction/apply.json"
node scripts/waystation-install.mjs verify \
  --config "$host" --receipt "$receipt" --approve "$digest" \
  > "$transaction/verify.json"
```

The digest binds the reviewed config and paths, artifact inventory, and proposed file changes and readiness targets. Change any approved input and you must review a new plan before first apply. Keep the original host settings unchanged and the mode-`0600` receipt private: it contains before and after file contents and may include sensitive configuration. Retain the digest, release directories, and exact trusted installer checkout and revision used for plan and apply. The installer renders and reconstructs Wick Daily units using templates from that checkout. A later checkout with different templates may reject the original approval even when the staged release is unchanged.

Apply reloads unit definitions and starts or restarts only the Waystation daemon. It reads the approved unit and Node process identity and checks that the private sockets belong to that process, including a Unix-socket peer credential check. It waits briefly for startup before publishing Herdr changes. `verify` rechecks the installed state and daemon readiness without restarting. Neither command tests deployed HTTPS ingress, desktop connectivity, or a Wick Daily run. They do not restart Herdr or OpenCode. Check HTTPS and [OpenCode plugin loading](ai-install.md#5-verify-and-hand-off) from the intended clients and test the [Herdr connection](../herdr/README.md#configure-the-waystation-service). For Wick Daily, use the [operator guide](../wick-daily/README.md#authorized-first-run-and-schedule).

In a private OpenCode v2.5.1 rehearsal, replacing the watched config switched between two staged builds and back without changing the server PID or session ID. This verified plugin and tool registration, not continuity of an in-progress model response.

Repeating a completed apply with the same release, settings, receipt, and digest is a no-op if the approved state still matches. It is not a daemon readiness check; use `verify` for that. For a new deployment use a new transaction directory and receipt. Do not reuse a pending receipt for `apply`.

## Schedule Wick Daily

Apply with Wick Daily opted in, then use `verify` to review readiness before consenting. `schedule` requires a completed apply receipt and rechecks readiness itself; it does not require a saved `verify` report. Use the original private config, receipt, and approved digest. Prepare the [Wick Daily tools and private inputs](../wick-daily/README.md#prepare-the-host-and-private-inputs): an owner-approved source policy, the service user's ChatGPT sign-in, and private state and library directories. Confirm the source windows are still approved for disclosure, paid usage is off, and any restored reservations are accounted for. The scheduling check is not editorial preflight; do not schedule if private inputs are missing or recovery is unresolved.

Plan approval is not consent to publish. After the operator separately approves recurring publication, pass `--consent daily-publication`. There is no confirmation prompt after invocation. The persistent timer can catch up **immediately**, which can generate and publish an issue without another prompt. Run it only if publication is authorized now as well as on future scheduled runs.

```sh
set -e
umask 077
node scripts/waystation-install.mjs schedule \
  --config "$host" --receipt "$receipt" --approve "$digest" \
  --consent daily-publication
node scripts/waystation-install.mjs verify \
  --config "$host" --receipt "$receipt" --approve "$digest"
```

The example leaves the JSON replies on stdout. If you save scheduling reports,
use a separate private directory outside the managed transaction directory.
Extra files such as `schedule.json` or `verify-scheduled.json` inside that
directory block automatic [rollback rotation](#previous-rollback-retention).

`schedule` returns `changed: false` if the timer is already enabled and waiting with a verified future run; it does not retrigger it. If scheduling reports an error after trying to enable the timer, the timer may already be enabled or catching up. Inspect the timer and journal and run `verify` again after any active issue finishes. Do not retry blindly: the installer neither retries enablement nor rolls back a deployment when scheduling cannot be confirmed.

`verify` returns `wickDaily.scheduled: true` only for a managed, persistently enabled timer that is waiting with a verifiable future run and no editor active. `wickDaily.nextRun` is the systemd timestamp string for that run, including its timezone as reported by the manager. A cleanly disabled timer returns `scheduled: false`, `enableCommand`, and `warning` with no `nextRun`. A stopped-but-enabled or otherwise inconsistent timer is an error, not a disabled result. A deployment without Wick Daily has no `wickDaily` field. These replies report timer state, not publication; see the [operator guide](../wick-daily/README.md#authorized-first-run-and-schedule) for publication checks.

## Machine-readable results

All commands print one JSON object to stdout and return exit status `0` on success or `1` on error. Check the exit status rather than assuming that JSON means success. Rotation notices, when any, are separate on stderr.

| Command | Successful JSON |
| --- | --- |
| `stage` | `status: "staged"` or `"unchanged"`; `artifact` has `directory`, `version`, and inventory `digest`. |
| `plan` | `artifact`, `targets`, and `ingress`; `activation` and its approval `digest` are conditional. No `status` field. `ingress.action` is `"create"` on fresh (with `next: "local"`) or `"preserve"` on an existing deployment. |
| `apply` | `status: "applied"` or `"unchanged"` and `receipt`. With Wick Daily, includes `wickDaily`: a new apply reports the disabled form; an unchanged reapply reports the observed timer state. |
| `verify` | `status: "verified"`, `receipt`, and `artifact` with `directory`, `version`, and inventory `digest`. With Wick Daily, includes its [timer state](#schedule-wick-daily). |
| `schedule` | `status: "scheduled"`, `receipt`, `changed` (boolean), and `wickDaily` with `scheduled: true` and `nextRun`. |
| `rollback` | `status: "rolled_back"` and `receipt`. |

Errors have the shape `{"errors":[{"code":"…","path":null,"message":"…"}]}`; `path` may be an absolute path instead of `null`. Use `code` to branch and retain the diagnostic for the operator. Keep deployment reports private. Runtime command output and credentials are not included in installer diagnostics.

### Previous rollback retention

For recognized private release and transaction pairs immediately under `~/.local/lib/waystation-service`, a new checked upgrade can retire the release two versions back and its dedicated transaction. This requires a unique chain of applied upgrades of the same service, not a fresh-install receipt. After C replaces B, C can still roll back to B; if A is retired, B can no longer roll back to A. Keep anything needed for longer-term recovery outside those directories.

Rotation recognizes paired names such as `ws-abc-a1b2c3d4` with `ws-abc-transaction.a1b2c3d4`, or `abcdef0-1.2.0-abcdef012345` with `abcdef0-transaction.a1b2c3d4`. Each transaction uses `host.json`, `receipt.json`, and its saved `activation.digest`. Other staging layouts work without automatic rotation. Retirement happens under the upgrade lock after the new receipt is durable. Only a dedicated transaction's [recognized files](../scripts/waystation-lifecycle.mjs) are eligible; unrecognized files or unsafe filesystem entries block retirement.

Changing the recorded OpenCode profile or managed CLI path also keeps the older pair, because the previous path may still point to it.

The installer leaves the pair in place when it cannot validate the chain, finds an extra backup in the transaction, or finds a retained reference. These include legacy Wick Daily links, the effective Wick Daily or nightly units, local launchers and client settings, running processes, and C's rollback. The runtime resolves effective systemd working directories and editor paths when checking retirement pins; if it cannot determine a pin safely, it keeps the pair. A retained release archive is eligible only if its bytes match the checksum and its build and smoke records tie that checksum to the applied payload digest. Rotation reports its result on stderr without changing the successful apply result. If it reports incomplete removal, inspect the named pair before upgrading again. There is no scheduled cleanup or general sweep, and `verify`, repeated `apply`, and `rollback` do not retire older pairs.

## Roll back

```sh
node scripts/waystation-install.mjs rollback \
  --config "$host" --receipt "$receipt" --approve "$digest"
```

Use the original config, receipt, and approval digest. For upgrades, retain the previous app at its original path. Pause Wick Daily first if the transaction manages it. Upgrade rollback restores the previous files and restarts the previous daemon. Fresh rollback verifies and stops only the installed daemon, removes the transaction's new files and links, and restores pre-existing managed files. Neither starts Wick Daily or re-enables its timer. Rollback leaves stores, credentials, private Wick Daily data, staged releases, and created directories intact. It is not a general uninstaller or a data restore.

If the upgrade retired a configured backup launcher, retain its previous package and any package directory alias unchanged. Rollback restores the exact old link text, including a relative target. It does not restore or reactivate the old timer command. Verification and rollback refuse drift at the launcher path or in its retained target.

### Troubleshoot and recover

| Error | What to do |
| --- | --- |
| `usage`, `config_invalid`, `activation_unsupported` | Check the [command reference](#command-reference), [host schema](#host-settings-reference), and whether the plan has an approval digest. There is no force or interactive recovery mode. |
| `artifact_missing`, `artifact_incompatible`, `artifact_unsafe_link`, `stage_path_invalid`, `stage_destination_invalid`, `stage_conflict`, `stage_io` | Check the expanded artifact, declared files, executable bits, links, and destination permissions. Use a new versioned destination instead of overwriting a different release. If staging reports an I/O error, inspect the destination and the reported lock or work directory before retrying. |
| `stage_busy`, `activation_busy`, `activation_lock_failed` | Check for a concurrent publisher or deployment and inspect lock ownership. For staging only, follow the [stale directory lock procedure](#prepare-the-payload). Do not unlink the persistent `.upgrade.lock` file beside the daemon unit source. |
| `approval_drift`, `target_drift`, `ingress_drift`, `unit_source_unsupported`, `receipt_invalid` | Check the exact files and paths from the original plan. Before first apply, review a new plan if the intended inputs changed. For recovery, keep the original receipt, digest, and config; do not edit them or delete conflicting files just to bypass validation. |
| `runtime_manager_failed`, `runtime_unit_unsupported`, `runtime_unit_drift`, `runtime_service_unverified`, `runtime_socket_unverified` | Check the local user manager, effective unit, daemon journal, and private listener. For Wick Daily, check the timer, queued jobs, enablement, and drop-ins. Installer errors omit raw systemd output; inspect local diagnostics privately. |
| `activation_failed`, `rollback_failed` | Read the message to distinguish automatic restoration from incomplete recovery. Keep the receipt, approved installer revision, and both releases. Stop competing writers before retrying recovery with `rollback`, not a new apply. |

Apply writes a durable receipt before changing managed files. It attempts to restore the previous state automatically if activation fails. After interruption, `rollback` can recover a pending transaction from its receipt, but only while each target still matches an approved before or after image. It refuses unrelated edits or unrecognized processes. Only an `applied` receipt supports `verify` or a repeated apply. A successfully rolled-back receipt is a record, not approval for another install; use a new transaction and review a fresh plan.

Creations history needs no manual migration. The first remember operation that changes history atomically seeds `$WAYSTATION_STORE/creation-checkouts-v2.json` from the existing entries, if any, and applies the change. Once that file is present, the new daemon uses it rather than falling back to `creation-checkouts.json`. The legacy file is left unchanged for older binaries. Rolling back to an older binary leaves both files in place, but entries saved only in v2 are not visible until a v2-aware daemon is restored.

Only run one deployment or recovery at a time. The installer locks out cooperating runs and checks for drift, but does not provide one atomic update across files and the user manager. Do not run package updates or other configuration changes or edit managed files during cutover.
