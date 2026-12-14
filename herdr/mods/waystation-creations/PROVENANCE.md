# Provenance

This mod is a copy of Herdr desktop's `defaults/mods/sheet-side` from
Herdr v0.1.21, commit `4e6c8b3b3a146925aeae9069d4c06d328c2c44a1`:
https://github.com/herdrdev/herdr-app/tree/4e6c8b3b3a146925aeae9069d4c06d328c2c44a1/defaults/mods/sheet-side

The upstream project is licensed under Apache License 2.0; see `LICENSE`.
The upstream repository has no root `NOTICE` file at this commit.
The six upstream mod files matched the installed Herdr 0.1.21 files byte
for byte before modification. Only `main.js` and `spaces.js` were modified:
overlay self-references target this mod, and the Spaces heading and add
controls use Creations terminology, including the per-machine empty rows.
The native Space model and actions remain in use. `creation-cli.js` holds
the shared adapter transport for Creations, Observations and Wick.
`linked-projects.js` adds the opt-in checkout list and native Space matching.
The upstream controls use icons from Herdr's `workspace-chrome`. The
Wick Dashboard button uses a custom Waystation icon, `icons/wick-dashboard.svg`,
traced with Potrace from an OpenAI-generated panel and spark design.
