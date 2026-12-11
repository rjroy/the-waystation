# Living Studio — Herdr sidebar (Slice 1)

A reversible, composition-only Herdr layout that adds the Living Studio
identity to the sidebar header while reusing Herdr's shipped navigation
unchanged. Source of truth for direction:
`.lore/work/notes/the-waystation-design.md` (issue `thewaystation-wud`).

## What this slice is, and is not

- Is: a separately named `living-studio` layout plus a small
  `living-studio-chrome` header mod (A.5 mark, "The Living Studio" heading,
  "Assume the Possible" supporting line under it).
- Is not: a fork of any shipped mod. The shipped `sheet-side` (Spaces,
  Agents, search/palette row, collapse-to-rail toggle, footer),
  `sheet-tabs`, `sheet-pane`, and panel mods are reused unchanged, with
  their layout node ids (`sidebar`, `sidebar-top`, `spaces`, `agents`,
  `sidebar-footer`, `tabs`, `main`, `panel`, ...) preserved so keyboard
  and agent navigation behave exactly as in `main`.
- No Creations, Paused, or Observations UI: Herdr-app 0.1.21 Spaces are
  terminal groupings that close with their last tab and have no persistent
  Space-to-Creation association or paused state. The native "Spaces"
  label and behavior stay; no separate local store is introduced.
- No Waystation service is required, and ordinary terminal use has no
  dependency on one.

## Files (the complete deployment manifest)

```text
herdr/
  README.md
  layouts/
    living-studio.json
  mods/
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

Nothing outside these `living-studio*` paths is part of the slice. In
particular, no shipped Herdr file (`layouts/main.json`, `mods/sheet-side/`,
`mods/spaces/`, `mods/agents/`, `settings.json`, `keys.json`,
`installed.json`) is modified. Herdr replaces shipped layouts/mods at
startup, which is why this slice ships only uniquely named files.

The layout is the shipped `main` layout with three changes: the new
header block (`living-studio-header`, 72px, `window_drag`) as the first
sidebar child above the untouched `sidebar-top` search row; a root look
(dark `graphite` base with The Guide palette overrides, `ui_font`
"Source Sans 3"); and the `space_marks` option default set to `letter`
to match the current `main` choice in `settings.json` (layout options
are saved per layout under `layouts.living-studio` and can be re-picked
in Settings > Look). The palette is authored dark-first (Night surface,
Parchment text); the theme picker can still override the base theme on
this layout, so do not pick a light theme here. The terminal font is
deliberately not set, so the
terminal workspace keeps the incumbent monospace. The layout keeps
`main`'s Settings preview (`mods/sheet-tabs/preview.svg`).

## Deploy to `~/.config/herdr-app/`

From the repository root:

```bash
mkdir -p ~/.config/herdr-app/layouts ~/.config/herdr-app/mods/living-studio-chrome/fonts

cp -f herdr/layouts/living-studio.json ~/.config/herdr-app/layouts/living-studio.json
cp -f herdr/mods/living-studio-chrome/main.js \
      herdr/mods/living-studio-chrome/mod.json \
      herdr/mods/living-studio-chrome/approved-a5.svg \
      ~/.config/herdr-app/mods/living-studio-chrome/
cp -f herdr/mods/living-studio-chrome/fonts/*.ttf \
      herdr/mods/living-studio-chrome/fonts/OFL-*.txt \
      ~/.config/herdr-app/mods/living-studio-chrome/fonts/
```

Then check and switch (validate in an isolated `HERDR_APP_HOME` with a
separate `HC_SESSION` first — substitute that home for
`~/.config/herdr-app` in the copy steps above; do not switch the live
layout until the isolated render has been inspected):

```bash
herdr-app check ~/.config/herdr-app/mods/living-studio-chrome
herdr-app status
herdr-app do layout.switch '{"name":"living-studio"}'
herdr-app shot   # inspect expanded sidebar, folded 44px rail, search row
```

Always run `check` against the deployed (or sandbox) copy, never against
the versioned source in this repository: `check` generates
`gpui-kit.d.ts` and `jsconfig.json` inside the folder it checks, and
those app-generated files must not land in `herdr/mods/living-studio-chrome/`
or be copied back into the repo. `check` validates the mod only; it does
not validate layout rendering or asset paths, so the screenshot pass
matters.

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

Do not restart `herdr-core` for a layout change. The app-only restart
resolved the first Linux deployment while the Windows connection and
its live terminals stayed up.

## Revert

Switch back, then remove only the deployed files above:

```bash
herdr-app do layout.switch '{"name":"main"}'

rm -f ~/.config/herdr-app/layouts/living-studio.json
rm -rf ~/.config/herdr-app/mods/living-studio-chrome
rm -f ~/.config/herdr-app/layouts/.state/living-studio.json
if [ -d ~/.config/herdr-app/data/living-studio-chrome ]; then
  rmdir ~/.config/herdr-app/data/living-studio-chrome
fi
```

Herdr may create an empty `data/living-studio-chrome/` directory when
the mod loads. If it exists, remove it with `rmdir` only: `rmdir`
refuses a non-empty directory (and surfaces that failure), so any data
the mod later wrote there is preserved for inspection rather than
deleted. The `.state` file is written by Herdr
when the layout is used; remove it only on a full revert. Any
`layouts.living-studio` entries later written to `settings.json` by
Settings > Look are inert once the layout is gone and are left untouched
by this slice.

There is intentionally no installer. The copy steps above are the whole
deploy mechanism, and the file list above is the whole uninstall.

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

`layouts/living-studio.json` is derived from Herdr-app's shipped `main`
layout, and `mods/living-studio-chrome/` follows the shipped
`sheet-side` sidebar mod's width/rail pattern (the 160px expanded
threshold and the 44px rail presentation). Herdr-app:
https://github.com/herdrdev/herdr-app — licensed under the Apache
License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
