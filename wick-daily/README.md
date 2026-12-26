# Wick Daily

Wick Daily is The Waystation's scheduled illustrated HTML magazine. In Herdr, open the palette
and choose **Wick: Read magazine**. **Read latest** opens the current issue in
your default browser; **Archive** opens the local editions folder. You can also
open `~/.local/share/wick/latest.html` or any dated HTML file under
`~/.local/share/wick/editions/` directly. Reading a saved issue works offline,
without Waystation. Reopen or reload it to see a new issue.

## How it works

`editor.mjs` gives one Codex agent the whole job: report, write, illustrate,
design, and inspect an issue at wide and narrow widths. The
[editorial brief](../docs/wick-editorial-brief.md) holds the standing reader
preferences, and the [editor assignment](../docs/wick-editor-assignment.md)
describes the job. The scheduled run's narrower limits take precedence. To
change the brief, review the change in source and stage the updated package.

The launcher supplies approved source excerpts and paths to prior issues.
It runs `codex exec` unattended with Codex's built-in `workspace-write`
sandbox and the service user's normal home, configuration, and ChatGPT
login. This requires trusting an ordinary unattended Codex session: local
reads can include other files the service user can read. The assignment
limits reporting to the supplied evidence and prior issues and forbids web
research, plugins, and subagents. Those limits are not an OS read boundary;
review the user's Codex configuration and enabled integrations before
running Wick.

The editor uses the standard Playwright MCP over stdio to navigate, resize,
take screenshots, snapshot the page, and close the browser. It opens the
actual draft's `file:` URL in headless Chromium with an isolated browser
profile, offline mode, and JavaScript disabled. Playwright needs unrestricted
file access to open the draft. Only the preview process runs inside
bubblewrap, with a separate network namespace and disposable home and temp
storage. It can still read local files outside the workspace, but the
workspace is its only writable host directory.
The editor must inspect the inline screenshots at both widths before handing
off the issue.

Publication requires a normal Codex exit, a fresh private `agent-report.txt`
from `--output-last-message` containing exactly `READY` (ignoring surrounding
whitespace), and the inspected `issue.html`. CLI output is not a handoff. `HOLD`,
`BLOCKED`, a missing or ambiguous report, or a missing candidate never
publishes. The launcher rechecks the date, approval, evidence, and continuity.
`publish.mjs` independently checks the static UTF-8 HTML offline. It requires
readable text, visible embedded raster art, and exactly one Content Security
Policy meta tag directly in the head before any CSS or body content:

```html
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
```

After validation, the publisher installs the dated file without overwriting
an edition and switches `latest.html` atomically. The agent does not publish.

There is at most one assignment per Pacific day and a 60-minute Codex limit.
Before reserving an unused date, the launcher applies a fixed 10-minute
(600-second) post-boot grace based only on local host uptime: if the host has
been up for less than 10 minutes, it waits only the remaining time, once,
before collecting editorial inputs and reserving the date. An existing
reservation skips the grace, and `--check` mode does not wait. This local
uptime-based delay is a mitigation for immediate post-reboot startup races,
but it is not an Internet or provider availability check or guarantee. If
Codex then starts and fails, the one-attempt-per-day recovery behavior
remains: the reserved date is not automatically retried,
and saved work is preserved for manual recovery. After preflight, the
launcher rechecks the Pacific date before reserving it.

It uses the existing ChatGPT subscription only: no API key, paid fallback,
or automatic retry of the assignment. Wick does not pin the model. The editor
must attempt the cover with Codex's native image generation tool before making any
narrative illustration attempts. Use native generation for narrative art and
reserve programmatic drawing for charts and diagrams, not replacement art. If
native generation is unavailable or the cover attempt yields no usable art,
the editor reports `BLOCKED` and records why in private workspace notes. If
an optional narrative illustration fails, the editor notes the failure and
omits that illustration.

The assignment permits at most four individual native illustration attempts
in total, counting failures. Do not retry an attempt or pass source excerpts
or private details to the illustration tool. The cap is an instruction to
the agent, not a meter on Codex's internal requests. The owner must confirm
paid usage and credit overages are off; login status cannot verify billing.

## Prepare the host and private inputs

Wick Daily is part of every [Waystation service install](../docs/waystation-installer.md),
not a separate package. The installer updates its units and host-local
Herdr reader and creates the private state and library directories without
replacing saved data. A client-only install does not set up generation or
install this reader. The reader opens files on the service host; it does
not serve the archive to other hosts.

On the Linux service host, prepare these inputs as the Waystation service
owner, without `sudo`. Keep them outside the staged release and out of source
control. On a fresh host, first stage the installer with `--no-start` and
[initialize the store and register the source checkouts](../docs/waystation-installer.md#initialize-a-fresh-store).
Staging creates the directories and installs the units without activating
the timer or provisioning the Wick runtime.

1. Make mise available to the service user if the Wick runtime is missing.
   Normal activation uses mise to install missing `node@26.14.0` and
   `npm:playwright@1.64.1` under `~/.local/share/mise/installs/`.
   Keep Playwright and `playwright-core` in mise's npm layout under
   `npm-playwright/1.64.1/node_modules/`.
   Provide `/usr/bin/chromium`, `/usr/bin/bwrap` (bubblewrap), Git, util-linux
   `flock`, and a current Codex CLI on the unit's `PATH` (`/usr/bin:/bin`).
   The user session must support the standard Codex sandbox, unprivileged
   bubblewrap namespaces, and Chromium's own sandbox inside the preview.
   The host-local Herdr reader needs `/usr/bin/xdg-open`.

   Use the service user's normal Codex configuration with a model that
   supports Codex's native image generation. Wick selects the OpenAI provider.
   If not signed in, run `codex login` as that user and choose ChatGPT,
   not an API key. Preflight runs `codex login status` before reserving a
   date. Wick forces ChatGPT login and drops `OPENAI_API_KEY` and
   `CODEX_API_KEY` from the Codex environment. Do not copy or print credentials.

2. Use the installer-created `~/.local/state/wick-daily/` (with `workspace/`)
   and `~/.local/share/wick/` (with `editions/`). If recovering, restore
   private data before normal activation without overwriting newer files.
   The library and `editions/` must be canonical, writable, owner-private
   directories, not symlinks. Keep them outside registered source checkouts.
   A new library starts with a completely empty `editions/` and no
   `latest.html`. No seeded issue is required. If restoring an archive,
   `editions/` may contain only nonempty, owner-private `YYYY-MM-DD.html`
   regular files with no other hard links. `latest.html` must be an
   owner-controlled relative symlink to the newest edition
   (`editions/YYYY-MM-DD.html`). Check that the saved issues open offline
   with their artwork intact. Preserve existing `YYYY-MM-DD.attempt`
   reservations and private workspaces when restoring state.

3. Supply the owner-approved policy at
   `~/.local/state/wick-daily/sources.json` (mode `0600`). The JSON contains
   `project` (a registered slug, or `null` for portfolio scope) and `sources`
   (1 to 64 windows). Each window has a checkout-relative `path` and inclusive
   `startLine` and `endLine`; for portfolio scope, include the registered
   `project` on each window. Only the named windows are read, up to 100 lines
   per window and 96 KiB of serialized evidence per assignment. Review the
   ranges and their future contents for disclosure to ChatGPT before approving
   them. Back up the policy privately, never in source control. The installer
   does not invent a policy.

   The managed service uses the same private store as the daemon. When
   restoring onto a different host, check that its registered projects still
   resolve to the intended checkouts before using the restored policy.

Once the inputs are ready, run the normal installer without `--no-start`.
Do not edit managed units, add timer drop-ins, or enable the timer by hand.
If activation fails, fix the reported prerequisite and rerun the normal
installer.

### Source fixture tests

The tests run from the **Waystation source checkout**, not the installed
package. They need npm, tar, and writable `/tmp/opencode`. The browser opt-in
enables the preview and publisher tests with the pinned browser tools.

```sh
node="$HOME/.local/share/mise/installs/node/26.14.0/bin/node"
WICK_DAILY_BROWSER=1 "$node" --test tests/wick-daily*.test.mjs
```

The headless preview uses synthetic local HTML without `DISPLAY` or
`WAYLAND_DISPLAY`. It verifies that standard Playwright MCP returns wide and
narrow screenshots, that draft scripts do not run, and that screenshot and
snapshot tools cannot write to a sibling directory. The publisher test
verifies that an empty archive can accept its first synthetic issue. No
fixture calls the real Codex CLI or publishes to the live library.

## Verify Wick Daily

On a normal service install, the installer runs `editor.mjs --check` in the
Wick Daily service environment and starts the timer after the Waystation
service is healthy and preflight passes. `--check` checks the inputs and
ChatGPT login; it skips the post-boot grace and does not reserve a date,
test the browser, generate an issue, or publish. The persistent timer runs
at **05:00 Pacific** and can catch up and publish immediately on activation.

```sh
systemctl --user cat wick-daily.service wick-daily.timer
systemctl --user is-enabled wick-daily.timer
systemctl --user is-active wick-daily.timer
systemctl --user list-timers --all wick-daily.timer
journalctl --user -u wick-daily.service -n 50
readlink "$HOME/.local/share/wick/latest.html"
```

An enabled, active timer is not proof of publication. If a catch-up is
running, check the journal and let it finish rather than starting another
run. Check for `published issue.html`, open the resulting issue offline with
its art intact, and verify **Read latest** and **Archive** in the service
host's Herdr profile. Before the first successful edition, `latest.html`
does not exist.

## Pause for maintenance

The timer runs at **05:00 Pacific** (`America/Los_Angeles`, including
daylight saving). `Persistent=true` can trigger a catch-up immediately when
the user manager or timer comes back. A catch-up uses today's Pacific date, not a
backfill of missed editions. An existing date reservation prevents another
assignment. A normal upgrade does not require pausing an enabled timer.
Before a manual rollback or maintenance that requires Wick Daily not to run,
disable and stop the timer and inspect both units. `--no-start` is for
staging, not pausing an existing timer.

```sh
systemctl --user disable --now wick-daily.timer
systemctl --user show --all \
  --property=ActiveState,SubState,UnitFileState,Job,NeedDaemonReload,DropInPaths \
  wick-daily.service wick-daily.timer
```

Disabling the timer does not stop an active editor. Wait for it to finish,
or stop `wick-daily.service` deliberately and keep its private workspace and
reservation. Before continuing, both units must show `inactive` and `dead`
with no queued job, no pending daemon reload, and no drop-ins. The installed
timer must show `disabled` and the service `static`. Check for stray
persistent or runtime enablement and dependencies that could start either
unit. If the service is
`failed`, inspect its journal before clearing the failure with
`systemctl --user reset-failed wick-daily.service`. When maintenance is
complete and the inputs are ready, rerun the normal installer to restore
the schedule.

## Logs and recovery

For a hold, failure, or interruption, start with the user journal command
above. Any last good edition stays available. After reservation,
`~/.local/state/wick-daily/workspace/YYYY-MM-DD/` is the recovery location:
`editor.log` records stages and outcomes; `agent-report.txt`, when present,
holds the agent's final response. Look for the editor's checks or reasons for
holding or blocking in its private notes, not in the status word. Drafts,
artwork (including `generated_images/`), `approved-evidence.json`, and any
candidate stay there.
Treat all of it as private, including backups; keep directories owner-only
(`0700`) and private files at `0600`. Do not paste source excerpts, credentials,
or the agent report into shared logs.

Never delete `~/.local/state/wick-daily/YYYY-MM-DD.attempt` to retry. There is
no automatic resume or standalone publisher command. Fix preflight failures
and rerun the normal installer. If the date was already reserved, continue
manually from saved drafts and art only with authorization, recheck evidence
and the rendered issue, and do not copy a draft over `latest.html` to bypass
publication checks.
