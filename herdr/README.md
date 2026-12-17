# The Waystation: Herdr sidebar (Slice 1)

The Waystation has a reversible Herdr layout named `waystation`. Its
`waystation-chrome` mod draws the approved A.5 mark and brand header, and
`waystation-activity` replaces the generic Agents list in this layout. See the
[design brief](../.lore/work/notes/the-waystation-design.md).

## What this slice does

- **Ready for you** lists blocked agents before unread completions. **Possibilities**
  lists working agents. Rows lead with the terminal title and open the exact
  pane or peek at a pane-less helper. A helper's error counts as blocked,
  but its raw `done` is not an unread completion. Herdr owns acknowledgement.
  Each section remembers its own collapsed state for the layout. Its count
  stays visible, and folding the rows does not resize the sidebar split.
- **Creations** keeps native Spaces and their controls. Clients using the same
  Waystation service share workspace history for registered repositories.
  A Space’s starting folder stays in the list after the last matching Space
  closes.
- **Observations** is a dedicated section below Possibilities with its own `+`
  capture action, which works even when its heading is folded. It shows at
  most eight notes in the configured scope; clicking a preview opens the full
  note. Use **Browse all** when more notes are available. Capture uses the
  configured project if pinned. Otherwise, it uses the focused terminal’s
  current working directory to suggest a project if the repository can be
  verified. If not, it asks you to choose a registered project.
  These actions do not start an agent. There is no Paused group.
- **What’s next?** is a collapsible section below Observations. It shows one
  preview per project with a saved Wick answer. Open a preview to read the
  full answer. Opening the section or a preview does not ask Wick to run again.
  Without a configured Waystation service, the section starts folded. If it
  becomes unavailable while open, you can still fold it without making a Wick
  request.
- The **Wick Dashboard** icon beside **What’s next?** opens Wick's dated briefing in a
  native tab next to your terminals. It is separate from the per-project
  recommendation previews.
- Search, tabs, terminal panes, ordinary shells, and settings stay in place.
  Native agent shortcuts follow the displayed order. The folded rail still
  opens idle pane agents and lets you unpin pinned rows. These controls need
  no Waystation service, telemetry, or separate activity store.

The divider between **Creations** and activity adjusts their relative share of
the available height. Drag the divider above **Observations** or **What’s next?**
to resize just that section against the space above it. Click the section
heading or activate it with the keyboard to fold it to the header, freeing
room above it. Reopening restores that layout's last usable expanded height.
Dragging almost shut folds the section rather than leaving a clipped row.
The headings stay reachable in the folded rail, and capture, row, and pin
actions are separate from folding.

## Customizing Creations

`herdr/mods/waystation-creations/` is The Waystation profile's own copy of
Herdr-app 0.1.21's shipped `sheet-side` sidebar mod. This is an editable copy,
not a label override in settings. The profile can change how Creations looks
and behaves without affecting Herdr's `main` or editing shipped mods. Native
Space operations are unchanged. Herdr stores preferences per mod and its
inputs, so Creations starts with separate machine-row fold and reconnect
preferences rather than inheriting them from the stock sidebar.

In the expanded sidebar, **Open** lists live Spaces above **Closed**, which
lists remembered folders without a matching Space on that machine. Each
section groups rows by system, with **This computer** first and named remote
systems after it. A project can be open on one machine and closed on another.
Unavailable systems are labeled in **Closed**. The folded rail keeps the
same order in a compact view, with system icons and tooltips. Each **Closed**
system heading folds and remembers its rows independently of **Open**,
including in the rail.

With letter marks enabled, open rows keep their native Space colors and
letters even when the row shows a project name. A closed row shows the last
known native mark for that folder, saved in the sidebar's local preferences.
If no mark was observed, it uses the project initial. Reopening creates a
Space with Herdr's normal appearance; the remembered mark identifies the
closed row but does not set the new Space's color or letter.

Herdr replaces its shipped mods on upgrade or startup but does not update
this copy. To rebase it onto a newer Herdr version, compare against that
version's shipped `sheet-side`, port the upstream changes you need while
retaining the Creations label and profile-specific routing, then check the
result against the installed API declarations and validate it in the
sandbox. Record the new source version with the copy. Keep the layout and
its matching mods together when rolling back to an earlier revision; use
[Revert](#revert) to return to stock Herdr.

### Configure the Waystation service

Creations, Observations, What’s next?, and Wick Dashboard get their adapter,
default URL, and optional project pin from `waystationService` on the
installed layout’s `spaces` block. The checked-in layout does not supply
those values. Use the
[standalone installer](../docs/waystation-installer.md#describe-the-host)
where applicable. If configuring the installed layout yourself, use the
absolute path to the local Node executable as `command`. Set `args` to the
one absolute path to the packaged `bin/waystation-herdr.mjs` on that machine.
For example, on Linux:

```json
{
  "part": "spaces",
  "waystationService": {
    "command": "/usr/bin/node",
    "args": ["/absolute/path/to/release/app/bin/waystation-herdr.mjs"],
    "url": "https://waystation.example.ts.net",
    "project": "orchard"
  }
}
```

On Windows, use native paths such as `C:\\Program Files\\nodejs\\node.exe`
and `C:\\ProgramData\\Waystation\\bin\\waystation-herdr.mjs` in the JSON.
`url` is the default HTTPS origin; TLS is verified. Specify `project` to
limit the layout to one registered project, or omit it to use the registered
projects on that service. A pin filters the view; it does not control who can
read dashboard data. These settings do not provision ingress or grant write
access. The adapter runs locally and does not fall back to a Unix socket or
direct store access. Without valid service settings, native Spaces still
work. Separate native Windows acceptance is still outstanding.

For an existing profile, replace `creationCli`, `creationStore`,
`observationService`, and `wickSocket` with `waystationService`. A managed
update does this in the installed layout. Keep the layout and its mods
together. Before enabling Observation writes with
`WAYSTATION_OBSERVATION_WRITE=1` on the daemon, follow the
[reader rollout guard](../README.md#observation-reader-rollout).

### Change the service URL for this profile

With a local adapter configured, select the **Waystation settings** gear in
the **Creations** header or folded rail, not Herdr's general Settings. Enter a
trusted HTTPS origin (an optional port and trailing slash are allowed; no
credentials, path, query, or fragment) and select **Save URL**. The dialog checks
URL format, not reachability.

The saved URL in `<Herdr profile>/waystation-local-service.json` takes
precedence over the layout URL and survives app restarts and upgrades.
Without that file, the layout URL applies. Saving the displayed default
keeps it as an explicit override. The adapter and project pin stay in the
layout. The change takes effect without an app restart. It drops old service
data from view and ignores late replies, without widening the pin or retrying
the layout URL if the new origin fails. **Save URL** only changes this profile,
not the shared Wick model, other profiles, OpenCode, the CLI, or the daemon.

If a save fails or the dialog reports a configuration change, reopen it to
read the current value before retrying. An invalid or unreadable override
blocks service routing, but native Spaces still work. Replace a readable,
invalid override by saving a valid URL. For an unreadable file, fix profile
access first. To deliberately restore the layout default, verify that origin,
close herdr-app, and move the preference file to a private backup before
reopening. Do not reset it to make a
[remote upgrade or recovery](../docs/herdr-remote-upgrades.md#verify-and-recover)
pass.

### Remember and reopen checkouts

The Waystation service remembers workspace entries by project, permanent Herdr
machine ID, and folder. Clients configured against the same service read that
history within their configured scope. With `WAYSTATION_APPLICATION_WRITE=1`
on the daemon, a client automatically saves a Space’s machine and starting
folder when it recognizes a registered GitHub repository. No manual link is
required. With writes disabled, clients can still read existing history.

1. Open a Space with its starting folder inside a registered Git checkout.
   Creations checks the repository’s GitHub origin and the machine identity
   before saving that folder through the service. The folder can be the
   repository root or a subdirectory. Changing directories in a terminal
   does not change what Creations remembers. Unknown repositories stay native
   Spaces.
2. When one live Space matches a saved folder, its row in **Creations** shows
   the project name. Click to select that exact Space, right-click for its
   native menu, or drag it to reorder in the expanded sidebar. If several
   Spaces match, each keeps its own native row and name. Creations does not
   pick one for you.
3. Close the last Space matching a saved folder. Its row moves to that
   machine’s group under **Closed** and stays reachable in the folded rail.
   Select the entry you want. The reopening client uses its Herdr connection
   to verify the saved machine and that the folder still belongs to the
   expected repository. It opens at that folder. If the machine is offline
   or the folder cannot be verified, Creations stops rather than opening
   elsewhere or cloning a repository.

For remote checkout inspection, the target needs `node`, `git`, and `hc`.

For Windows targets, the sidebar accepts drive-letter case, slash direction,
and trailing separator variations when comparing a Space's starting folder
with the saved folder. Directory case alone is not proof of a match.

Removing `waystationService` from the installed layout disables its Waystation
features without erasing shared history or changing native Spaces.

### Configure Wick in Herdr

[Check the Wick prerequisites and enable it on the Waystation service](../README.md#wick-whats-next).
The Herdr panel reads saved answers from the effective URL with the layout's
project pin, if set. It does not need a separate socket or any Creations history.

### Change the shared Wick model

In **Waystation settings**, find **Wick model** and confirm the service URL
shown there. **Save model** writes to that service, not to an unsaved URL draft.
To change services first, use **Save URL**, then reopen the dialog. A failed
shared settings read does not prevent a local URL edit.

Enter a model used by the shared OpenCode host in `provider/model[#variant]`
form (up to 256 characters), then select **Save model**. The model is
read-only unless the service has `WAYSTATION_APPLICATION_WRITE=1`. When that
gate is on, any client that can reach the service can change the model. The
project pin does not limit the change, and there is no separate admin login.
If a save is unconfirmed, use **Check model** to read back the current value
before retrying.

The [shared setting](../README.md#shared-wick-model) survives service restarts
and applies to future recommendations and Dashboard runs for all projects.
Saving does not start a run, enable generation, or alter existing output.

### Read Wick Magazine

Select **M** (**Wick Magazine**) beside **What’s next?** or in the folded
rail. On Linux, if `~/.local/share/wick/latest.html` has been published,
one click opens it in your default browser on this computer. No ready
Space or Waystation connection is needed to open that local file, even
when a remote Space is selected. If the browser cannot open it, Herdr
reports the error instead of switching to the native reader.

On Windows, or when there is no local HTML edition on Linux, **M**
opens or selects the native Wick tab in a ready Space. This reads the
saved issue without a Dashboard refresh or model call. Choose a story
in **Contents**, use **Previous page** or **Next page**, or return to
**Contents**. **Inspect sources** shows the current page's evidence.
The native bookmark holds an address and scroll position, not an offline
copy. Reopening the native reader checks the saved edition and scope again.

**No magazine yet.** means no issue is published for this scope. **Check
for a magazine** only reads the feed. If access changes or an issue expires,
check the configured HTTPS origin and project pin. An older adapter or
service might not support magazines; update the service, adapter, sidebar
and dashboard mod together. Choose **Dashboard archive** in the native
Wick tab to read saved Dashboard briefings. Neither feed substitutes
for the other.

Magazine figures use the [same Linux profile and private cache](#read-wick-dashboard)
as Dashboard. The adapter fetches the authorized page even on a cache hit,
compiles its validated geometry locally and releases the files after the
last display. No launcher override, operator socket or provider credentials
belong in the layout. See [authority access and retention](../README.md#wick-magazine).

### Read Wick Dashboard

1. In the native Wick tab, choose **Dashboard archive**. To open the live
   briefing, choose **Return to live**. Switch back to your terminal as
   usual. The briefing uses the effective URL and layout pin, not the
   terminal's current directory.
2. In live mode the tab shows the latest eligible saved edition before
   asking for an update. When **New edition ready** appears, select **View**
   to switch; while you stay on the tab, the current page and scroll
   position stay put until then. The first edition appears automatically
   when ready. In the standard layout, reselecting the live tab loads the
   latest eligible edition.
   Use **Refresh** to request a new one without waiting for the current
   edition to go stale. **Refresh** is disabled when generation is off.
3. Choose **Replay edition** to see up to ten editions from the past seven
   days in the current scope, newest first. Select an edition by its UTC
   publication time. Replay shows the saved capture time, scope, text,
   values, and figures. A pinned layout can replay only that project's archive.
   Replay does not refresh or call the model, even if you reselect the tab.
   Select **Return to live** to load the latest eligible edition, even
   when it is older than seven days, and resume live updates.

The replay list can include both V1 and V2 editions, even with generation
off. V2 pages label **Fact**, **Interpretation**, and **Imagination**.
Use **Inspect sources** where available to see what a passage or figure
references. Columns stack at narrow widths without changing reading order.
Figures are illustrative diagrams, not generated images. Replay uses the
saved composition, not a screenshot, so width and theme can change.

On Linux, the local adapter uses `HERDR_APP_HOME` when set. Otherwise it
uses `$XDG_CONFIG_HOME/herdr-app` if `XDG_CONFIG_HOME` is nonempty, or
`$HOME/.config/herdr-app` if it is unset or empty. The path must be
absolute; an invalid override or XDG config path does not fall back.
The profile must already exist, be owned and writable by your user, and have no
symlink components or write access for others. The adapter uses a private
`wick-assets/` cache there for compiled figures (up to 256 files and 8 MiB),
not for the archive. It checks access to the exact saved edition even on
a cache hit. If graphics are unavailable, the caption and text equivalent
stay readable.

The standard layout mounts a second instance of `wick-dashboard` in the
visible 8 px `work-bottom` spacer to detect when you return to the tab.
This observer makes no network requests. The installer adds it only to
the standard, visible, empty spacer and leaves custom or occupied slots
alone. Without the observer, you may need to select **Refresh** when you
return to the live tab.

If an update fails, the last valid page stays readable as long as the
scope still matches. If the reply is lost, Herdr checks the outcome
without resubmitting the refresh. **Update unconfirmed.** means it could
not verify what happened. Hiding the tab stops waiting for updates, not
an already accepted run. If the tab cannot reach the service or verify
its scope on reopen, check the HTTPS origin and pin. The dashboard needs a
compatible adapter and service. For persistent **Update deferred.** messages,
see [generation limits and cleanup](../README.md#limits-and-recovery).
The [archive](../README.md#wick-dashboard-archive) lives on the Waystation
authority, not in the Herdr profile, and needs a separate private backup.

### Capture an intermittent Observations failure

Launch the desktop app from the [sandbox shell](#install-and-verify) with
Herdr’s mod console tracing enabled:

```bash
RUST_LOG=gpui_shell::script=info herdr-app >"$sandbox/herdr-app.log" 2>&1 &
```

With known data in a disposable service, try repeated Observations refreshes
and `+` opens, first with stable focus and then while switching projects or
terminals. Note the time, action, and visible outcome, including whether Retry
or the next open recovered. Extract just the Observations diagnostics to share:

```bash
grep -F 'Waystation Observations:' "$sandbox/herdr-app.log"
```

Each line gives the action, operation, elapsed milliseconds, and a category.
`empty`, `focus-changed`, `scope-changed`, `panel-hidden`, and `superseded` are
not read errors.
A `deadline` means checkout verification did not finish in time, not that a
connection was lost. A controlled local reproduction showed that saturating
the shared service can affect both Observations and What’s next? This does
not establish what caused either symptom in the live setup.

## Files (the complete deployment manifest)

```text
herdr/
  layouts/
    waystation.json
  mods/
    waystation-activity/
      activity.js
      main.js
      mod.json
      icons/
        inbox.svg
        play.svg
    waystation-chrome/
      main.js
      mod.json
      approved-a5.svg
      fonts/
        IMFellEnglishSC-Regular.ttf
        OFL-IMFellEnglishSC.txt
        OFL-SourceSans3.txt
        SourceSans3-Bold.ttf
        SourceSans3-Medium.ttf
        SourceSans3-Regular.ttf
        SourceSans3-SemiBold.ttf
    waystation-creations/  (copy the entire directory)
    wick-dashboard/        (copy the entire directory)
```

No shipped Herdr file (`layouts/main.json`, `mods/sheet-side/`,
`mods/spaces/`, `mods/agents/`, `settings.json`, `keys.json`,
`installed.json`) needs to be edited. Herdr replaces shipped layouts
and mods at startup, so this slice uses its own names.

The layout derives from shipped `main`. It adds `waystation-header`
above the native search row, uses `waystation-creations` for the Creations
list, and points the existing `agents` block at `waystation-activity`.
It keeps the graphite base with The Guide palette,
Source Sans 3 for the UI, and the existing terminal font. Space marks default
to Icon, with Letter as the fallback. If you've already chosen a setting,
Herdr keeps your choice. Use a dark theme with this layout.

## Install and verify

Start in an isolated shell at the repository root. Use a fresh Herdr home
and core session with scratch XDG directories. Do not connect this sandbox
to live remote machines.

```bash
sandbox="$(mktemp -d)" || exit 1
export HERDR_APP_HOME="$sandbox/herdr-app"
export HC_SESSION="waystation-${sandbox##*/}"
export XDG_CONFIG_HOME="$sandbox/config" XDG_DATA_HOME="$sandbox/data"
export XDG_STATE_HOME="$sandbox/state" XDG_CACHE_HOME="$sandbox/cache"
unset HC_SOCKET
```

For a **fresh sandbox/profile**, copy the complete manifest from the repository
root. Install all four mods before the layout.

```bash
mkdir -p "$HERDR_APP_HOME/layouts" \
         "$HERDR_APP_HOME/mods/waystation-chrome/fonts"
cp -rf -- herdr/mods/waystation-activity "$HERDR_APP_HOME/mods/"
cp -f herdr/mods/waystation-chrome/main.js \
      herdr/mods/waystation-chrome/mod.json \
      herdr/mods/waystation-chrome/approved-a5.svg \
      "$HERDR_APP_HOME/mods/waystation-chrome/"
cp -f herdr/mods/waystation-chrome/fonts/*.ttf \
      herdr/mods/waystation-chrome/fonts/OFL-*.txt \
      "$HERDR_APP_HOME/mods/waystation-chrome/fonts/"
cp -rf -- herdr/mods/waystation-creations "$HERDR_APP_HOME/mods/"
cp -rf -- herdr/mods/wick-dashboard "$HERDR_APP_HOME/mods/"
cp -f herdr/layouts/waystation.json "$HERDR_APP_HOME/layouts/waystation.json"
```

Run the native checks on the copied mod folders, not on the repo folders.
`check` writes `gpui-kit.d.ts` and `jsconfig.json` into those folders. Keep
generated files out of the repo. The check loads a mod but does not prove
that the layout renders and behaves correctly.

```bash
herdr-app check "$HERDR_APP_HOME/mods/waystation-activity"
herdr-app check "$HERDR_APP_HOME/mods/waystation-chrome"
herdr-app check "$HERDR_APP_HOME/mods/waystation-creations"
herdr-app check "$HERDR_APP_HOME/mods/wick-dashboard"
```

After all four checks pass, launch `herdr-app &` from the sandbox shell. Once the
window opens, run the following in that same shell:

```bash
herdr-app do layout.switch '{"name":"waystation"}'
herdr-app status
herdr-app shot "$sandbox/waystation-expanded.png"
```

Exercise both activity sections with disposable local agents, then fold the
sidebar and capture a second frame with `herdr-app shot "$sandbox/waystation-rail.png"`.
At the default 268 px and at a narrower width, check that headings, counts,
and actions remain readable. Drag the dividers above Observations and
What’s next? separately, fold and reopen each heading, then switch layouts
and back to check that the heights are restored. Check that clicks open the
exact terminal, viewed completions leave Ready
for you, and the rail restores the previous width. Confirm Creations retains
the stock Spaces operations and that search, the header, and an ordinary shell
still work. Switch to `main` and check that it still shows **Spaces**. Local
sandbox verification does not verify a remote connection.

To verify automatic recognition, point the sandbox layout at a disposable
HTTPS service with a known GitHub repository and application writes enabled.
Open a Space with its starting folder set to a subdirectory of that checkout.
Wait for recognition and check that the project has a row under **Open** and
**This computer**, with its native mark, selection, and context menu. In the
terminal, change to a different directory before closing the last matching
Space. Check that its row and mark move to **Closed** and that the terminal’s
new directory was not added to the history. Check that a second sandbox client
using the same service can read the remembered entry. On a client with a
route to that machine, reopen the row and verify that the new Space starts
in the original subdirectory. Repeat with the sidebar folded. Also check two
Spaces with the same starting folder:
both should be individually selectable. A local sandbox or VM test does
not prove Windows remote behavior. Verify that separately on an approved
Windows target before relying on it.

The repository's sidebar behavior tests can also be run from the root:

```bash
node --experimental-vm-modules --test herdr/tests/waystation-sidebar.test.mjs
```

For an **installed profile update**, do not repeat the fresh-profile layout
copy: that would overwrite live layout properties. First confirm the
[reader-first rollout guard](../README.md#observation-reader-rollout). Use the
[standalone installer](../docs/waystation-installer.md) and review its Herdr
plan before applying it. The installer moves the consecutive `spaces`,
`agents`, and `observations` blocks of a standard flat `sidebar-lists` into
the weighted `sidebar-upper` column. It keeps `wick` immediately after that
column, adding it if missing. It updates the managed `spaces` routing to
`waystationService`; the local URL override remains in its separate profile
file. Unrelated props, existing block sizes, and Herdr session and state files
are preserved. If the installer rejects
your custom layout as ambiguous, back it up using the
[migration backup](#migrate-an-existing-custom-profile) procedure and reconcile
the sidebar structure in a sandbox before updating it.

On Herdr-app 0.1.21, a running window may see the copied layout before
it discovers the new mod. If `status` reports `no mod folder` despite
the manifest files being present, switch back to `main`, restart only
the desktop app, and retry:

```bash
herdr-app do layout.switch '{"name":"main"}'
herdr-app do app.restart
herdr-app status
herdr-app do layout.switch '{"name":"waystation"}'
herdr-app status
```

Do not restart `herdr-core` for a layout change.

## Migrate an existing custom profile

1. Run `herdr-app status` and write down the selected `layout` ID. If that
   differs from the custom profile you're retiring, record both IDs. Review
   the old `layouts/<id>.json`, its `layouts/.state/<id>.json` if present,
   and the custom mod directories it references.
2. Copy those exact paths to a private backup outside `HERDR_APP_HOME`,
   keeping their relative paths. For example, create a backup directory with
   `mktemp -d "$HOME/.herdr-profile-backup.XXXXXXXX"`. Do not assume layout
   preferences or favorites transfer to `waystation`; review them separately.
3. Install, select, and verify `waystation` before retiring the old profile.
   Then move only the old custom layout, its state file if present, and mods
   used exclusively by that profile into a separate archive inside the
   private backup. Keep shipped files, shared mods, and global settings
   untouched. Confirm the retired layout no longer appears in the layout
   cycle.
4. To roll back, restore the archived files to their original paths, with
   mod directories first and the layout JSON last. If also removing Waystation,
   follow [Revert](#revert) before reselecting the recorded layout ID with
   `herdr-app do layout.switch --name "$selected_id"` and checking
   `herdr-app status`.

The layout migration does not rewrite shared Creations history. If also
rolling back the daemon, see the [installer rollback notes](../docs/waystation-installer.md#roll-back)
for which history the older binary can read.

## Revert

Close open Wick Dashboard tabs and switch back to `main`. Review the four
dedicated mod paths and save any local edits before removing them.

```bash
app_home="$HOME/.config/herdr-app"
HERDR_APP_HOME="$app_home" herdr-app do layout.switch '{"name":"main"}'
ls -ld -- "$app_home/mods/waystation-activity" \
          "$app_home/mods/waystation-chrome" \
          "$app_home/mods/waystation-creations" \
          "$app_home/mods/wick-dashboard"
```

```bash
rm -f -- "$app_home/layouts/waystation.json" "$app_home/layouts/.state/waystation.json"
rm -rf -- "$app_home/mods/waystation-activity" \
           "$app_home/mods/waystation-chrome" \
           "$app_home/mods/waystation-creations" \
           "$app_home/mods/wick-dashboard"
for mod in waystation-activity waystation-chrome waystation-creations wick-dashboard; do
  if [ -d "$app_home/data/$mod" ]; then
    rmdir -- "$app_home/data/$mod"
  fi
done
```

`rmdir` preserves any nonempty mod data directory. Remove the layout's
`.state` file only on a full revert. Leave `settings.json` untouched; its
saved Waystation layout choices are inert without the layout. Leave the
authority store and its checkout mappings in place. Keep
`waystation-local-service.json` to reuse the preference on reinstall, or
archive it separately if you intend a later install to use the layout default.

## Asset provenance

Brand source revision:
`3ff26cffbfc3317ab1d1bc71b372cea1cc631104` of the personal-brand
repository (`~/Projects/personal-brand/brand/`, `BRAND.md` at that
revision). Palette values are The Guide palette from that revision:
Night `#031315`, Parchment `#FEF6E1`, Lantern `#EFB83F`, Horizon
`#5E8BD6` (the `#538bd6` value in an older design note is superseded).

| Deployed file | Source in personal-brand @ `3ff26cf` |
| --- | --- |
| `mods/waystation-chrome/approved-a5.svg` | `brand/assets/approved-a5.svg`, copied byte-for-byte (SHA-256 `e397ce8fcb773de5820605dfbd9c7d8962dbecdb5719e2114bc76b31000b1ad0`) |
| `mods/waystation-chrome/fonts/SourceSans3-{Regular,Medium,SemiBold,Bold}.ttf` | `brand/fonts/Source_Sans_3/static/` |
| `mods/waystation-chrome/fonts/OFL-SourceSans3.txt` | `brand/fonts/Source_Sans_3/OFL.txt` (renamed so both font licenses travel in one folder; text unchanged) |
| `mods/waystation-chrome/fonts/IMFellEnglishSC-Regular.ttf` | `brand/fonts/IM_Fell_English_SC/` |
| `mods/waystation-chrome/fonts/OFL-IMFellEnglishSC.txt` | `brand/fonts/IM_Fell_English_SC/OFL.txt` (renamed likewise) |

Rights and licenses:

- The A.5 mark (and the A.1 hero artwork, which this slice does not use)
  is the owner's personal identity artwork, used here per `BRAND.md` at
  the source revision above. Preserve it exactly: do not recolor, redraw,
  stretch, or crop it. This deployment asserts no rights in the artwork
  beyond this personal use.
- Source Sans 3 and IM FELL English SC are licensed under the SIL Open
  Font License 1.1; the full license texts ship alongside the fonts as
  `OFL-*.txt` above and travel with any copy of the mod folder.
- The section glyphs in the two mods' `icons/` directories are local interface
  artwork, not alternatives to the A.5 mark.

## Attribution (Herdr-derived layout/mod source)

`layouts/waystation.json` derives from Herdr-app's shipped `main` layout.
`mods/waystation-creations/` derives from Herdr-app 0.1.21's shipped
`sheet-side`. The Waystation follows the shipped rail conventions: the
160 px threshold, a 44 px folded rail (76 px on macOS), and restoration of
the saved expanded width.
[Herdr-app](https://github.com/herdrdev/herdr-app) is licensed under the
[Apache License, Version 2.0](https://www.apache.org/licenses/LICENSE-2.0).
