# Daily Wick

Daily Wick produces an illustrated HTML magazine. In Herdr, open the palette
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

The launcher supplies only approved source excerpts and read-only past issues.
Codex shell tools can write in the dated workspace but have no network access
and cannot browse projects, the Waystation store, or unrelated home files.
There is no web research, plugin, or subagent access. The required preview
server enables and approves only six tools, individually: navigate, resize,
take a screenshot, snapshot the page, press a key, and close. The launcher
mounts the `preview` wrapper, its config, and pinned Node read-only. The wrapper
runs sandboxed Chromium in a separate network namespace, with JavaScript
disabled and the workspace mounted read-only at `file:///issue/`.
The wrapper needs no X11, Wayland, or KVM display. It applies a process-local
timer fix to pinned Playwright MCP 1.64.1: plain Enter waits using a Node timer
because the page-side timer cannot run with draft JavaScript disabled.
When updating Playwright, review the fix and rerun the headless preview test.

Publication requires a normal Codex exit, a final report of exactly `READY`
(ignoring surrounding whitespace), and the inspected `issue.html`. `HOLD`,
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
It uses `gpt-6.2-sol` with the existing ChatGPT subscription only: no API key,
paid fallback, or automatic retry. The assignment permits at most four native
illustration attempts, counting failures, and forbids sending private excerpts
to the illustration tool. This is an instruction to the agent, not a meter
on Codex's internal requests. The owner must confirm paid usage and credit
overages are off; login status cannot verify billing.

## Optional Linux setup

Use these steps only for an authorized rollout on a Linux host with a systemd
user manager. Run as the service owner without `sudo`. You do not need a
dotfiles checkout or a source checkout to install Daily Wick. The
`waystation-service.service` user unit must already be active with an
initialized store and registered source projects. Daily Wick does not start
Waystation, start generation, or enable the timer during setup.

If replacing an older install, inspect its units and drop-ins, pause its
schedule, and let any active run finish or stop it deliberately. Keep the old
reader and recovery files until the offline archive works. Do not leave two
production paths active.

1. Provision the pinned tools. Install mise for your user and put
   `node@26.14.0` and `npm:playwright@1.64.1` in the standard mise paths:

   ```sh
   mise install node@26.14.0
   mise exec node@26.14.0 -- mise install npm:playwright@1.64.1
   node="$HOME/.local/share/mise/installs/node/26.14.0/bin/node"
   ```

   The launcher and wrapper use `~/.local/share/mise/installs/` regardless
   of `PATH`. Keep Playwright and `playwright-core` in mise's npm layout
   under `npm-playwright/1.64.1/node_modules/`. Provide `/usr/bin/codex`
   (CLI `0.178.0`), `/usr/bin/bwrap`, `/usr/bin/chromium`, Git, and
   util-linux `flock`. The optional Herdr reader needs `/usr/bin/xdg-open`.
   The user session must allow unprivileged user and network namespaces and
   sandboxed Chromium.

   If the service user has not signed in, run `/usr/bin/codex login` as that
   user and choose ChatGPT sign-in, not an API key. Wick requires a canonical,
   owner-only, readable and writable `~/.codex/auth.json`. The launcher mounts
   just that file into a temporary Codex profile so the trusted CLI can
   refresh it. Agent shell tools are denied both the login mount and the
   Codex profile. Do not inspect, print, or copy the credentials. Preflight
   checks the ChatGPT login inside isolation.

2. Install a trusted `the-waystation` npm tarball that includes Daily Wick
   into its own versioned directory. Use the `.tgz` produced by `npm pack`
   from a reviewed Waystation source revision, not the daemon release
   `.tar.gz`. Verify the tarball against its trusted source before installing.
   Set `wick_tarball` to its absolute path and `release_id` to a new directory
   name containing the reviewed version, such as `1.2.0-reviewed`. npm
   resolves and installs production dependencies in this directory without
   running lifecycle scripts. It may need registry access.

   ```sh
   base="$HOME/.local/share/waystation"
   release="$base/wick-releases/${release_id:?set the reviewed release ID}"
   package_root="$release/node_modules/the-waystation"
   package_link="$base/wick-package"
   wick="$package_link/wick-daily"

   (
     set -eu
     install -d -m 0700 "$base/wick-releases"
     mkdir -m 0700 "$release"
     PATH="$(dirname "$node"):$PATH" npm install --prefix "$release" \
       --omit=dev --ignore-scripts --no-audit --no-fund \
       "${wick_tarball:?set the absolute path to the trusted npm tarball}"
     test -d "$package_root/docs"
     test -d "$package_root/src"
     test -x "$package_root/wick-daily/preview"
     ln -sT "$package_root" "$package_link"
   )
   ```

   The unit uses `%h/.local/share/waystation/wick-package`, where `%h` is
   the service user's home. Link to the package root, not to `wick-daily/`
   or to the version directory. Leave the package in its npm installation
   so it can find sibling dependencies. Keep this installation separate
   from daemon-managed releases so daemon upgrades cannot retire it.
   The final link command is for an absent target. Stop if setup reports an
   error. On upgrade, keep the old alias while staging the new version:
   omit the final link command and switch the reviewed alias only after the
   old schedule is paused and no run is active. Keep the prior version until
   the new install is verified.

3. Create the private state and library paths:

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
   with their artwork intact.

4. Install the owner-approved policy at
   `~/.local/state/wick-daily/sources.json` (mode `0600`). The JSON contains
   `project` (a registered slug, or `null` for portfolio scope) and `sources`
   (1 to 64 windows). Each window has a checkout-relative `path` and inclusive
   `startLine` and `endLine`; for portfolio scope, include the registered
   `project` on each window. Only the named windows are read, up to 100 lines
   per window and 96 KiB of serialized evidence per assignment. Review the
   ranges and their future contents for disclosure to ChatGPT before approving
   them. Back up the policy privately, never in source control.

5. Link the user units and, if you use Herdr, install the reader mod. The
   link commands are for absent targets. On upgrade, review existing targets
   before replacing anything and skip links that are already correct. Leave
   the timer disabled.

   ```sh
   units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
   mkdir -p "$units"
   ln -sT "$wick/wick-daily.service" "$units/wick-daily.service"
   ln -sT "$wick/wick-daily.timer" "$units/wick-daily.timer"
   systemctl --user daemon-reload
   systemctl --user is-active waystation-service.service
   systemctl --user cat wick-daily.service wick-daily.timer
   ```

   For the optional reader, install into the profile of the Herdr instance
   on the host with the local library. This does not make the archive
   available to another host.

   ```sh
   mod="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}/mods/wick-reader"
   mkdir -p "$mod"
   install -m 0644 "$wick/wick-reader/main.js" "$wick/wick-reader/mod.json" "$mod/"
   ```

6. Check the configured paths before preflight. The supplied unit uses
   `~/.local/share/waystation/checkout/data` for `WAYSTATION_STORE` and
   `~/.local/share/waystation/wick-neutral` for
   `WAYSTATION_MAGAZINE_DIRECTORY`. The latter is an evidence exclusion
   path, not the HTML library. Keep it outside registered source checkouts.
   If the authority uses a different store, or you need a different exclusion
   path, use `systemctl --user edit wick-daily.service` and set the relevant
   absolute paths under `[Service]`, for example:

   ```ini
   [Service]
   Environment="WAYSTATION_STORE=/absolute/path/to/authority/data"
   Environment="WAYSTATION_MAGAZINE_DIRECTORY=/absolute/path/to/excluded-directory"
   ```

   State, library, Codex login, and mise paths still resolve under the
   service user's home. The store and exclusion overrides do not move them.

7. Run preflight before spending the day's attempt. `--check` checks inputs
   and the isolated login without reserving a date, assigning an editor, or
   publishing. It is not a live browser or generation test. If the archive
   already has an issue, preflight needs a Pacific date later than that issue.
   Set the shell variables below to the same paths used by the effective unit.

   ```sh
   store="$HOME/.local/share/waystation/checkout/data"
   exclusion="$HOME/.local/share/waystation/wick-neutral"
   systemd-run --user --wait --collect --pipe \
     -p RuntimeDirectory=wick-daily-check -p RuntimeDirectoryMode=0700 \
     --setenv="HOME=$HOME" --setenv=PATH=/usr/bin:/bin \
     --setenv="WAYSTATION_STORE=$store" \
     --setenv="WAYSTATION_MAGAZINE_DIRECTORY=$exclusion" \
     "$node" "$wick/editor.mjs" --check
   ```

### Source fixture tests

The tests run from the **Waystation source checkout**, not the installed
package. They need npm, tar, and writable `/tmp/opencode`. The browser opt-in
enables the preview and publisher tests with the pinned browser tools.

```sh
node="$HOME/.local/share/mise/installs/node/26.14.0/bin/node"
WICK_DAILY_BROWSER=1 "$node" --test tests/wick-daily*.test.mjs
```

The headless preview uses synthetic local HTML without `DISPLAY` or
`WAYLAND_DISPLAY`. The tests exercise keyboard navigation and verify that
draft scripts do not run, both standalone and inside the editor's outer
sandbox. The publisher test verifies that an empty archive can accept its
first synthetic issue. No fixture calls Codex or publishes to the live library.

## Authorized first run and schedule

With explicit authorization to generate **and publish**, supervise one real
run on an unused Pacific date later than the archive head, if any. Starting
the service may publish immediately after validation; it is not draft-only.
Check the journal for `published issue.html`, not just a zero exit status.
Review the work and source references privately, confirm the agent inspected
the actual draft, and open the resulting issue offline with art intact. If you
installed the Herdr reader, verify **Read latest** and **Archive**, including
any preserved editions. Rehearse recovery from saved work without restarting
generation.

```sh
systemctl --user start wick-daily.service
journalctl --user -u wick-daily.service -n 50
readlink "$library/latest.html"
```

Enable the timer only after successful verification and separate schedule
approval:

```sh
systemctl --user enable --now wick-daily.timer
systemctl --user list-timers --all wick-daily.timer
```

## Schedule, logs, and recovery

By default the timer runs at **05:00 Pacific** (`America/Los_Angeles`, including
daylight saving). `Persistent=true` can trigger a catch-up immediately when
the user manager or timer comes back. A catch-up uses today's Pacific date, not a
backfill of missed editions. An existing date reservation prevents another
assignment. To pause, run `systemctl --user disable --now wick-daily.timer`.
This does not stop an active editor; if needed, stop `wick-daily.service`
separately. To remove Daily Wick, pause it, remove only its own unit links and
Herdr mod, and reload the user manager. Keep private data and Waystation
intact.

To change the time, keep the timer disabled and use
`systemctl --user edit wick-daily.timer`. Clear the inherited trigger before
adding the new one so the timer does not run twice. For example:

```ini
[Timer]
OnCalendar=
OnCalendar=*-*-* 07:30:00 America/Los_Angeles
```

Use `systemd-analyze calendar '*-*-* 07:30:00 America/Los_Angeles'` to check
the expression without starting the timer. Add `Persistent=false` under
`[Timer]` if you want to skip catch-up after downtime. The override changes
the trigger, not the Pacific edition date. Enabling the timer still requires
schedule approval.

For a hold, failure, or interruption, start with the user journal command
above. Any last good edition stays available. After reservation,
`~/.local/state/wick-daily/workspace/YYYY-MM-DD/` is the recovery location:
`editor.log` records stages and outcomes; `agent-report.txt`, when present,
holds the agent's final response. Look for the editor's checks or reasons for
holding in its private notes, not in the status word. Drafts, artwork (including
`generated_images/`), `approved-evidence.json`, and any candidate stay there.
Treat all of it as private, including backups; keep directories owner-only
(`0700`) and private files at `0600`. Do not paste source excerpts, credentials,
or the agent report into shared logs.

Never delete `~/.local/state/wick-daily/YYYY-MM-DD.attempt` to retry. There is
no automatic resume or standalone publisher command. Fix preflight failures
before an authorized start. If the date was already reserved, continue
manually from saved drafts and art only with authorization, recheck evidence
and the rendered issue, and do not copy a draft over `latest.html` to bypass
publication checks.
