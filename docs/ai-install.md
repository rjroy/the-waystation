# Install Projman locally for me

You are my installation agent. **Perform the setup, verify it, then tell me exactly how to launch it.** Do not just summarize this document. The goal is one local OpenCode plugin installation and one shared private Markdown store for the Git projects I choose. It is not a Beads migration or a tracker cutover.

**Install once, register many repositories.** Every participating repo loads the same installed package and uses the exact same absolute `PROJMAN_STORE`. A repo's slug selects its default work context; it does not create a private knowledge database. To onboard a second repo, reuse the existing prefix, config entry and store, register the new slug and make sure that repo's sessions load the plugin. Do not repeat `projman init` or install another copy. After registering, run `projman setup` to install the managed Projman block in each registered repo's `AGENTS.md`; it is idempotent and safe to re-run.

## 1. Resolve the inputs

- Source checkout on the development machine: `/home/rjroy/Projects/development/opencode-projman-plugin`. The verified release checkpoint is `8019b36` on `feat/projman-readiness`. If this path is absent, ask for the checkout or verified tarball; do not install an unrelated npm package by name.
- Ask me for the **Git repository path and project slug** for each project to register, unless I already supplied them. Slugs are lowercase letters and digits only; `global` is reserved. Use a new **disposable demo project** if I explicitly request a sandbox. Do not decide on my behalf that the plugin source repository is the first managed project.
- Use a user-owned install prefix, for example `$HOME/.local/share/projman/install`. For the store, prefer `<private-plugin-checkout>/data`. On the development machine this can be the source checkout above. If no suitable private checkout exists, create a dedicated local Git directory such as `$HOME/.local/share/projman/checkout` and use its `data/`. **Never use `/tmp`, `node_modules`, or a managed project's working tree as the permanent store.** Tell me which paths you used.
- Preflight: Linux, Git **2.31+** (registration uses `git rev-parse --path-format=absolute`), `flock`, Node.js, npm, and OpenCode. Record their versions. The test suite runs against the installed OpenCode version; no supported-version range is declared. Node **26.13.1** and npm **11.20.0** were used for the package rehearsal. Do not silently replace an installed runtime, use `sudo`, or edit global OpenCode configuration.

## 2. Install the verified package

Use the local release archive if available:

```text
/tmp/opencode/projman-local-release/opencode-projman-plugin-0.1.0.tgz
SHA-256: e4b7b5fc618c3e6933c6f25f410f737e0cbd3f92830537e10ab0640add8b7e7d
```

Check `sha256sum` before use. **Stop on a mismatch.** If the archive has expired, build from the verified commit without switching branches or including working-tree changes. For example, in Bash, after setting `SOURCE` to the source checkout:

```bash
set -euo pipefail
umask 077
BUILD="$(mktemp -d)"
mkdir "$BUILD/src"
git -C "$SOURCE" archive 8019b36 | tar -x -C "$BUILD/src"
(cd "$BUILD/src" && npm pack --ignore-scripts --pack-destination "$BUILD")
TARBALL="$BUILD/opencode-projman-plugin-0.1.0.tgz"
sha256sum "$TARBALL"
```

Record a locally rebuilt archive's checksum and provenance; do not represent it as the retained archive unless its hash matches. Inspect `tar -tzf "$TARBALL"`: expect package metadata, README, runtime `src/` files and CLI `bin/` files, not `.env`, `.git`, `.beads`, `data/`, or credentials.

Set `PREFIX` to the absolute install prefix and `TARBALL` to the verified or rebuilt archive. Use a fresh prefix, or verify an existing install is the intended one. Do not overwrite an unrelated install or silently upgrade a different version.

```bash
mkdir -p "$PREFIX"
npm install --prefix "$PREFIX" --ignore-scripts --no-audit --no-fund "$TARBALL"
BIN="$PREFIX/node_modules/.bin"
PLUGIN="$PREFIX/node_modules/opencode-projman-plugin"
for cmd in projman projman-backup projman-migrate; do
  test -x "$BIN/$cmd"
done
```

## 3. Initialize once and register projects

Set `CHECKOUT` to the absolute private store checkout. If creating a new dedicated directory, initialize Git there, **without a remote**. Set `umask 077`. The backup model tracks `data/` on the checkout's branch, so ensure Git locally ignores the sibling control files `/.data.*` (use `.git/info/exclude` if necessary) and that `/data/` is **not** ignored. Verify `git -C "$CHECKOUT" check-ignore --no-index .data.projman.lock` succeeds and `git -C "$CHECKOUT" check-ignore --no-index data/epoch` fails. Stop and report if control files or credentials would be tracked.

```bash
export PROJMAN_STORE="$CHECKOUT/data"
```

If the store and its sibling control files do not exist, run `"$BIN/projman" init`. If an initialized store exists, **reuse it; do not run init again**. Inspect existing registrations before adding any. An unexpected partial store, conflicting slug, or registration pointing at another repository is a reason to stop and report, not to delete files. For each approved new registration:

```bash
"$BIN/projman" register "$SLUG" "$REPO"
```

## 4. Load the plugin and make the store reachable from every session

In the OpenCode configuration that governs the approved projects, merge **one** object-form plugin entry with the plugin's `store` option. The host service process has a fixed environment, so an exported variable in an installer shell can **not** reach a future session; the plugin reads its store from this config option, with `PROJMAN_STORE` remaining the channel for CLI commands. The following is the shape, not a literal path to paste:

```json
{
  "plugins": [
    {
      "package": "/absolute/install/prefix/node_modules/opencode-projman-plugin",
      "options": { "store": "/absolute/store/checkout/data" }
    }
  ]
}
```

Preserve existing plugins, settings and comments; back up existing configuration privately before editing. Inspect the actual config first and prefer the broadest file that already loads the plugin for every participating project (for example the global `~/.config/opencode/opencode.json`), so one entry covers all repos and no per-project duplication is needed. Do not replace a JSONC config with a second competing JSON file, duplicate the entry on rerun, or add a separate `/tui` entry. If the effective configuration can't be edited safely, explain why. Do not create launcher scripts or change login profiles; do not restart running sessions.

## 5. Verify and hand off

1. Start a **new** OpenCode session from a registered repository. Verify the primer names the expected slug. Invoke `projman_help({topic:"issues"})` and `projman_work()` as **host tools**, not shell commands. An empty work list is valid.
   When at least two repositories are registered, launch from each and confirm the primer changes slugs but the config entry uses the same store. From repo A, use `projman_refresh({knowledgeRefs:[{scope:"beta",path:"guide.md"},{scope:"global",path:"guide.md"}]})` with the actual second slug and known paths. It should return the requested notes while the work list stays scoped to A. If those notes do not exist yet, a missing-reference result is expected; do not call that proof of reading content or seed the real store without permission.
2. Open `/projman-work` in the terminal. Confirm the selected project and the **In progress** and **Ready** groups. If you cannot control the interactive host or no model is configured, report exactly which check remains manual and give me the keystrokes or prompt. Do not claim a config-file inspection is a host test. Do not send private project data to a new provider for verification.
3. Do not create a throwaway issue in my real store. Use a disposable project **and a separate disposable store** if a write smoke test is needed.
4. Report: package version/checksum, install and store paths, registered slugs, files changed, checks passed, and any manual check remaining. For rollback, explain how to remove **only** the new plugin entry or restore the prior config. Leave the store, backups and project data intact.

**Stop after local setup.** Do not migrate live Beads data, change the authoritative tracker, commit or push, or configure a backup remote. Ordinary same-chat refresh needs no special recovery action. Backups are Git-native: `projman-backup checkpoint` commits `data/` on the current branch when I ask for it; `projman-backup push --remote <remote> --branch <branch>` publishes the current HEAD only when I ask for it. Do not schedule or run either automatically without my explicit instruction.
