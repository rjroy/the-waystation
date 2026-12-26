# Waystation service pilot: guarded read-only smoke test

This is a read-only rehearsal guide, not authorization to use real machines.
For installation, use the [standalone installer](waystation-installer.md).
Leave `WAYSTATION_APPLICATION_WRITE` and
`WAYSTATION_OBSERVATION_WRITE` unset for this rehearsal. They separately opt in
to application writes (including issue claims and new Creations history
entries) and observation writes.
Protected knowledge also requires [separate host configuration](waystation-protected-knowledge.md).
This rehearsal does not prove native Herdr attention delivery or Windows
Herdr/OpenCode integration.
Tests use disposable daemon and HTTPS fixtures. No live Tailscale Serve or
Windows verification is claimed here. All application clients, including
clients on the daemon host, need a trusted HTTPS origin. A client URL only
points to an endpoint; it does not create one.

The Linux service and service-owned checkout are separate from this repository.
Host-specific unit files and persistent Tailscale Serve configuration belong
in `~/.dotfiles` only after explicit user approval. Do not create them as part
of this rehearsal.

## Safety boundary

- Start only with a disposable store, a disposable registered project, and a
  scratch repository. Never point `WAYSTATION_STORE` at the live checkout.
- Run the service as its dedicated, non-root service UID. Its scratch checkout,
  sibling journal/lock files, and socket directory must be owned and writable
  only by that UID. The socket parent is private (`0700`); the socket itself is
  `0600`. Tailscale's daemon runs with the privilege needed to dial the socket.
- **Never point Tailscale Serve at a local-only service.** The private socket
  is not an authorization boundary against the privileged Tailscale daemon.
  Explicit `WAYSTATION_INGRESS=tailscale` declares the service deployment
  role; it does not create a second identity policy. The private socket is the
  same either way. Reachability must be controlled by the approved Tailscale
  Serve/tailnet policy. Explicit `WAYSTATION_INGRESS=local` is never an
  approved Serve target.
- Keep the daemon on that private Unix socket, which is the ingress target
  and a readiness probe for the operator, not a client endpoint. Do not bind
  to a LAN or wildcard address, expose Funnel, grant clients filesystem
  access, broaden tailnet ACLs for convenience, or disable TLS verification.
- Before exposing the endpoint, review the actual effective Tailscale Serve
  configuration and tailnet policy for the intended clients. Do not collect
  special per-user/device identity data or broaden policy to make the smoke
  pass. This guide does not authorize live setup.
- Before any live deployment, obtain user approval for the host, service
  identity, store, port, Tailscale Serve mapping, expected clients, and rollback
  window. Have a second operator review the target values.

## Disposable service configuration

Prepare an isolated checkout using the normal Waystation initialization and
registration workflow. Confirm it contains only fixture data. Choose a unique
socket path under the private service-owned directory. The service launcher
requires these environment settings:

```sh
WAYSTATION_STORE='/srv/waystation-pilot/store'
WAYSTATION_SOCKET='/run/waystation-pilot/service.sock'
WAYSTATION_INGRESS='tailscale'
```

The same dedicated service UID owns the scratch checkout and its sibling
lock/journal files.
`bin/waystation-service.mjs` requires `WAYSTATION_STORE` and
`WAYSTATION_SOCKET`; ingress must be `local` or `tailscale`, and Tailscale
ingress declares the deployment role. Tailscale policy is the sole client
reachability check.

For an approved pilot, start the service from the dedicated service account
with explicit tailnet ingress. Substitute reviewed absolute paths and
approved values; do not run this against the live store:

```sh
WAYSTATION_STORE='/srv/waystation-pilot/store' \
  WAYSTATION_SOCKET='/run/waystation-pilot/service.sock' \
  WAYSTATION_INGRESS='tailscale' \
  node '/path/to/the-waystation/bin/waystation-service.mjs'
```

When upgrading from an older allowlist-based trial, first confirm the effective
Tailscale policy is correct. Only then remove the discontinued application
identity settings from the service environment/unit. The new launcher rejects
those legacy settings rather than silently relaxing them.

Record one exact unique port and socket target after approval. Then, in the
authorized Tailscale admin context, expose that socket over HTTPS in the
foreground:

```sh
PORT='17494'
tailscale serve --https="$PORT" unix:/run/waystation-pilot/service.sock
```

The reviewed Tailscale CLI is v1.104.7. Its local help describes Unix socket
targets as Unix-like-only; its foreground HTTPS Serve command accepts a target.
Do not add `off` to this foreground command as a rollback: in this version,
that selects a different top-level config path rather than disabling the
foreground Serve watch. Do not configure `--bg` or a persistent host unit.
Clients use the resulting HTTPS origin; they never access the Unix socket.

## Windows read-only request

Use a Windows machine already approved for this pilot and signed into the
intended tailnet. Set `$ServiceUrl` to the exact Serve HTTPS origin and
`$Project` to the disposable registered fixture slug. This sends only the
project slug, not a session ID, repository path, credential, or transcript.
Run this independent HTTPS smoke first; no OpenCode launch or model call is
needed:

```powershell
$ServiceUrl = 'https://linux-host.example-tailnet.ts.net:17494'
$Project = 'fixtureproject'
$Body = @{ project = $Project } | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "$ServiceUrl/v1/work" `
  -ContentType 'application/json' -Body $Body
```

Expected result for a peer allowed by the effective Tailscale policy and a
registered fixture project:

```json
{
  "project": "fixtureproject",
  "inProgress": [],
  "ready": []
}
```

Fixture issues will populate the arrays with `{ "id", "name", "priority",
"blocked" }` rows. Confirm the project matches the explicit request and that
the response contains only fixture work. A wrong project slug should return
HTTP 404 (`project_unregistered`); HTTPS/certificate, DNS, or connection
failures are connectivity/configuration failures, not authorization results.

For a packaged CLI that implements the HTTPS client contract, check the
same fixture with:

```powershell
$env:WAYSTATION_URL = $ServiceUrl
waystation issue list --project $Project --json
```

Do not carry legacy `WAYSTATION_SOCKET` or `WAYSTATION_MODE=local` settings
into the client process. A CLI configuration or connection failure does not
fall back to local data.

## Optional OpenCode client check

In [normal OpenCode use](waystation-installer.md#what-it-installs), Waystation can match a session’s
GitHub repository to a registered project. This disposable fixture instead
pins an explicit registered project. Load only one Waystation plugin entry
in the fixture, not a second copy alongside the installed plugin.

Only after the independent HTTPS smoke succeeds, a Windows OpenCode check may
use a disposable OpenCode config that loads the reviewed local Waystation
plugin. This is not a native Windows installer procedure. Do not edit the
live OpenCode config or copy live credentials into the fixture. Set
`serviceUrl` and `project` on the plugin entry:

```json
{
  "plugins": [
    {
      "package": "C:\\path\\to\\the-waystation",
      "options": {
        "serviceUrl": "https://linux-host.example-tailnet.ts.net:17494",
        "project": "fixtureproject"
      }
    }
  ]
}
```

Launch a new isolated OpenCode process with that config. The plugin requires
an HTTPS origin and a trusted TLS certificate. With the Waystation TUI plugin
loaded, open **Project work** from the sidebar or command palette
(`/waystation-work`). Select a ready or in-progress issue and press Enter to
read its description and notes. The panel is read-only: it uses the configured
service project, not the active terminal's repository, and shows an error
instead of falling back to local work if the service is unreachable.

The HTTPS smoke and TUI work panel need no model calls. Invoking the separate
`waystation_work` tool through a model is not part of this smoke. The
service-backed work panel has been tested in an isolated Linux TUI; the panel
itself has not been exercised on Windows.

Herdr, if tested separately, uses the installed layout’s
[`waystationService`](../herdr/README.md#configure-the-waystation-service)
with the same HTTPS origin and fixture project. Keep writes off; this pilot
does not exercise observation capture or creation of workspace history.

## Optional session-selection rehearsal

The work-read pilot does not enable selection reporting. For a separate
disposable rehearsal, set `WAYSTATION_SELECTION=1` on both the service and the
OpenCode TUI process launched inside Herdr. Set `WAYSTATION_URL` and
`WAYSTATION_PROJECT` in the TUI process environment, even if the plugin entry
already supplies the endpoint and project for work reads. The project setting
declares the report's scope; it does not verify repository membership or
authorize writes.

From a CLI process with the same `WAYSTATION_URL` and `WAYSTATION_PROJECT`:

```sh
waystation selection --core "$CORE_ID" --terminal "$TERMINAL_ID"
```

Use the remote core's `id` from `hc machine ls` and the unprefixed terminal ID
from its address in `hc ls` (for example, `t1` from `box/t1`). The command
returns JSON with a selection or `null` for no fresh report; connection errors
exit nonzero. There is one current selection per terminal, even across project
switches. Reports expire after about 30 seconds without renewal. Restart the
disposable service after registering additional fixture projects.

The selection is advisory and kept in memory. It contains no transcript,
grants no claim or issue authority, and does not relay or replay Herdr
attention. Enabling it behind Serve allows any peer permitted to reach the
endpoint to read and submit these identifiers. Obtain approval for that use
separately; the Windows work-read pilot did not authorize it.

## Scope and rollback

The HTTPS work API lists work with `POST /v1/work` and reads an issue's
description and notes with `POST /v1/work/issue`. Detail is available only for
issues currently in that registered project's work list. Keep the pilot store
disposable: peers that can reach the endpoint can read those fixture details.
The pilot pins the project explicitly. Application clients reject non-HTTPS
origins, legacy socket settings, and untrusted TLS certificates. This
configuration leaves writes disabled. A successful read
smoke is not evidence of write support, OpenCode session association, native Herdr
attention, reliable event delivery/reconnect, or end-to-end Windows agent
support.

After the approved smoke, interrupt the original foreground `tailscale serve`
process with Ctrl-C (or terminate only its verified process). In the authorized
admin context, check:

```sh
tailscale serve status --json
```

Confirm the exact pilot endpoint is absent **before** stopping the Waystation
service. If it remains, stop and inspect the configuration; do not use
top-level `off`, `tailscale serve reset`, or alter unrelated mappings. Preserve
the disposable fixture until evidence is reviewed; then archive or remove only
that explicitly identified scratch data.

This rollback behavior was source-checked against Tailscale v1.104.7:
[`serve_v2.go`](https://github.com/tailscale/tailscale/blob/v1.104.7/cmd/tailscale/cli/serve_v2.go#L456-L517)
and
[`local.go`](https://github.com/tailscale/tailscale/blob/v1.104.7/ipn/ipnlocal/local.go#L3879-L3888).

No live deployment, Windows client request, tailnet connection, service
startup, or current test run is claimed by this document.

## Implementation references

- `bin/waystation-service.mjs` — environment parsing and service startup.
- `src/service-socket.mjs` — private socket validation, `/v1/work`, Tailscale
  ingress mode, and request behavior.
- `src/service-client.mjs` — HTTPS-only URL validation, explicit project
  request, verified TLS, and response validation.
- `tests/service-ingress.test.mjs` — ingress and mutation behavior fixtures.
- `tests/service-client-https.test.mjs` — HTTPS client, explicit project,
  invalid transport, and certificate verification fixtures.
- Tailscale official CLI docs: <https://tailscale.com/docs/reference/tailscale-cli/serve>
