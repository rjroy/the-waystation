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

Install Wick Daily through the [standalone Waystation installer](../docs/waystation-installer.md),
with the `--wick-daily` flag. One release supplies the Waystation daemon,
OpenCode plugin, Herdr layout and mods, and Wick Daily. The same run
registers the Wick Daily units beside `waystation-service.service` and
installs the reader in the managed Herdr profile. The units use
`app/wick-daily/` in the installed release. Do not install a separate Wick
package, link the units by hand, or copy the reader from another deployment.
The install does not generate an issue or enable the timer. After
verification, [scheduling the timer](../docs/waystation-installer.md#schedule-wick-daily)
is a separate, explicit act with consent to daily publication.

On the Linux service host, prepare these inputs as the Waystation service
owner, without `sudo`. Keep them outside the staged release and out of source
control.

1. Provision the browser runtime. Install mise for the service user and put
   `node@26.14.0` and `npm:playwright@1.64.1` in the standard mise paths:

   ```sh
   mise install node@26.14.0
   mise exec node@26.14.0 -- mise install npm:playwright@1.64.1
   ```

   Wick uses the publisher's Node and Playwright installation under
   `~/.local/share/mise/installs/`. Keep Playwright and `playwright-core`
   in mise's npm layout under `npm-playwright/1.64.1/node_modules/`.
   Provide `/usr/bin/chromium`, `/usr/bin/bwrap` (bubblewrap), Git, util-linux
   `flock`, and a current Codex CLI on the unit's `PATH` (`/usr/bin:/bin`).
   The user session must support the standard Codex sandbox, unprivileged
   bubblewrap namespaces, and Chromium's own sandbox inside the preview.
   The optional Herdr reader needs `/usr/bin/xdg-open`.

   Use the service user's normal Codex configuration with a model that
   supports Codex's native image generation. Wick selects the OpenAI provider.
   If not signed in, run `codex login` as that user and choose ChatGPT,
   not an API key. Preflight runs `codex login status` before reserving a
   date. Wick forces ChatGPT login and drops `OPENAI_API_KEY` and
   `CODEX_API_KEY` from the Codex environment. Do not copy or print credentials.

2. Create the private state and library paths, or restore them from a private backup:

   ```sh
   state="$HOME/.local/state/wick-daily"
   library="$HOME/.local/share/wick"
   install -d -m 0700 "$state" "$state/workspace" "$library" "$library/editions"
   ```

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

3. Install the owner-approved policy at
   `~/.local/state/wick-daily/sources.json` (mode `0600`). The JSON contains
   `project` (a registered slug, or `null` for portfolio scope) and `sources`
   (1 to 64 windows). Each window has a checkout-relative `path` and inclusive
   `startLine` and `endLine`; for portfolio scope, include the registered
   `project` on each window. Only the named windows are read, up to 100 lines
   per window and 96 KiB of serialized evidence per assignment. Review the
   ranges and their future contents for disclosure to ChatGPT before approving
   them. Back up the policy privately, never in source control.

   The managed service uses the same private store as the daemon. When
   restoring onto a different host, check that its registered projects still
   resolve to the intended checkouts before using the restored policy.

Use the installer's [install and verify steps](../docs/waystation-installer.md#the-install-sequence)
to install the units. Keep the timer disabled through verification.
Do not edit managed units or add timer drop-ins; the installer treats those
as deployment conflicts. The Herdr reader
opens files on the host with the local library; it does not serve the archive
to other hosts.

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

## Authorized first run and schedule

Verify the Waystation deployment through the installer first. Check the
managed units with `systemctl --user cat wick-daily.service wick-daily.timer`.
Confirm the source policy and the paid-usage settings before authorizing a
run. The editor's `--check` mode checks inputs and normal ChatGPT login on a date
later than the archive head, if any. It skips the post-boot grace wait and
does not reserve a date, test the browser, generate an issue, or publish.

If you want a supervised trial before scheduling, get explicit authorization
to generate **and publish** on an unused Pacific date later than the archive
head, if any. Starting the service may publish immediately after validation;
it is not draft-only. A manual service start within the first ten minutes
after host boot also waits only for the remaining boot grace, with the
journal reporting `stage=boot_grace` while waiting.
Check the journal for `published issue.html`, not just a zero exit status.
Review the work and source references privately, confirm the agent inspected
the actual draft, and open the resulting issue offline with art intact. If you
installed the Herdr reader, verify **Read latest** and **Archive**, including
any preserved editions. Rehearse recovery from saved work without restarting
generation.

```sh
systemctl --user start wick-daily.service
journalctl --user -u wick-daily.service -n 50
readlink "$HOME/.local/share/wick/latest.html"
```

After reviewing verification and separately approving daily publication, enable
the timer from the deployment host. The timer can catch up immediately, so
consent must cover possible publication now as well as future runs.

```sh
systemctl --user enable --now wick-daily.timer
systemctl --user list-timers --all wick-daily.timer
```

There is no prompt. When the timer is enabled and waiting, `list-timers`
reports the future run from systemd. When it is cleanly disabled, the timer
is absent from the list. If a catch-up run is active,
scheduling or verification can report an error even though the timer is
enabled. Check the journal and verify again after the run finishes instead
of retrying scheduling. Use the journal to confirm any resulting publication.

## Pause for maintenance

The timer runs at **05:00 Pacific** (`America/Los_Angeles`, including
daylight saving). `Persistent=true` can trigger a catch-up immediately when
the user manager or timer comes back. A catch-up uses today's Pacific date, not a
backfill of missed editions. An existing date reservation prevents another
assignment. Before installing a new release, rolling back, or doing
other maintenance that changes the managed deployment, disable and stop the
timer and inspect both units. There is no installer command to pause it.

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
timer must show `disabled` and the service `static`. The installer also
rejects stray persistent or runtime enablement and foreign dependencies that
could start either unit. If the service is
`failed`, inspect its journal before clearing the failure with
`systemctl --user reset-failed wick-daily.service`. Leave the timer disabled
until maintenance is complete and scheduling is approved again. A normal
install of the same release does not require pausing
a timer that is enabled and waiting for its next run.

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
before an authorized start. If the date was already reserved, continue
manually from saved drafts and art only with authorization, recheck evidence
and the rendered issue, and do not copy a draft over `latest.html` to bypass
publication checks.
