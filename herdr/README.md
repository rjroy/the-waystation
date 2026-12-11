# Living Studio: Herdr sidebar (Slice 1)

Living Studio is a reversible Herdr layout. Its `living-studio-chrome` mod
draws the approved A.5 mark and brand header. Its `living-studio-activity`
mod replaces the generic Agents list in this layout only. See the
[design brief](../.lore/work/notes/the-waystation-design.md).

## What this slice does

- **Ready for you** lists blocked agents before unread completions. **Possibilities**
  lists working agents. Rows lead with the terminal title and open the exact
  pane or peek at a pane-less helper. A helper's error counts as blocked,
  but its raw `done` is not an unread completion. Herdr owns acknowledgement.
- Native Spaces, search, tabs, terminal panes, ordinary shells, and settings
  stay in place. Native agent shortcuts follow the displayed order. The folded
  rail still opens idle pane agents and lets you unpin pinned rows.
- Creations and Observations are planned, not part of this slice. Herdr-app
  0.1.21 Spaces close with their last tab; there is no persistent
  Space-to-Creation association or Paused group. No Waystation backend,
  telemetry, or separate activity store is required.

## Files (the complete deployment manifest)

```text
herdr/
  layouts/
    living-studio.json
  mods/
    living-studio-activity/
      activity.js
      main.js
      mod.json
    living-studio-chrome/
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
```

No shipped Herdr file (`layouts/main.json`, `mods/sheet-side/`,
`mods/spaces/`, `mods/agents/`, `settings.json`, `keys.json`,
`installed.json`) needs to be edited. Herdr replaces shipped layouts
and mods at startup, so this slice uses its own names.

The layout derives from shipped `main`. It adds `living-studio-header`
above the native search row and points the existing `agents` block at
`living-studio-activity`. It keeps the graphite base with The Guide palette,
Source Sans 3 for the UI, lettered space marks by default, and the existing
terminal font. Use a dark theme with this layout.

## Install and verify

Start in an isolated shell at the repository root. Use a fresh Herdr home
and core session with scratch XDG directories. Do not connect this sandbox
to live remote machines.

```bash
sandbox="$(mktemp -d)" || exit 1
export HERDR_APP_HOME="$sandbox/herdr-app"
export HC_SESSION="living-studio-${sandbox##*/}"
export XDG_CONFIG_HOME="$sandbox/config" XDG_DATA_HOME="$sandbox/data"
export XDG_STATE_HOME="$sandbox/state" XDG_CACHE_HOME="$sandbox/cache"
unset HC_SOCKET
```

Copy the manifest from the repository root. Install both mods before the layout.

```bash
mkdir -p "$HERDR_APP_HOME/layouts" \
         "$HERDR_APP_HOME/mods/living-studio-activity" \
         "$HERDR_APP_HOME/mods/living-studio-chrome/fonts"
cp -f herdr/mods/living-studio-activity/activity.js \
      herdr/mods/living-studio-activity/main.js \
      herdr/mods/living-studio-activity/mod.json \
      "$HERDR_APP_HOME/mods/living-studio-activity/"
cp -f herdr/mods/living-studio-chrome/main.js \
      herdr/mods/living-studio-chrome/mod.json \
      herdr/mods/living-studio-chrome/approved-a5.svg \
      "$HERDR_APP_HOME/mods/living-studio-chrome/"
cp -f herdr/mods/living-studio-chrome/fonts/*.ttf \
      herdr/mods/living-studio-chrome/fonts/OFL-*.txt \
      "$HERDR_APP_HOME/mods/living-studio-chrome/fonts/"
cp -f herdr/layouts/living-studio.json "$HERDR_APP_HOME/layouts/living-studio.json"
```

Run the native checks on the copied mod folders, not on the repo folders.
`check` writes `gpui-kit.d.ts` and `jsconfig.json` into those folders. Keep
generated files out of the repo. The check loads a mod but does not prove
that the layout renders and behaves correctly.

```bash
herdr-app check "$HERDR_APP_HOME/mods/living-studio-activity"
herdr-app check "$HERDR_APP_HOME/mods/living-studio-chrome"
```

After both checks pass, launch `herdr-app &` from the sandbox shell. Once the
window opens, run the following in that same shell:

```bash
herdr-app do layout.switch '{"name":"living-studio"}'
herdr-app status
herdr-app shot "$sandbox/living-studio-expanded.png"
```

Exercise both activity sections with disposable local agents, then fold the
sidebar and capture a second frame with `herdr-app shot "$sandbox/living-studio-rail.png"`.
Check that clicks open the exact terminal, viewed completions leave Ready
for you, and the rail restores the previous width. Confirm Spaces, search,
the header, and an ordinary shell still work. Local sandbox verification does
not verify a remote connection.

Only after reviewing the sandbox, open a fresh normal shell and set
`export HERDR_APP_HOME="$HOME/.config/herdr-app"`. Repeat the copy and
native check blocks before switching the live window to `living-studio`.

On Herdr-app 0.1.21, a running window may see the copied layout before
it discovers the new mod. If `status` reports `no mod folder` despite
the manifest files being present, switch back to `main`, restart only
the desktop app, and retry:

```bash
herdr-app do layout.switch '{"name":"main"}'
herdr-app do app.restart
herdr-app status
herdr-app do layout.switch '{"name":"living-studio"}'
herdr-app status
```

Do not restart `herdr-core` for a layout change.

## Revert

From a normal shell, switch back to `main`. Review the two dedicated mod
paths and save any local edits before removing them.

```bash
app_home="$HOME/.config/herdr-app"
HERDR_APP_HOME="$app_home" herdr-app do layout.switch '{"name":"main"}'
ls -ld -- "$app_home/mods/living-studio-activity" "$app_home/mods/living-studio-chrome"
```

```bash
rm -f -- "$app_home/layouts/living-studio.json" "$app_home/layouts/.state/living-studio.json"
rm -rf -- "$app_home/mods/living-studio-activity" "$app_home/mods/living-studio-chrome"
for mod in living-studio-activity living-studio-chrome; do
  if [ -d "$app_home/data/$mod" ]; then
    rmdir -- "$app_home/data/$mod"
  fi
done
```

`rmdir` preserves any nonempty mod data directory. Remove the layout's
`.state` file only on a full revert. Leave `settings.json` untouched; its
saved Living Studio choices are inert without the layout.

## Asset provenance

Brand source revision:
`3ff26cffbfc3317ab1d1bc71b372cea1cc631104` of the personal-brand
repository (`~/Projects/personal-brand/brand/`, `BRAND.md` at that
revision). Palette values are The Guide palette from that revision:
Night `#031315`, Parchment `#FEF6E1`, Lantern `#EFB83F`, Horizon
`#5E8BD6` (the `#538bd6` value in an older design note is superseded).

| Deployed file | Source in personal-brand @ `3ff26cf` |
| --- | --- |
| `mods/living-studio-chrome/approved-a5.svg` | `brand/assets/approved-a5.svg`, copied byte-for-byte (SHA-256 `e397ce8fcb773de5820605dfbd9c7d8962dbecdb5719e2114bc76b31000b1ad0`) |
| `mods/living-studio-chrome/fonts/SourceSans3-{Regular,Medium,SemiBold,Bold}.ttf` | `brand/fonts/Source_Sans_3/static/` |
| `mods/living-studio-chrome/fonts/OFL-SourceSans3.txt` | `brand/fonts/Source_Sans_3/OFL.txt` (renamed so both font licenses travel in one folder; text unchanged) |
| `mods/living-studio-chrome/fonts/IMFellEnglishSC-Regular.ttf` | `brand/fonts/IM_Fell_English_SC/` |
| `mods/living-studio-chrome/fonts/OFL-IMFellEnglishSC.txt` | `brand/fonts/IM_Fell_English_SC/OFL.txt` (renamed likewise) |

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

`layouts/living-studio.json` derives from Herdr-app's shipped `main`
layout. Both Living Studio mods follow the shipped `sheet-side` rail
conventions: the 160 px threshold, a 44 px folded rail (76 px on macOS),
and restoration of the saved expanded width.
[Herdr-app](https://github.com/herdrdev/herdr-app) is licensed under the
[Apache License, Version 2.0](https://www.apache.org/licenses/LICENSE-2.0).
