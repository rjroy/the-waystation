# Standalone Waystation installer

`scripts/install.sh` installs a Waystation deployment on one host. One command
does the whole job: the daemon unit, the CLI, the OpenCode plugin entry, the
Herdr layout and mods, and optionally Wick Daily. There is no plan document,
no approval digest, and no receipt file.

The installer does not download packages, initialize a store, install
credentials, or provision HTTPS ingress. It leaves Wick Daily unscheduled;
enabling the timer is a separate, explicit act. With `--build` it does run
the release build, which fetches the locked npm dependencies.

For a client that already has an approved Waystation HTTPS origin and needs
only the OpenCode plugin, use the [OpenCode client setup](ai-install.md). That
path does not install the standalone deployment.

## Command reference

```sh
./scripts/install.sh --release <dir-or-tar.gz> [options]
./scripts/install.sh --build [options]
```

| Option | Meaning |
| --- | --- |
| `--release <path>` | Expanded release directory (`app/` + `herdr/`), or a `.tar.gz` of one. |
| `--build` | Build the release from this checkout first, then install it. |
| `--root <path>` | Install root. Default `~/.local/lib/waystation-service`. |
| `--store <path>` | Waystation store. Default `~/.local/share/waystation/checkout/data`. |
| `--cli <path>` | CLI symlink path. Default `~/.local/bin/waystation`. |
| `--opencode <path>` | OpenCode config. Default `~/.config/opencode/opencode.json`. |
| `--herdr <path>` | Herdr profile directory. Default `~/.config/herdr-app`. |
| `--unit-dir <path>` | systemd user unit directory. Default `~/.config/systemd/user`. |
| `--ingress <mode>` | `local` or `tailscale`. Default `local`. |
| `--url <origin>` | HTTPS origin for clients, e.g. `https://host.ts.net`. |
| `--wick-daily` | Also install Wick Daily (`.service` and `.timer`), unscheduled. |
| `--node <path>` | Node executable. Default `node` on `PATH`. |
| `--keep-bak` | Keep the previous release as `release.bak` instead of deleting it. |
| `--no-start` | Install but do not start the service. |
| `--dry-run` | Print what would happen and change nothing. With `--build` it still runs the whole release build first. |

Exit status is `0` on success, `1` on failure (the previous release is
restored), and `2` on bad usage. `2` is reserved for an unknown option and
for a missing or conflicting `--release`/`--build`. Every other error,
including an invalid `--ingress` and a missing Node, exits `1`.

The path options also read an environment variable, so a host can be described
without repeating flags: `WAYSTATION_ROOT`, `WAYSTATION_STORE`,
`WAYSTATION_CLI`, `WAYSTATION_OPENCODE_CONFIG`, `WAYSTATION_HERDR_HOME`,
`WAYSTATION_UNIT_DIR`, `WAYSTATION_INGRESS`, `WAYSTATION_URL`,
`WAYSTATION_NODE`. `WAYSTATION_STATE` names the directory that holds the
managed service unit source; the unit in the unit directory is a symlink to
it. A flag wins over its variable.

## The install sequence

The release is installed to one fixed path, `<root>/release`. Every client
points at that path, so an upgrade replaces its contents in place instead of
accumulating a directory per install.

1. stop the service
2. move `release` to `release.bak`
3. install the new release at `release`
4. start the service
5. probe the socket
6. on success delete `release.bak`; on failure put the previous release back
   and restart the service

The probe checks that the service is active and that its socket file exists.
It does not send a request to the daemon. A GUI, interactive terminal, or
running desktop client is not required.

If the service does not come up, the previous release is put back and the
service is restarted. The rejected release is kept at `release.failed` for
inspection. `--keep-bak` retains the previous release at `release.bak` after
a successful install.

The rollback restores the **release directory** only. The service unit, the
CLI link, the Herdr layout and mods, the OpenCode entry, and the Wick Daily
units are written by the install and are not backed up. An install that fails
*before* the service starts leaves those files as the new install wrote them.
Check them before retrying.

Use `--dry-run` to see what an install would do. It does not prove that an
install would succeed.

## What it installs

**The service.** A systemd user unit at `<unit-dir>/waystation-service.service`
that points at `<root>/release/app/bin/waystation-service.mjs`. The unit
records the store, the private Unix socket, the ingress mode, the write gates,
and the Magazine socket. The installer enables the unit so the daemon survives
a logout or reboot. It does not enable linger, so the manager must still
start at login; check `loginctl show-user "$USER" -p Linger` if the daemon
must run without a session. The installer does not change an existing store.

**The CLI.** A symlink at `--cli` pointing at
`<root>/release/app/bin/waystation.mjs`.

**The OpenCode client.** The Waystation plugin entry in the OpenCode config,
repointed at the installed release and carrying the `serviceUrl`. The edit is
surgical: the config is JSONC with comments and trailing commas, so only the
two string values the installer owns are rewritten and every other byte is
left alone. The installer updates an **existing** Waystation entry. If the
config has no Waystation entry, it reports that it skipped the file and
changes nothing. Register the plugin first with the
[OpenCode client setup](ai-install.md), then install.

**The Herdr client.** The managed layout and the managed mods in the Herdr
profile. The layout's `spaces` block receives a `waystationService` entry with
the local Node path, the packaged `bin/waystation-herdr.mjs` path, and the
client origin. An existing project pin is preserved. See
[Herdr configuration](../herdr/README.md#configure-the-waystation-service).

**Wick Daily**, with `--wick-daily`. The `.service` and `.timer` beside the
Waystation unit, and the Wick reader mod in the Herdr profile. The timer is
installed disabled.

The installer does not download packages, initialize a store, install
credentials, or provision HTTPS ingress. A client URL does not create a
listener or a certificate.

## Prepare the payload

Use Linux and a compatible Node.js (the [release runbook](waystation-release.md)
uses 26.14.0). Run as the deployment user, not root, with a running local
systemd user manager and `systemctl` on `PATH`. The installer calls whatever
`systemctl` it finds, so make sure `PATH` names the systemd one. A GUI,
interactive terminal, or running desktop client is not required.

The expanded release has exactly two entries:

```text
<artifact>/
  app/       Expanded npm package with production node_modules and wick-daily/
  herdr/     layouts/waystation.json and the version's four Waystation mods
```

Take both trees from the same release. The installer checks that `app/` and
`herdr/` are present and that the daemon and CLI entry points exist. The
release *gate* checks more: the package name and SemVer, the ES module entry
points, the CLI and TUI exports, the declared package files and production
dependencies, and the required Herdr assets. See the
[release runbook](waystation-release.md).

Keep executable bits. Where symlinks are needed, they must be relative npm
links under `app/node_modules/` that resolve within `app/`. Keep environment
files, credentials, stores, source approvals, saved editions, and host
settings out of the payload.

The installer trusts the release it is given. It verifies no checksum. Use an
archive you already verified against its checksum, and build from a checkout
you trust.

## Install from a checkout

`--build` runs the project's release build first and installs the result:

```sh
./scripts/install.sh --build \
  --ingress tailscale --url https://<host>.<tailnet>.ts.net --wick-daily
```

Use `--release <dir-or-tar.gz>` instead to install a release you already have.

## Schedule Wick Daily

The installer installs the Wick Daily service, timer and reader but leaves the
timer disabled. Scheduling is a separate, explicit act, because the persistent
timer can catch up immediately and publish an edition without another prompt.
Approval to install is not consent to publish. On a just-booted host, a
catch-up run waits only the remaining part of the editor's 10-minute
(600-second) local post-boot grace before reserving an unused date; that
local uptime-based mitigation is not an Internet or provider availability
guarantee. See the
[operator guide](../wick-daily/README.md#how-it-works).

```sh
systemctl --user enable --now wick-daily.timer
systemctl --user list-timers --all wick-daily.timer
```

Check that the timer is enabled and waiting with a future run. That proves
scheduling, not publication. Use the
[operator guide](../wick-daily/README.md#authorized-first-run-and-schedule) to
confirm publication.

## Recover on a fresh host without an agent

Run this checklist as the deployment user. No automation or agent is required.

1. **Prepare the host and release.** Provision Linux with a systemd user
   manager and the installer prerequisites. For Wick Daily, also provision its
   [pinned tools](../wick-daily/README.md#prepare-the-host-and-private-inputs).
   Verify the trusted release archive against its matching checksum and
   extract it privately. Keep host settings private.
2. **Restore data separately.** Restore the Waystation authority store to the
   store path. Check its permissions, registered project paths, and
   [store health](waystation-doctor.md) before installing. If restoring Wick
   Daily, restore the owner-approved `sources.json`, dated HTML archive with
   its relative `latest.html` link, and the dated `.attempt` reservations and
   recovery workspaces. Check their ownership and modes, open a saved issue
   offline, and recheck source windows against the restored checkouts. If the
   latest reservation state is uncertain, leave the schedule disabled until
   you can rule out a second assignment for the same date.
3. **Restore access deliberately.** Re-establish the intended HTTPS ingress,
   certificate, and client access policy using the
   [service pilot](waystation-service-pilot.md). A client URL does not create
   ingress; verify the replacement host's HTTPS origin before admitting
   clients. Restore any protected knowledge host credential via the
   [operator guide](waystation-protected-knowledge.md), and sign the Wick Daily
   service user into Codex with ChatGPT if using Wick Daily. Keep credentials
   out of the artifact, settings examples, and logs.
4. **Install and verify.** Run the installer with the intended options. Check
   daemon readiness through `systemctl --user status waystation-service.service`
   and the socket. From the intended clients, confirm trusted HTTPS access,
   [OpenCode plugin loading](ai-install.md#5-verify-and-hand-off), and
   [Herdr connectivity](../herdr/README.md#configure-the-waystation-service).
   If installed, check Wick Daily's reader against the restored archive
   without starting the editor.
5. **Check backups and approve scheduling.** Confirm the restored store's Git
   remote, then make and push a manual commit of `data/` and inspect the
   remote snapshot. Check that you can read the private Wick Daily backup and
   that it covers policy, editions, reservations, and any recovery workspaces
   you need. The installer does not verify those backups. Leave the timer
   disabled until verification is complete, reservation state is known, and
   the operator explicitly approves
   [starting or scheduling Wick Daily](../wick-daily/README.md#authorized-first-run-and-schedule).

Do not extract an old backup over newer editions, reservations, or source
approvals.

## Optional local Magazine publishing

The installed unit sets `WAYSTATION_MAGAZINE_SOCKET` to
`%t/waystation/magazine.sock`, so an operator can publish an authored
manuscript on the service host without calling a model. The path is fixed by
the installer; there is no flag for it. The shared directory must be private
and user-owned, and the release must include the executable
`waystation-magazine` CLI.

After verifying the deployment, run the packaged operator CLI as the
deployment user on the service host. Set `magazine_socket` to the configured
path and `release` to the active release:

```sh
WAYSTATION_MAGAZINE_SOCKET="$magazine_socket" \
  node "$release/app/bin/waystation-magazine.mjs" publish < approved-manuscript.json
WAYSTATION_MAGAZINE_SOCKET="$magazine_socket" \
  node "$release/app/bin/waystation-magazine.mjs" status < job-id.json
```

Pass the reviewed manuscript as JSON on stdin. For status, put `{"jobId":"…"}`
in `job-id.json` using the `job.id` from the publish reply. Keep inputs and
replies private. If the publish reply is lost, check service logs and the
current issue before retrying. Never forward the operator socket through
ingress or put it in client configuration. This option enables local
publication of authored manuscripts, not model generation or a spending grant.

## Inspecting the live deployment

Inspect the user manager, not just the files in the checkout:

```sh
systemctl --user status waystation-service.service
systemctl --user is-enabled waystation-service.service
systemctl --user list-timers --all wick-daily.timer
systemctl --user show -p ExecStart -p WorkingDirectory \
  waystation-service.service wick-daily.service
command -v waystation && readlink -f "$(command -v waystation)"
journalctl --user -u waystation-service.service -u wick-daily.service -n 30
ls -la ~/.local/lib/waystation-service/
```

The last command should show a single `release` directory. A `release.bak` or
`release.failed` directory means an install did not complete cleanly.

## Roll back

An upgrade keeps the previous release at `release.bak` only if you asked for
`--keep-bak`. To roll back, stop the service, move `release` aside, put the
previous release back at `release`, and start the service again:

```sh
systemctl --user stop waystation-service.service
mv ~/.local/lib/waystation-service/release ~/.local/lib/waystation-service/release.failed
mv ~/.local/lib/waystation-service/release.bak ~/.local/lib/waystation-service/release
systemctl --user start waystation-service.service
```

The clients point at the fixed `release` path, so they need no change. Rollback
leaves stores, credentials, private Wick Daily data, and created directories
intact. It is not a general uninstaller or a data restore.

Creations history needs no manual migration. The first remember operation that
changes history atomically seeds
`$WAYSTATION_STORE/creation-checkouts-v2.json` from the existing entries, if
any, and applies the change. Once that file is present, the new daemon uses it
rather than falling back to `creation-checkouts.json`. The legacy file is left
unchanged for older binaries.

## Troubleshoot and recover

| Symptom | What to do |
| --- | --- |
| `install: release directory has no app/` | The `--release` path is not an expanded release. Check its layout before retrying. |
| `install: archive does not contain app/ at its root` | The `.tar.gz` is not a release archive. Verify it against its checksum. |
| The service does not come back after an upgrade | The probe failed, so the previous release was restored. Read `journalctl --user -u waystation-service.service -n 50` and inspect the rejected release at `release.failed`. |
| `release.bak` still exists after a successful install | `--keep-bak` was used. Remove it when you no longer need it. |
| Herdr shows no Waystation features | The layout has no `waystationService` block. Confirm the install ran with `--url` and that the layout at `<herdr>/layouts/waystation.json` carries it. |
| The clients cannot reach the service | The URL is a name for the client, not a listener. Check the ingress, the certificate, and the tailnet policy against the [service pilot](waystation-service-pilot.md). |

Only run one install at a time. The installer does not lock against a
concurrent run, so do not edit the managed files during an install.
