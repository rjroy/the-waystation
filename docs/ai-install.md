# Install The Waystation locally for me

You are my installation agent. **Perform the setup, verify it, then tell me exactly how to launch it.** Do not just summarize this document. The goal is one local OpenCode plugin installation and one shared private Markdown store for the Git projects I choose. It is not a Beads migration or a tracker cutover.

The plugin ships as the npm package `the-waystation` from the public repository `https://github.com/rjroy/the-waystation`. OpenCode installs and manages plugin packages itself; this runbook uses its own plugin commands instead of hand-built tarballs.

**Install once, register many repositories.** Every participating repo loads the same installed package and uses the exact same absolute `WAYSTATION_STORE`. A repo's slug selects its default work context; it does not create a private knowledge database. To onboard a second repo, reuse the same installation, config entry and store, register the new slug and make sure that repo's sessions load the plugin. Do not repeat `waystation init` or install another copy. After registering, run `waystation setup` to install the managed Waystation block in each registered repo's `AGENTS.md`; it is idempotent and safe to re-run.

## 1. Resolve the inputs

- Plugin source: the public repository `https://github.com/rjroy/the-waystation`, installed at the release tag I name (currently `v1.2.0`). A tag is pinned and never moves; a branch spec such as `#master` is a range OpenCode updates on its own, so use one only if I ask for a moving channel. The development checkout at `/home/rjroy/Projects/development/the-waystation` is only needed for development, not for this install. If the repository is unreachable, ask for a verified tarball; do not install an unrelated npm package by name.
- Ask me for the **Git repository path and project slug** for each project to register, unless I already supplied them. Slugs are lowercase letters and digits only; `global` is reserved. Use a new **disposable demo project** if I explicitly request a sandbox. Do not decide on my behalf that the plugin source repository is the first managed project.
- The plugin install location belongs to OpenCode; do not choose one by hand. The **store** needs a private Git checkout of its own. Prefer `<private-checkout>/data`. On the development machine that is `$HOME/.local/share/waystation/checkout/data`. If no suitable private checkout exists, create a dedicated local Git directory such as `$HOME/.local/share/waystation/checkout` and use its `data/`. **Never use `/tmp`, `node_modules`, or a managed project's working tree as the permanent store.** Tell me which paths you used.
- Preflight: Linux, Git **2.31+** (registration uses `git rev-parse --path-format=absolute`), `flock`, Node.js, npm, and OpenCode. Record their versions. The test suite runs against the installed OpenCode version; no supported-version range is declared. Node **26.13.1** and npm **11.20.0** were used for the package rehearsal. Do not silently replace an installed runtime, use `sudo`, or edit global OpenCode configuration.

## 2. Install the plugin

OpenCode installs plugin packages itself and records them in the global configuration. Use its own command instead of packing tarballs by hand:

```bash
opencode plugin add github:rjroy/the-waystation#v1.2.0
```

The git spec is an npm-compatible git package spec: npm clones the repository at that tag, packs it (honouring the package's own `files` allowlist) and installs it. Confirm what landed and where:

```bash
opencode plugin list
```

**Stop on a mismatch.** The installed package must be named `the-waystation` at version `1.1.0`. If `plugin add` reports a different name or version, the tag is not the release I meant; report it instead of accepting it. Do not point the configuration at a tarball or a scratch directory: OpenCode does not accept those as package targets.

The command shims `waystation`, `waystation-backup` and `waystation-migrate` drive the store and the backups. If the install did not put them on `PATH`, install the same release globally:

```bash
npm install --global --ignore-scripts --no-audit --no-fund "github:rjroy/the-waystation#v1.2.0"
```

Record the installed version, the spec you installed from, the install path OpenCode reported and the shim paths. Do not overwrite an unrelated install or silently upgrade a different version.

## 3. Initialize once and register projects

Set `CHECKOUT` to the absolute private store checkout. If creating a new dedicated directory, initialize Git there, **without a remote**. Set `umask 077`. The backup model tracks `data/` on the checkout's branch, so ensure Git locally ignores the sibling control files `/.data.*` (use `.git/info/exclude` if necessary) and that `/data/` is **not** ignored. Verify `git -C "$CHECKOUT" check-ignore --no-index .data.waystation.lock` succeeds and `git -C "$CHECKOUT" check-ignore --no-index data/epoch` fails. Stop and report if control files or credentials would be tracked.

```bash
export WAYSTATION_STORE="$CHECKOUT/data"
```

Run the commands below as `waystation` on `PATH`; if the shims are not on `PATH`, call them through the installed package's `bin/waystation.mjs` with `node`. If the store and its sibling control files do not exist, run `waystation init`. If an initialized store exists, **reuse it; do not run init again**. Inspect existing registrations before adding any. An unexpected partial store, conflicting slug, or registration pointing at another repository is a reason to stop and report, not to delete files. For each approved new registration:

```bash
waystation register "$SLUG" "$REPO"
```

## 4. Load the plugin and make the store reachable from every session

In the OpenCode configuration that governs the approved projects, merge **one** object-form plugin entry with the plugin's `store` option. The host service process has a fixed environment, so an exported variable in an installer shell can **not** reach a future session; the plugin reads its store from this config option, with `WAYSTATION_STORE` remaining the channel for CLI commands. The following is the shape, not a literal path to paste:

```json
{
  "plugins": [
    {
      "package": "github:rjroy/the-waystation#v1.2.0",
      "options": { "store": "/absolute/store/checkout/data" }
    }
  ]
}
```

The entry names the release by spec; do not substitute an absolute path into a machine-specific install directory. If I ask for the development copy of the plugin instead, do not add it to the same configuration: OpenCode keeps the first plugin it loads under a given id and reads the global configuration before the project's, so a second entry loads alongside the release and is reported as a duplicate. Give the development copy its own configuration scope whose plugin entry names the checkout and a disposable copy of the store.

Preserve existing plugins, settings and comments; back up existing configuration privately before editing. Inspect the actual config first and prefer the broadest file that already loads the plugin for every participating project (for example the global `~/.config/opencode/opencode.json`), so one entry covers all repos and no per-project duplication is needed. Do not replace a JSONC config with a second competing JSON file, duplicate the entry on rerun, or add a separate `/tui` entry. If the effective configuration can't be edited safely, explain why. Do not create launcher scripts or change login profiles; do not restart running sessions.

## 5. Verify and hand off

1. Run `opencode plugin list` and confirm the plugin resolves to `the-waystation` at the expected version, then start a **new** OpenCode session from a registered repository. Verify the primer names the expected slug. Invoke `waystation_help({topic:"issues"})` and `waystation_work()` as **host tools**, not shell commands. An empty work list is valid.
   When at least two repositories are registered, launch from each and confirm the primer changes slugs but the config entry uses the same store. From repo A, use `waystation_refresh({knowledgeRefs:[{scope:"beta",path:"guide.md"},{scope:"global",path:"guide.md"}]})` with the actual second slug and known paths. It should return the requested notes while the work list stays scoped to A. If those notes do not exist yet, a missing-reference result is expected; do not call that proof of reading content or seed the real store without permission.
2. Open `/waystation-work` in the terminal. Confirm the selected project and the **In progress** and **Ready** groups. If you cannot control the interactive host or no model is configured, report exactly which check remains manual and give me the keystrokes or prompt. Do not claim a config-file inspection is a host test. Do not send private project data to a new provider for verification.
3. Do not create a throwaway issue in my real store. Use a disposable project **and a separate disposable store** if a write smoke test is needed.
4. Report: the installed plugin version and the spec it came from, the install and store paths, registered slugs, files changed, checks passed, and any manual check remaining. For rollback, explain how to remove **only** the new plugin entry or restore the prior config; `opencode plugin remove github:rjroy/the-waystation#v1.2.0` removes the package and its entry. Leave the store, backups and project data intact.

**Stop after local setup.** Do not migrate live Beads data, change the authoritative tracker, commit or push, or configure a backup remote. Ordinary same-chat refresh needs no special recovery action. Backups are Git-native: `waystation-backup checkpoint` commits `data/` on the current branch when I ask for it; `waystation-backup push --remote <remote> --branch <branch>` publishes the current HEAD only when I ask for it. Do not schedule or run either automatically without my explicit instruction.
