# Waystation settings catalog

This catalog describes the implementation, not the settings on a deployed
host. The service URL belongs to the Herdr profile; the Wick model belongs to
the Waystation service that profile connects to.

## Current: herdr-app

Creations, Observations, What's next?, and the native Wick Magazine reader use the
[same effective URL](../herdr/README.md#change-the-service-url-for-this-profile):
the saved profile override, or the installed layout's `waystationService.url`
if the override file is absent. An invalid or unreadable file stops service
routing rather than falling through. The installed `spaces` block still
provides the adapter and optional project pin. The
[shipped layout](../herdr/layouts/waystation.json#L309-L321) omits that block's
service configuration; native Spaces do not require it.

| Setting | Current source and default | Scope | Recommended home |
| --- | --- | --- | --- |
| Waystation service URL | [Creations settings](../herdr/README.md#change-the-service-url-for-this-profile) saves `<profile>/waystation-local-service.json`. The [resolver](../herdr/mods/waystation-creations/creation-cli.js#L115-L137) uses the layout default only if the file is absent. Both require a trusted HTTPS origin with no credentials, non-root path, query, or fragment. | This herdr-app profile only. | **Save URL** sets the profile override, separate from installer-managed routing. It does not change the shared model, other profiles, OpenCode, or CLI configuration. |
| `waystationService.project` | [Installed layout prop](../herdr/README.md#configure-the-waystation-service); omitted means the service's registered-project scope, not a default project. If pinned, use a registered slug. Changing the URL does not clear the pin. | Local layout view filter, not authorization. | Keep with the local layout; the URL editor does not edit it. |
| `waystationService.command`, `waystationService.args` | [Installer](../scripts/install.sh) or [manual layout setup](../herdr/README.md#configure-the-waystation-service); no shipped values. The documented setup uses an absolute local Node path and a one-element list with the absolute packaged `bin/waystation-herdr.mjs` path. | Local OS and release; the adapter runs on the desktop's machine. | Installer-owned, read-only if shown. Paths differ on Linux and Windows; free-form edits would allow launching arbitrary commands from the app. Keep the command and adapter release paired. |
| Native layout choices | [Layout `options`](../herdr/layouts/waystation.json#L4-L209): `pane_gaps=off` (`4`, `8`, `12` px alternatives), `sidebar_button=rail` (or `hide`), `space_marks=icon` (or `color`/`letter`), and `helpers=show` (or `folded`, preserving individual overrides where used). The README's lettered-by-default description does not match the shipped `space_marks` value. | Local layout preferences. | Keep native Herdr layout options and saved preferences. Do not duplicate them as service settings. |
| Layout selection, geometry, and section folds | [Layout template](../herdr/layouts/waystation.json#L250-L365), Herdr [layout state and settings](../herdr/README.md#migrate-an-existing-custom-profile), and [mod preferences](../herdr/mods/waystation-creations/sidebar.js#L50-L135). Ships with a 268 px sidebar (44–480 px layout bounds), equal Creations/activity weights (90 px minima), Observations at 168 px and Wick at 32 px (both 32–340 px); Wick's first expanded fallback is 132 px. [Activity folds](../herdr/mods/waystation-activity/main.js#L177-L194) start empty per layout. | Local profile or layout state; no synchronizing through the authority. | Keep native resize/fold controls and per-layout remembered sizes and folds. These are preferences from direct interaction, not Settings fields. |
| Creations preferences and Magazine bookmark | [Creations](../herdr/mods/waystation-creations/main.js) starts with Open and Closed unfolded in view memory. [Machine folds/reconnect state](../herdr/mods/waystation-creations/spaces.js) and [closed machine folds/remembered marks](../herdr/mods/waystation-creations/linked-projects.js) start empty in mod-local storage. The [native Magazine bookmark](../herdr/README.md#read-wick-magazine) holds an address and scroll position, not an offline issue. | Installation-local UI state; Creations history and native Magazine issues live on the service. | Keep local state with the owning mod and do not transfer bookmarks or cached authority data to another origin. Machine identities and verified checkout paths are data, not user-editable settings. |
| Profile and diagnostic launch overrides | [Herdr sandbox](../herdr/README.md#install-and-verify) uses `HERDR_APP_HOME` (documented Linux profile example: `$HOME/.config/herdr-app`), `HC_SESSION`, unset `HC_SOCKET`, and scratch `XDG_*_HOME`; [diagnostics](../herdr/README.md#capture-an-intermittent-observations-failure) optionally sets `RUST_LOG=gpui_shell::script=info`. Waystation sets none of these at runtime. | Launch environment on one machine. | Environment only. These select app/core profiles or logging before Waystation loads; a mod must not redirect them. |
| Shipped look, layout wiring, and rail | [Layout](../herdr/layouts/waystation.json#L210-L249) ships graphite, The Guide palette, and Source Sans 3; [chrome](../herdr/mods/waystation-chrome/main.js#L17-L22) uses IM FELL English SC and the approved A.5 mark. The [rail](../herdr/mods/waystation-creations/sidebar.js#L5-L9) folds at 160 px and uses 44 px, or 76 px on macOS. | Local design and native integration. | Keep these in the layout and mods. Preserve approved art and native platform geometry; leave custom layout edits and occupied slots alone rather than adding switches for wiring. |
| Activity grouping and ordering | [Activity mod](../herdr/mods/waystation-activity/activity.js): Ready for you shows blocked before unread completions; Possibilities shows working agents and pinned idle rows. Herdr owns acknowledgement. | Local presentation of live Herdr state. | Keep grouping in the mod, not in service settings. It defines what the headings mean; fold state is already a separate preference. |
| Mod read and display behavior | Observations and Wick previews poll every 30 s while active ([Observations](../herdr/mods/waystation-creations/observation-sidebar.js), [Wick](../herdr/mods/waystation-creations/wick-sidebar.js)). [Observations overview](../src/issue-store.mjs) returns at most eight rows; [Wick](../herdr/README.md#what-this-slice-does) shows one saved preview per project. [Creations](../herdr/mods/waystation-creations/linked-projects.js) uses 2/4/8/16 s retry delays, 60 s re-identification, 30 s icon refresh, and batches of four discoveries or six icons. | Local client behavior; the overview limit is a shared contract. | Keep polling, retry, request deadlines, batching, and preview limits in code. They bound load and preserve compatible payloads; they are not user preferences. |
| Machine support and fallback | The [Creations adapter](../herdr/mods/waystation-creations/creation-cli.js#L27-L33) enables service routing on Linux and Windows; native Windows acceptance remains outstanding. [Remote checkout inspection](../herdr/README.md#remember-and-reopen-checkouts) needs `node`, `git`, and `hc` on the target and verifies its machine and repository before reopening. Windows comparison normalizes drive-letter case, separators, and trailing separators, not directory case. | Platform capabilities and verified machine data. | Keep native paths, tool discovery, and platform/identity checks fixed. A failed route or HTTPS request must not fall back to a different checkout, Unix socket, or direct store. |

The [Herdr adapter](../bin/waystation-herdr.mjs) constructs its HTTPS
configuration from the request; it does not inherit Waystation transport or
project variables. Outside Herdr, [CLI/OpenCode client configuration](../src/service-client.mjs#L20-L81)
still uses `WAYSTATION_URL` and optional `WAYSTATION_PROJECT`, or plugin
`serviceUrl` and `project` (plugin options override the corresponding
environment defaults). Those clients have no built-in origin or pin;
OpenCode can resolve an unpinned project by repository. HTTPS clients reject
`WAYSTATION_SOCKET` and plugin `serviceSocket`. Leave `WAYSTATION_MODE` unset
for HTTPS clients, or use `service`; `local` is rejected for HTTPS.
`WAYSTATION_MODE=service` also blocks authority-local administration. The
obsolete Herdr props `creationCli`, `creationStore`, `observationService`, and
`wickSocket` are [replaced on upgrade](../herdr/README.md#configure-the-waystation-service),
not aliases to restore.

A URL switch drops old-authority data and ignores late replies; a failed
connection does not retry the layout default. The preference survives restart
and is not a managed file on upgrade. The
[remote updater](herdr-remote-upgrades.md#plan-approve-and-apply) nevertheless
binds the presence and contents of that file to its approval and health probes.

## Current: shared Waystation service

The [daemon launcher](../bin/waystation-service.mjs) reads bootstrap,
security settings, and generation flags at startup. The recommendations worker
resolves the saved model for each new run. Feature flags are off when absent and
must be exactly `1` when set. The installer manages `WAYSTATION_STORE`,
`WAYSTATION_SOCKET`, `WAYSTATION_INGRESS`, and an optional
`WAYSTATION_MAGAZINE_SOCKET` in the [service unit](waystation-installer.md).
Test hooks are not settings. Node's optional `NODE_DEBUG=waystation` enables service diagnostics
via [`debuglog`](../src/service-socket.mjs); keep diagnostic toggles in the
launch environment rather than exposing them through the service.

| Setting | Current source and default | Scope | Recommended home |
| --- | --- | --- | --- |
| `WAYSTATION_STORE` | [Launcher and store validation](../src/work-query.mjs#L22-L26); required absolute path to an initialized store, no default. The installer does not initialize or replace it. | Service authority and its data on this host. | Operator-managed bootstrap environment. Changing it selects an authority and can strand data or locks; do not let a remote settings editor switch it. |
| `WAYSTATION_SOCKET` | [Private Unix socket](../src/service-socket.mjs); required normalized absolute path, no default. Parent must be private and service-owned (pilot uses `0700`); socket is `0600`. | Service host and ingress target; not a desktop transport. | Operator-managed bootstrap environment. Keep owner and path checks fixed; moving a live listener requires an ingress change. |
| `WAYSTATION_INGRESS`, Serve port/mapping/certificate, tailnet access | The launcher requires `local` or `tailscale` and has no default. The [service installer](waystation-installer.md#the-install-sequence) defaults to `local` unless overridden by `WAYSTATION_INGRESS` or `--ingress`; a client-only install configures no ingress. Both service roles use the same private socket. The [pilot](waystation-service-pilot.md#safety-boundary) leaves reachability to effective Tailscale Serve and tailnet policy; its example port is not a default. | Deployment role and external host/tailnet policy. | Daemon environment for the role; operator-managed ingress and tailnet policy for access. Never Serve a `local` target. An HTTPS client URL creates neither a listener nor a policy. |
| `WAYSTATION_TAILSCALE_LOGIN`, `WAYSTATION_TAILSCALE_DEVICES` | [Launcher](../bin/waystation-service.mjs#L42-L44) rejects them even if empty. | Obsolete daemon allowlist inputs, not current access controls. | No home. Remove from upgraded units only after checking effective tailnet access; do not reintroduce them in Settings. |
| `WAYSTATION_APPLICATION_WRITE`, `WAYSTATION_OBSERVATION_WRITE` | [Daemon gates](../bin/waystation-service.mjs#L49-L59); independent, both off. The former gates Wick model edits, issue mutations including claims, new Creations history, and protected knowledge operations. The latter gates Observation creation and updates, including promotion/closure. | Shared mutation capability, not caller authentication. Every reachable client can change the Wick model when application writes are enabled. | Operator-managed environment, not self-service toggles. Keep the [Observation reader-first rollout](../README.md#observation-reader-rollout) and [protected host authentication](waystation-protected-knowledge.md#configure-the-host-and-daemon) separate from these gates. |
| `WAYSTATION_KNOWLEDGE_HOSTS_FILE` and OpenCode `knowledgeHostFile` | [Protected knowledge configuration](waystation-protected-knowledge.md#configure-the-host-and-daemon); unset by default. Daemon reads an absolute owner-private digest-map path. OpenCode separately loads an owner-private, origin-bound host credential on a supported POSIX host. | Authority and trusted OpenCode host, not Herdr users. | Operator-managed environment pointer, private files, and OpenCode host options. Do not expose credential material or treat this separate host identity as a general settings role. |
| `WAYSTATION_SELECTION` | [Pilot](waystation-service-pilot.md#optional-session-selection-rehearsal) requires `1` at both ends; OpenCode TUI also needs process `WAYSTATION_URL` and `WAYSTATION_PROJECT`. Off by default; [service registry](../src/service-socket.mjs) holds up to 512 entries with a 30 s TTL. | Advisory, in-memory terminal selection, readable and writable by admitted peers when enabled. | Keep the opt-in in the daemon and reporting TUI environments. It requires a separate reachability/privacy decision and is not authority to claim or edit anything. Keep registry caps fixed. |
| `WAYSTATION_WICK` | [Launcher](../bin/waystation-service.mjs); off by default. Set to `1` to start periodic per-project recommendations. | Shared recommendation enablement and cost. | Keep as an operator opt-in. Saving a model does not enable recommendations or start a run. |
| Wick model, `WAYSTATION_WICK_MODEL` | The [saved setting](../src/settings-store.mjs) takes precedence over the environment value, then the [built-in default](../src/wick-model.mjs) `openai/gpt-6.2-sol#medium`. Format: `provider/model[#variant]`, up to 256 characters. | One value per store for What's next?, not per project or client. Future recommendation runs use it; active runs and saved output are unchanged by a save. Magazine commissions use their own model approval. | Persist on the service in `.<store-name>.wick/.settings.json`, beside the store and outside its Git data. Keep the environment value as a fallback; use [shared settings](../README.md#shared-wick-model) to read or save. |
| `WAYSTATION_MAGAZINE_SOCKET` | Optional owner-only Unix socket for [local Magazine publishing](waystation-installer.md#optional-local-magazine-publishing), separate from the service socket. | Local to the authority, not a desktop transport or spending grant. | Set on the daemon host and in the operator CLI environment. Never forward through HTTPS ingress. |
| `WAYSTATION_MAGAZINE_DIRECTORY` and `magazineDirectory` | [Commissioned Magazine](../README.md#commissioned-magazine) requires a dedicated canonical absolute path outside Git and Mercurial checkouts. The authority's `magazineDirectory` and the OpenCode plugin option must agree. | Authority and guarded OpenCode host; not required for manual publication. | Configure only for the neutral workspace. Setting the directory alone does not authorize inference. |
| Wick execution and guard budgets | [Periodic worker](../src/wick-worker.mjs#L14-L36): 15 s reconciliation interval, 5 min run timeout, 64 KiB answer cap. [Magazine commissions](../README.md#commissioned-magazine) use explicit authority approvals with deadline, assignment, time, and cost bounds. | Daemon and trusted OpenCode host; not desktop controls. | Keep these limits out of client settings. Changing the recommendation model must not weaken guard verification, tool scope, or cleanup. |
| Service transport and capacity limits | The [daemon](../src/service-socket.mjs) uses a 16 KiB default request body cap with operation-specific exceptions, and a 1 MiB client response budget. Read workers use four active workers per pool, a 12-slot pending foreground queue, and a 4.5 s deadline; the [HTTPS client](../src/service-client.mjs) uses a 5 s default timeout. Verified TLS is required. | Compatible transport and bounded work across clients and the authority. | Keep fixed in code rather than offering app knobs. Change coupled budgets and timeouts together if measured needs justify it; do not add insecure TLS or socket fallbacks. |

The [settings routes](../src/service-socket.mjs) return the effective `wickModel`
and `canWrite` to reachable clients. `canWrite` reflects the application-write
gate, not a user role. There is no separate model administrator, project-pin
check, or credential. [Herdr's **Save model**](../herdr/README.md#change-the-shared-wick-model)
targets the active service without saving a local URL draft. The service uses
the existing shared OpenCode provider connection and keeps its runtime model,
variant, and isolation checks.
