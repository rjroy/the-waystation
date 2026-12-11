# Waystation service pilot: guarded read-only smoke test

This is a read-only rehearsal guide, not an installation recipe or
authorization to use real machines. Leave `WAYSTATION_APPLICATION_WRITE` and
`WAYSTATION_OBSERVATION_WRITE` unset for this rehearsal. They separately opt in
to application writes (including issue claims) and observation writes.
Protected knowledge also requires [separate host configuration](waystation-protected-knowledge.md).
This rehearsal does not prove native Herdr attention delivery or Windows
Herdr/OpenCode integration.
The Tailscale-only ingress policy is verified against disposable Unix-socket
fixtures. No live Tailscale Serve or Windows verification has been performed.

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
- Keep the HTTP service on that private Unix socket. Do not bind to a LAN or
  wildcard address, expose Funnel, grant clients filesystem access, broaden
  tailnet ACLs for convenience, or disable TLS verification.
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

For an approved pilot, start the service under its dedicated UID with explicit
tailnet ingress. Substitute reviewed absolute paths and approved values; do
not run this against the live store:

```sh
sudo -u waystation env \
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
sudo tailscale serve --https="$PORT" unix:/run/waystation-pilot/service.sock
```

The reviewed Tailscale CLI is v1.104.7. Its local help describes Unix socket
targets as Unix-like-only; its foreground HTTPS Serve command accepts a target.
Do not add `off` to this foreground command as a rollback: in this version,
that selects a different top-level config path rather than disabling the
foreground Serve watch. Do not configure `--bg` or a persistent host unit.
The Windows client uses the resulting HTTPS URL; it never accesses the Unix
socket.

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

## Optional OpenCode client check

In [normal local use](ai-install.md), OpenCode loads one Waystation plugin
entry and Waystation matches the active Git repository to a registered project.
This disposable service-mode fixture instead uses an explicit registered
project slug. Load only one Waystation plugin entry in the fixture, not a
second copy alongside the installed plugin.

Only after the independent HTTP smoke succeeds, a Windows OpenCode check may
use a disposable OpenCode config that loads the reviewed local Waystation
plugin. Do not edit the live OpenCode config or copy live credentials into the
fixture. Set process-scoped environment variables in that PowerShell window
before launching the disposable OpenCode process:

```powershell
$env:WAYSTATION_MODE = 'service'
$env:WAYSTATION_URL = 'https://linux-host.example-tailnet.ts.net:17494'
$env:WAYSTATION_PROJECT = 'fixtureproject'
$env:WAYSTATION_SOCKET = $null
opencode
```

The explicit service mode and HTTPS URL prevent accidental local mode; do not
set `WAYSTATION_SOCKET`. The plugin requires an HTTPS origin, an explicit
registered project slug, and a trusted TLS certificate. With the Waystation TUI
plugin loaded, open **Project work** from the sidebar or command palette
(`/waystation-work`). Select a ready or in-progress issue and press Enter to
read its description and notes. The panel is read-only: it uses the configured
service project, not the active terminal's repository, and shows an error
instead of falling back to local work if the service is unreachable.

The HTTP smoke and TUI work panel need no model calls. Invoking the separate
`waystation_work` tool through a model is not part of this smoke. The
service-backed work panel has been tested in an isolated Linux TUI; the panel
itself has not been exercised on Windows.

## Optional session-selection rehearsal

The work-read pilot does not enable selection reporting. For a separate
disposable rehearsal, set `WAYSTATION_SELECTION=1` on both the service and the
service-mode OpenCode TUI launched inside Herdr. Keep the explicit
`WAYSTATION_PROJECT` setting. This declares the report's project scope; it does
not verify repository membership or authorize writes.

From a client with the same service transport and project configured:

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
URL mode requires an HTTPS origin and explicit project slug; it rejects
non-HTTPS, conflicting socket transport, missing project, and untrusted TLS
certificates. This configuration leaves writes disabled. A successful read
smoke is not evidence of write support, OpenCode session association, native Herdr
attention, reliable event delivery/reconnect, or end-to-end Windows agent
support.

After the approved smoke, interrupt the original foreground `tailscale serve`
process with Ctrl-C (or terminate only its verified process). In the authorized
admin context, check:

```sh
sudo tailscale serve status --json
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
