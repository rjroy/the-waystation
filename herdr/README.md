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
- **Creations** is the native Spaces list under a profile-specific label.
  Its navigation and operations are unchanged. A Space still closes with its
  last tab. There is no independent Creation persistence, Paused group, or
  Observations UI.
- Search, tabs, terminal panes, ordinary shells, and settings stay in place.
  Native agent shortcuts follow the displayed order. The folded rail still
  opens idle pane agents and lets you unpin pinned rows. No Waystation service,
  telemetry, or separate activity store is required.

## Customizing Creations

`herdr/mods/waystation-creations/` is The Waystation profile's own copy of
Herdr-app 0.1.21's shipped `sheet-side` sidebar mod. This is an editable copy,
not a label override in settings. The profile can change how Creations looks
and behaves without affecting Herdr's `main` or editing shipped mods. Native
Space operations are unchanged. Herdr stores preferences per mod and its
inputs, so Creations starts with separate machine-row fold and reconnect
preferences rather than inheriting them from the stock sidebar.

Herdr replaces its shipped mods on upgrade or startup but does not update
this copy. To rebase it onto a newer Herdr version, compare against that
version's shipped `sheet-side`, port the upstream changes you need while
retaining the Creations label and profile-specific routing, then check the
result against the installed API declarations and validate it in the
sandbox. Record the new source version with the copy. Keep the layout and
the three mods together when rolling back to an earlier revision; use
[Revert](#revert) to return to stock Herdr.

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

Copy the manifest from the repository root. Install all three mods before the layout.

```bash
mkdir -p "$HERDR_APP_HOME/layouts" \
         "$HERDR_APP_HOME/mods/waystation-activity" \
         "$HERDR_APP_HOME/mods/waystation-chrome/fonts"
cp -f herdr/mods/waystation-activity/activity.js \
      herdr/mods/waystation-activity/main.js \
      herdr/mods/waystation-activity/mod.json \
      "$HERDR_APP_HOME/mods/waystation-activity/"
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
Check that clicks open the exact terminal, viewed completions leave Ready
for you, and the rail restores the previous width. Confirm Creations retains
the stock Spaces operations and that search, the header, and an ordinary shell
still work. Switch to `main` and check that it still shows **Spaces**. Local
sandbox verification does not verify a remote connection.

The repository's sidebar behavior tests can also be run from the root:

```bash
node --experimental-vm-modules --test herdr/tests/waystation-sidebar.test.mjs
```

Only after reviewing the sandbox, open a fresh normal shell and set
`export HERDR_APP_HOME="$HOME/.config/herdr-app"`. Repeat the copy and
native check blocks before switching the live window to `waystation`.
If replacing an installed custom profile, take the
[migration backup](#migrate-an-existing-custom-profile) before the live copy.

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
saved Waystation layout choices are inert without the layout.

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
- No new artwork was generated for this slice.

## Attribution (Herdr-derived layout/mod source)

`layouts/waystation.json` derives from Herdr-app's shipped `main` layout.
`mods/waystation-creations/` derives from Herdr-app 0.1.21's shipped
`sheet-side`. The Waystation follows the shipped rail conventions: the
160 px threshold, a 44 px folded rail (76 px on macOS), and restoration of
the saved expanded width.
[Herdr-app](https://github.com/herdrdev/herdr-app) is licensed under the
[Apache License, Version 2.0](https://www.apache.org/licenses/LICENSE-2.0).
