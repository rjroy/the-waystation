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
- **Creations** keeps native Spaces and their controls. If checkout recognition
  is enabled on the Linux authority, it remembers registered checkouts
  automatically. They stay in the same list after their last matching Space
  closes.
- **Observations** is a dedicated section below Possibilities with its own `+`
  capture action, which works even when its heading is folded. It shows at
  most eight notes across registered Creations; clicking a preview opens
  the full note. Use **Browse all** when more notes are available.
  On the Linux authority, capture uses the verified focused checkout root or
  an explicit registered-project chooser. The approved local actions do not
  start or contact an agent. There is no Paused group.
- **What’s next?** is a collapsible section below Observations. It shows one
  preview per project with a saved Wick answer. Open a preview to read the
  full answer. Opening the section or a preview does not ask Wick to run again.
  Without a Wick configuration, the section starts folded. If it becomes
  unavailable while open, you can still fold it without making a Wick request.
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
lists remembered checkouts without a matching Space on that machine. Each
section groups rows by system, with **This computer** first and named remote
systems after it. A project can be open on one machine and closed on another.
Unavailable systems are labeled in **Closed**. The folded rail keeps the
same order in a compact view, with system icons and tooltips. Each **Closed**
system heading folds and remembers its rows independently of **Open**,
including in the rail.

With letter marks enabled, open rows keep their native Space colors and
letters even when the row shows a project name. A closed row shows the last
known native mark for that checkout, saved in the sidebar's local preferences.
If no mark was observed, it uses the project initial. Reopening creates a
Space with Herdr's normal appearance; the remembered mark identifies the
closed row but does not set the new Space's color or letter.

Herdr replaces its shipped mods on upgrade or startup but does not update
this copy. To rebase it onto a newer Herdr version, compare against that
version's shipped `sheet-side`, port the upstream changes you need while
retaining the Creations label and profile-specific routing, then check the
result against the installed API declarations and validate it in the
sandbox. Record the new source version with the copy. Keep the layout and
the three mods together when rolling back to an earlier revision; use
[Revert](#revert) to return to stock Herdr.

### Configure Windows observation capture through the service

Windows capture uses the `observationService` prop on the layout’s `spaces`
block. `command` is the local native Node executable; `args` is the literal
absolute path to the packaged Waystation CLI script. `url` must be an HTTPS
origin, and `project` one registered project slug. The adapter runs the CLI
locally with these values as argv flags; it does not pass `--store` or fall
back to direct store access. Missing or invalid configuration disables capture.
The checked-in layout has no service defaults: configure this only in the
installed layout.

```json
{
  "part": "spaces",
  "observationService": {
    "command": "C:\\Program Files\\nodejs\\node.exe",
    "args": ["C:\\ProgramData\\Waystation\\bin\\waystation.mjs"],
    "url": "https://waystation.example.ts.net",
    "project": "orchard"
  }
}
```

The daemon must be started with `WAYSTATION_OBSERVATION_WRITE=1` to enable
observation writes. Without it, existing read-only service deployments remain
read-only. This setting does not authorize changing a live Serve endpoint, ACL,
or store; obtain separate approval before any such change. The configuration
and behavior are covered by
[`herdr/tests/waystation-sidebar.test.mjs`](tests/waystation-sidebar.test.mjs).
Separate native Windows acceptance is still outstanding.

### Enable automatic checkout recognition on the Linux authority

In the **installed copy** of `layouts/waystation.json`, set these props on the
`spaces` block, keeping `part: "spaces"`:

This opt-in also exposes the Herdr Observation writer. Before applying or
reapplying it to a live layout, wait until compatible canonical-store readers
and the observation CLI are deployed on the authority. See the
[reader rollout guard](../README.md#observation-reader-rollout). Herdr capture
uses the exact verified focused checkout root by default, or an explicitly
chosen registered project; it does not infer a project from a title or path.

```json
{
  "part": "spaces",
  "creationCli": "/absolute/path/to/bin/waystation.mjs",
  "creationStore": "/absolute/path/to/the/authority/store"
}
```

Use a trusted, executable Waystation CLI installed on the Linux authority.
`creationCli` can also be `waystation` if Herdr's environment finds the correct
version. Set `creationStore` to the absolute path to the authority store, or
omit it if Herdr's environment already selects that store. The checked-in
layout does not opt in. Do not enable this on a service client. Remote
inspection and reopening use the existing Herdr connection over Tailscale;
the target needs `node`, `git`, and `hc`. The mappings are saved on the
authority, not on the target.

1. Focus a terminal in a registered Git checkout and leave it there briefly.
   Creations checks the terminal's reported working directory in the
   background, even if the Space started in a different folder. Waystation
   verifies the checkout's GitHub origin and machine before remembering it.
   Unregistered or conflicting checkouts remain ordinary Spaces with no prompt.
2. When one live Space matches a saved checkout, its row in **Creations** shows
   the project name. Click to select that exact Space, right-click for its
   native menu, or drag it to reorder in the expanded sidebar. If several
   Spaces match, each keeps its own native row and name. Creations does not
   pick one for you.
3. Close the last matching Space on a machine. The project moves to that
   machine's group under **Closed** and stays reachable in the folded rail.
   Click the row for the machine you want to reopen a native Space at the
   verified checkout root, not at the last terminal's subdirectory. If that
   machine is offline or the checkout cannot be verified, Creations stops
   rather than guessing a route, opening elsewhere, or cloning a repository.

There is one saved checkout per project and permanent Herdr machine ID.
Automatic recognition never replaces an existing mapping. Older project
registrations without a pinned GitHub identity can match if Waystation can
verify the origin from the Git directory in the registration; this does not
rewrite the registration.

For Windows targets, the sidebar accepts drive-letter case, slash direction,
and trailing separator variations when comparing a Space's starting folder
with the saved root. Directory case alone is not proof of a match. Recognition
from a terminal in a different folder requires Herdr to report that focused
terminal's working directory; reopening still requires the authority to
verify the exact saved root and machine.

#### Deliberately pin or replace a checkout

No CLI step is required for normal recognition. To inspect mappings, pin a
checkout without opening it, or deliberately replace a moved checkout or
changed origin, run the CLI on the Linux authority:

```bash
waystation creation --store "$store" list
waystation creation --store "$store" link --folder "$local_checkout"
waystation creation --store "$store" link --folder "$remote_checkout" \
  --machine "$current_alias" --system-id "$permanent_core_id" --replace
```

Use absolute paths native to the target machine. Pass `--replace` only when
you intend to overwrite that project's mapping on the selected machine.
`hc machine ls --json` lists current remote aliases and permanent IDs. The
CLI checks the origin again before saving a replacement. Relaunch or remount
the sidebar to read mappings changed outside it.

To disable checkout recognition while keeping the rest of the profile,
remove both props from the installed layout and remount it. To roll back to a
previous release, restore the backed-up layout and mods together. Neither
operation erases `creation-checkouts.json` from the authority store or changes
the normal Space lifecycle.

### Configure Wick in Herdr

On the Linux machine that hosts the local Creations store, [check the Wick
prerequisites and enable it on the Waystation service](../README.md#wick-whats-next).
In the **installed copy** of `layouts/waystation.json`, add `wickSocket` to
the existing `spaces` block, preserving its local Creations settings:

```json
{
  "part": "spaces",
  "creationCli": "/absolute/path/to/bin/waystation.mjs",
  "creationStore": "/absolute/path/to/the/authority/store",
  "wickSocket": "/absolute/path/to/private/run/service.sock"
}
```

Use the service's actual absolute Unix socket path. There is no default
socket and no remote fallback. Keep the Herdr process in local mode:
`wickSocket` applies only to Wick reads, while `creation list` still needs
direct access to the local authority store.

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
```

No shipped Herdr file (`layouts/main.json`, `mods/sheet-side/`,
`mods/spaces/`, `mods/agents/`, `settings.json`, `keys.json`,
`installed.json`) needs to be edited. Herdr replaces shipped layouts
and mods at startup, so this slice uses its own names.

The layout derives from shipped `main`. It adds `waystation-header`
above the native search row, uses `waystation-creations` for the Creations
list, and points the existing `agents` block at `waystation-activity`.
It keeps the graphite base with The Guide palette,
Source Sans 3 for the UI, lettered space marks by default, and the existing
terminal font. Use a dark theme with this layout.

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
root. Install all three mods before the layout.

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
```

After all three checks pass, launch `herdr-app &` from the sandbox shell. Once the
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

To verify automatic recognition, opt in only in the sandbox layout and point
it at a disposable authority store with a registered local Git checkout.
Focus an existing Space in that checkout, wait for recognition, and check
that the project has one row under **Open** and **This computer**, with its
native mark, selection, and context menu. Close the last matching Space,
check that its row and mark move to **Closed**, then reopen and verify the
checkout root. Repeat with the sidebar folded. Also check two Spaces
at the same checkout: both should be individually selectable. A local
sandbox or VM test does not prove Windows remote behavior. Verify that
separately on an approved Windows target before relying on it.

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
column, adding it if missing without enabling it. Existing block sizes,
`spaces` props (including authority configuration), other layout properties,
and Herdr session and state files are preserved. If the installer rejects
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

## Revert

From a normal shell, switch back to `main`. Review the three dedicated mod
paths and save any local edits before removing them.

```bash
app_home="$HOME/.config/herdr-app"
HERDR_APP_HOME="$app_home" herdr-app do layout.switch '{"name":"main"}'
ls -ld -- "$app_home/mods/waystation-activity" \
          "$app_home/mods/waystation-chrome" \
          "$app_home/mods/waystation-creations"
```

```bash
rm -f -- "$app_home/layouts/waystation.json" "$app_home/layouts/.state/waystation.json"
rm -rf -- "$app_home/mods/waystation-activity" \
          "$app_home/mods/waystation-chrome" \
          "$app_home/mods/waystation-creations"
for mod in waystation-activity waystation-chrome waystation-creations; do
  if [ -d "$app_home/data/$mod" ]; then
    rmdir -- "$app_home/data/$mod"
  fi
done
```

`rmdir` preserves any nonempty mod data directory. Remove the layout's
`.state` file only on a full revert. Leave `settings.json` untouched; its
saved Waystation layout choices are inert without the layout. Leave the
authority store and its checkout mappings in place.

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
