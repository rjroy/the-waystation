# Living Studio pilot — guarded read-only service smoke

This is a generic rehearsal guide, not an installation recipe or authorization
to use real machines. It describes the current, deliberately limited service
boundary: HTTPS clients may read registered project work; session claims and
mutations are not available in service mode. It does not implement or prove
native Herdr attention delivery, Windows Herdr/OpenCode integration, or a
complete Living Studio MVP.

> **Compatibility blocker:** the current service launcher still enforces an
> application-level login/device allowlist for tailnet ingress. The desired
> pilot uses Tailscale Serve and tailnet policy as its sole access policy; that
> requires a separate code change before this simplified recipe can run.
> Do not work around this requirement by selecting local ingress.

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
  The service process must explicitly have `WAYSTATION_INGRESS=tailscale`
  before any Serve mapping is enabled.
  The launcher rejects omitted ingress; explicit
  `WAYSTATION_INGRESS=local` is never an approved Serve target.
- Keep the HTTP service on that private Unix socket. Do not bind to a LAN or
  wildcard address, expose Funnel, grant clients filesystem access, broaden
  tailnet ACLs for convenience, or disable TLS verification.
- Restrict reachability through the approved Tailscale Serve/tailnet policy.
  Do not expose Funnel, broaden ACLs for convenience, or inject identity
  headers.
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
ingress is required for a Serve target.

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

This launch block is **not runnable with the current launcher** until the
compatibility blocker above is resolved separately. Do not add local ingress
or otherwise bypass the current requirement.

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

Expected result for an authorized peer and registered fixture project:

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

If useful, optionally verify the effective Tailscale policy from a client that
is already excluded by the approved policy. Do not require a second user or
device, alter ACLs, or spoof headers. The expected outcome is that the client
cannot reach the endpoint; this is a network-policy check, not an application
HTTP 403 expectation. Skip it if no already-excluded client is available.

## Optional OpenCode client check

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
set `WAYSTATION_SOCKET`. The plugin requires an HTTPS origin, explicit
registered project slug, and trusted TLS certificate. In service mode,
`waystation_work` is exposed as an OpenCode tool; the `/waystation-work` slash
command and TUI sidebar/RPC path are unsupported because service-mode setup
skips RPC registration. The HTTP smoke above needs no model calls; calling the
tool through an OpenCode model would require a normal model turn, which is not
part of the network smoke. Windows OpenCode plugin behavior is unverified.

## Scope and rollback

Current code has one HTTPS client read operation: `POST /v1/work`. URL mode
requires an HTTPS origin and explicit project slug; it rejects non-HTTPS,
conflicting socket transport, missing project, and untrusted TLS certificates.
The current server still applies application-level identity allowlisting for
tailnet ingress; removing that requirement is a separate code change needed for
this pilot's desired policy model. Claim is rejected as unassociated, and issue
claim/update routes are not service mutations. Thus a successful smoke is
not evidence of write support, OpenCode session association, native Herdr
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
  peer lookup, login/device authorization, and rejection behavior.
- `src/service-client.mjs` — HTTPS-only URL validation, explicit project
  request, verified TLS, and response validation.
- `tests/service-ingress.test.mjs` — identity denial and mutation rejection
  fixtures.
- `tests/service-client-https.test.mjs` — HTTPS client, explicit project,
  invalid transport, and certificate verification fixtures.
- Tailscale official CLI docs: <https://tailscale.com/docs/reference/tailscale-cli/serve>
