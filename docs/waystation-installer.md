# Standalone Waystation installer

Run `scripts/install.sh` on Linux as the user who will run Waystation. It installs
the service, CLI, OpenCode plugin, Herdr layout and mods, and Wick Daily. Use
`--clients-only` on a desktop that connects to an existing service. The
installer does not install the OpenCode or Herdr applications.

Both modes require `--url` or `WAYSTATION_URL`. Use the approved HTTPS origin
with a trusted certificate, without credentials, a path other than `/`, a query,
or a fragment. `--ingress tailscale` declares the service role; it does not
configure Tailscale Serve, TLS, or access policy. Set up and verify ingress
separately; see the [service pilot](waystation-service-pilot.md). Clients never
fall back to the private Unix socket or filesystem store. Before exposing the
service, review the installed unit's application and observation write gates.

## Install on the service host

Use a compatible Node.js (the [release gate](waystation-release.md#run-the-ci-gates-locally)
uses 26.14.0) and a running systemd user manager. Building a release or
installing from an archive also requires `tar`. On a fresh host, first stage
with `--no-start`, [initialize the store](#initialize-a-fresh-store), and
[prepare Wick Daily's private inputs](../wick-daily/README.md#prepare-the-host-and-private-inputs).
Then run the service installer without `--no-start`.

From a trusted checkout:

```sh
./scripts/install.sh --build --ingress tailscale --url https://waystation.example.ts.net
```

Or, from the root of a verified, expanded release (no checkout needed):

```sh
bash app/scripts/install.sh --release . --ingress tailscale --url https://waystation.example.ts.net
```

## Install clients on another Linux desktop

On the target desktop, as the desktop user with Node.js on `PATH`, run from
the root of the verified, expanded release:

```sh
bash app/scripts/install.sh --clients-only --release . --url https://waystation.example.ts.net
```

Client-only mode copies the full release locally, including the service and
CLI code, but does not configure or run either, install service units, or
create a CLI link. It does not set up Wick Daily generation or install the
host-local Wick Daily reader.

With `hc`, first run `hc --skill` and `hc machine ls` on the controller.
Set `machine` to the intended connected machine's exact name or ID, `artifact`
to the absolute path of the verified, expanded release **on that machine**,
and `origin` to the approved HTTPS origin. Ensure remote commands run as the
intended desktop user. From the controller:

```sh
hc exec --on "$machine" --cwd "$artifact" --timeout 600 -- bash app/scripts/install.sh --clients-only --release . --url "$origin"
```

This is a Linux installer, not a native Windows install procedure. The
[Herdr-only remote upgrade runbook](herdr-remote-upgrades.md) is for guarded
upgrades of an existing Herdr profile, not a new installation of both clients.

## Command reference

Choose exactly one source: `--release <path>` (expanded directory or `.tar.gz`)
or `--build` (requires a checkout and fetches locked build dependencies). An
archive cannot run the installer itself: use a checkout's `scripts/install.sh`
or the installer from an expanded verified release. Run `--help` for all options.

| Option | Meaning |
| --- | --- |
| `--clients-only` | Install only the OpenCode and Herdr clients. No `systemctl`, store, CLI link, unit, or daemon activity. |
| `--root <path>` | Override the install root in either mode. |
| `--url <origin>` | Required HTTPS origin for both clients (or set `WAYSTATION_URL`). |
| `--opencode <path>` | Select the OpenCode config file explicitly. |
| `--herdr <path>` | Herdr profile directory. Default `~/.config/herdr-app`. |
| `--node <path>` | Node executable. Default `node` on `PATH`. |
| `--store <path>` | Service store. Default `~/.local/share/waystation/checkout/data`. |
| `--cli <path>` | CLI symlink. Default `~/.local/bin/waystation`. |
| `--unit-dir <path>` | systemd user unit directory. Default `~/.config/systemd/user`. |
| `--ingress <mode>` | Service role: `local` by default, or `tailscale`. Never expose a `local` target with Serve. |
| `--no-start` | Stage the service install for bootstrap; do not provision Wick dependencies, run preflight, or activate the service or timer. An existing Waystation service is still stopped. |
| `--keep-bak` | Retain the previous release as `release.bak`. |
| `--dry-run` | Preview without installing. With `--build`, the release build still runs. |

`--clients-only` rejects the service-only flags `--store`, `--cli`,
`--unit-dir`, `--ingress`, and `--no-start`. `--root` works
in either mode, but client and service release paths must not overlap.
`WAYSTATION_ROOT` selects the service-mode root only; an inherited value
does not redirect a client-only install.

Both modes read `WAYSTATION_OPENCODE_CONFIG`, `WAYSTATION_HERDR_HOME`,
`WAYSTATION_NODE`, and `WAYSTATION_URL`. Service mode also uses
`WAYSTATION_STORE`, `WAYSTATION_CLI`, `WAYSTATION_UNIT_DIR`, and
`WAYSTATION_INGRESS`. Flags take precedence. `WAYSTATION_STATE` selects
the service unit source directory; the installed user unit links to it.

## What it installs

- **Release:** One fixed `<root>/release` directory, under
  `~/.local/lib/waystation-service` by default, or
  `~/.local/lib/waystation-client` in client-only mode.
- **Service and CLI (service mode only):** The user unit `waystation-service.service` and a
  CLI symlink to `<root>/release/app/bin/waystation.mjs`. The unit records the
  store, private socket (`%t/waystation/service.sock`), ingress role, and write
  gates. Starting normally enables the unit; it does not enable linger. If
  the service must run without a session, check `loginctl show-user "$USER" -p Linger`.
- **Wick Daily (service mode only):** The installer updates the service and
  timer units and the host-local Herdr reader, and creates private state and
  library directories. It preserves the source policy, reservations, editions,
  and workspaces.
- **OpenCode:** One object in `plugins`, with `package` pointing at
  `<root>/release/app` and `options.serviceUrl` set to the HTTPS origin.
  The installer updates or creates the config in `$XDG_CONFIG_HOME/opencode`
  (or `~/.config/opencode`), preferring an existing `opencode.jsonc` and
  otherwise using or creating `opencode.json`. Use `--opencode` if selecting the file
  explicitly. Do not run `opencode plugin add`, install globally with npm,
  or add a second `/tui` entry. An optional `options.project` pins a registered
  project; otherwise the service matches the session checkout's GitHub
  `origin`. Reuse the same plugin across registered repositories.
- **Herdr:** The `waystation` layout and its managed mods in the selected
  profile. The layout's `spaces` block uses the local Node executable and
  `<root>/release/app/bin/waystation-herdr.mjs`, with the HTTPS origin and any
  existing project pin preserved. The installer does not change the profile's
  `waystation-local-service.json`: a saved URL there overrides the installed
  layout URL. See [Herdr's service settings](../herdr/README.md#change-the-service-url-for-this-profile).

## The install sequence

In service mode the installer stops the service, moves `release` to
`release.bak`, puts the new release at the fixed path, and writes the managed
files. It then starts the service and checks that the unit is active and the
private socket exists. Expect downtime. That probe does not send an HTTPS or
socket request. A normal install also runs [Wick Daily activation](#wick-daily-activation).
With `--no-start`, the installer writes the files and reloads the user
manager but does not activate either service or timer. It does not disable
an already enabled unit and is not a way to pause Wick Daily. Client-only
mode replaces the release and updates only the client files.

Automatic rollback is limited to service activation and its readiness probe.
The failed release is kept as `release.failed`. If a prior release is
available, it is restored and the installer attempts to restart the service
if it was running before. Unit files, links, and client config are not rolled back.
Earlier install failures and client-only installs have no automatic rollback.
Privately back up any managed settings you need before installing. Run only
one install at a time.

## Prepare the payload

Use a [release archive and its matching checksum](waystation-release.md)
from a trusted source. Verify the checksum before extraction (for example
`sha256sum -c the-waystation-1.2.0.tar.gz.sha256` alongside the archive), and
expand it into a private directory. The installer does not verify a checksum
itself. A release contains `app/` (the npm package, production dependencies,
and `scripts/install.sh`) and `herdr/` (the matching layout and mods) at its
root. Keep both trees from the same release and preserve file modes and
relative npm links. Do not include credentials, stores, or host settings.

## Initialize a fresh store

The installer does not initialize or migrate the store. On an existing host,
reuse the initialized store or restore it separately; check it with
[Waystation doctor](waystation-doctor.md). Do not run `init` again or use
these instructions to change the live store.

For a fresh authority, install with `--no-start` to get the CLI. As the
service user, prepare a dedicated private Git checkout for the store (Git
2.31+ and `flock` are needed for administration). Use `umask 077`; if
creating the checkout, run `git init` there without adding a remote. The
parent of the `data` directory must already exist. Exclude `/.data.*`
control files in `.git/info/exclude`, and confirm `data/` is not ignored.
Keep credentials out of Git. Set `checkout` to that Git checkout's absolute
path, matching the service's `--store` path:

```sh
unset WAYSTATION_MODE WAYSTATION_SOCKET
export WAYSTATION_STORE="$checkout/data"
waystation init
```

If the CLI link directory is not on `PATH`, use the link by its full path.
An unexpected partial store or conflicting registration needs inspection,
not deletion. For each approved new Git checkout, set `slug` to its
alphanumeric project ID (`global` is reserved) and `repo` to its absolute path:

```sh
waystation register "$slug" "$repo"
waystation setup
```

`setup` installs the managed `AGENTS.md` block in the registered checkouts.
Add more projects on the authority without reinstalling the plugin or
reinitializing the store. A URL-only shell cannot administer the store;
`WAYSTATION_MODE=service` also blocks administration and backups.
Application commands use `WAYSTATION_URL` over HTTPS, even on the authority.
Once the store is ready, complete [Wick Daily's private input setup](../wick-daily/README.md#prepare-the-host-and-private-inputs)
and rerun the same installer command without `--no-start`. Then verify the
deployment.

## Verify the installation

On the service host, inspect the actual unit and CLI:

```sh
systemctl --user status waystation-service.service
systemctl --user show -p ExecStart -p WorkingDirectory waystation-service.service
command -v waystation && readlink -f "$(command -v waystation)"
journalctl --user -u waystation-service.service -n 30
```

For a normal service install, also [check the Wick Daily timer and reader](../wick-daily/README.md#verify-wick-daily).

From each client, verify that the effective origin is reachable and trusted:

1. **OpenCode:** Start a new session in a registered checkout. Confirm the
   primer names the expected project, run `waystation_help({topic:"issues"})`
   and `waystation_work()` as host tools, and open `/waystation-work`. An
   empty work list is valid. If using automatic matching across repositories,
   repeat from a second registered checkout and check that the project changes.
2. **Herdr:** Use the installed `waystation` layout in the intended profile.
   Check the effective URL in **Waystation settings** and look for the
   expected project in **Creations**. If the layout URL differs from the
   effective URL, inspect the saved profile override rather than resetting it
   to make the check pass.

Do not create disposable issues in the live store. Testing writes needs a
separate disposable store and project. Keep any protected knowledge host
credential in the [separate operator setup](waystation-protected-knowledge.md),
not in the release or client configuration.

On a replacement host, also confirm the restored store's registered paths,
permissions, and [backup destination](../README.md#backup). The installer does
not verify or publish backups.

## Roll back

For a service-host rollback, [pause Wick Daily for maintenance](../wick-daily/README.md#pause-for-maintenance)
before replacing the release. If you retained `release.bak`, stop the
Waystation service in service mode, move the current `release` to an unused
recovery path, then move `release.bak` back to `release` under the same root.
Start and verify the Waystation service again if it was running. For
client-only rollback there is no service to stop or start.
Restore any changed unit or client configuration separately from your backups
as needed; restoring the directory is not a store restore or an uninstall.

Creations history needs no manual migration. The first remember operation
that changes history seeds `creation-checkouts-v2.json` from existing
entries, if any; the legacy `creation-checkouts.json` is left unchanged.

## Wick Daily activation

Normal service activation provisions missing Node and Playwright runtimes via
mise and runs `editor.mjs --check` with the Wick Daily service environment.
After the Waystation service is healthy and preflight passes, the installer
runs `systemctl --user enable --now wick-daily.timer` and checks that the timer
is enabled and active. Its persistent **05:00 Pacific** schedule can catch up
and publish immediately. A healthy timer does not prove publication.

Missing dependencies, source policy, or ChatGPT login fail the install with
an actionable error. Fix the reported prerequisite and rerun the normal
installer; do not hand-enable the timer. The installer never invents
`sources.json`. A preflight failure leaves an already running deployment
unchanged; on a fresh install Waystation may be running even though Wick
Daily activation failed.

For recovery, preserve the approved `sources.json`, dated archive and its
relative `latest.html` link, dated `.attempt` reservations, and recovery
workspaces. Recheck ownership, permissions, and the source windows against
the restored checkouts, verify the reader offline, and follow the
[operator guide](../wick-daily/README.md) before using the restored data. Do
not overwrite newer editions, reservations, or source approvals with an old
backup. Leave scheduling disabled if the latest reservation state is unknown.

## Optional local Magazine publishing

The installed unit sets `WAYSTATION_MAGAZINE_SOCKET` to
`%t/waystation/magazine.sock`, so an operator can publish an authored
manuscript on the service host without calling a model. The directory must
be private and user-owned. After verifying the deployment, set
`magazine_socket` to the configured path and `release` to the active release.
Run as the deployment user:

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
ingress or put it in client configuration. This enables local publication of
authored manuscripts, not model generation or a spending grant.
