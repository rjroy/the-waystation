# Set up The Waystation for OpenCode

You are my installation agent. **Perform the authorized setup, verify it, then tell me exactly how to launch it.** The goal is one OpenCode plugin installation that uses the Waystation authority over HTTPS for the Git projects I choose. It is not a Beads migration, tracker cutover, or authorization to expose a service.

The plugin ships as the npm package `the-waystation` from the public repository `https://github.com/rjroy/the-waystation`. OpenCode installs and manages plugin packages itself; this runbook uses its own plugin commands instead of hand-built tarballs.

**Install once, register many repositories.** Participating repos use the same plugin and HTTPS authority. The daemon owns the shared private Markdown store; OpenCode does not open it. A repo's slug selects its work context; it does not create a separate knowledge database. To onboard another repo, reuse the client installation and register the new slug on the authority. After registering, run the authority-local `waystation setup` to install the managed Waystation block in each registered repo's `AGENTS.md`. Do not repeat `waystation init` or install another plugin copy.

## 1. Resolve the inputs

- Plugin source: the public repository `https://github.com/rjroy/the-waystation`, installed at the approved release tag. Confirm the selected build implements this guide's HTTPS client contract; existing tags do not pick up later changes. A branch spec such as `#master` is a moving channel; use one only if I ask for it. If the repository is unreachable, ask for a verified artifact; do not install an unrelated npm package by name.
- Ask for the approved **HTTPS origin** and whether the plugin should pin one registered project or match each session’s GitHub `origin`. Confirm that the origin serves the intended store and the OpenCode host trusts its TLS certificate. If ingress is missing, stop and report what must be provisioned separately. Do not use a Unix socket, point OpenCode at the store, or change certificates, Serve, or access policy to make a client check pass.
- Ask me for the **Git repository path and project slug** for each project to register, unless I already supplied them. Slugs are lowercase letters and digits only; `global` is reserved. Use a new **disposable demo project** if I explicitly request a sandbox. Do not decide on my behalf that the plugin source repository is the first managed project.
- The plugin install location belongs to OpenCode; do not choose one by hand. If I also authorized authority setup, the **store** needs a private Git checkout of its own. Prefer `<private-checkout>/data`, for example `$HOME/.local/share/waystation/checkout/data`. **Never use `/tmp`, `node_modules`, or a managed project's working tree as the permanent store.** Tell me which paths you used.
- Preflight: Linux, Git **2.31+** (registration uses `git rev-parse --path-format=absolute`), `flock`, Node.js, npm, and OpenCode. Record their versions. The test suite runs against the installed OpenCode version; no supported-version range is declared. Node **26.13.1** and npm **11.20.0** were used for the package rehearsal. Do not silently replace an installed runtime, use `sudo`, or edit global OpenCode configuration.

## 2. Install the plugin

OpenCode installs plugin packages itself and records them in the global configuration. Set `WAYSTATION_RELEASE_TAG` to the approved compatible tag, then use OpenCode’s command:

```bash
spec="github:rjroy/the-waystation#${WAYSTATION_RELEASE_TAG:?Set the approved release tag}"
opencode plugin add "$spec"
```

The git spec is an npm-compatible git package spec: npm clones the repository at that tag, packs it (honouring the package's own `files` allowlist) and installs it. Confirm what landed and where:

```bash
opencode plugin list
```

**Stop on a mismatch.** The installed package must be named `the-waystation` at the approved version. If `plugin add` reports a different name or version, report it instead of accepting it. Do not point the configuration at a tarball or an unrelated scratch directory.

The command shims `waystation`, `waystation-backup` and `waystation-migrate` drive the store and the backups. If the install did not put them on `PATH`, install the same release globally:

```bash
npm install --global --ignore-scripts --no-audit --no-fund "$spec"
```

Record the installed version, the spec you installed from, the install path OpenCode reported and the shim paths. Do not overwrite an unrelated install or silently upgrade a different version.

## 3. Initialize once and register projects

Run this step on the authority only, if store administration was approved.
Skip it for a client-only installation with existing registrations.

Set `CHECKOUT` to the absolute private store checkout. If creating a new dedicated directory, initialize Git there, **without a remote**. Set `umask 077`. The backup model tracks `data/` on the checkout's branch, so ensure Git locally ignores the sibling control files `/.data.*` (use `.git/info/exclude` if necessary) and that `/data/` is **not** ignored. Verify `git -C "$CHECKOUT" check-ignore --no-index .data.waystation.lock` succeeds and `git -C "$CHECKOUT" check-ignore --no-index data/epoch` fails. Stop and report if control files or credentials would be tracked.

```bash
unset WAYSTATION_MODE WAYSTATION_SOCKET
export WAYSTATION_STORE="$CHECKOUT/data"
```

Keep `WAYSTATION_URL` set if the authority shell also runs application
commands. With no mode override, administration and backups use the explicit
store, while application commands use HTTPS only. A URL alone does not
authorize administration, and `WAYSTATION_MODE=service` blocks administration
and backups even with a store configured.

Run the commands below as `waystation` on `PATH`; if the shims are not on `PATH`, call them through the installed package's `bin/waystation.mjs` with `node`. If the store and its sibling control files do not exist, run `waystation init`. If an initialized store exists, **reuse it; do not run init again**. Inspect existing registrations before adding any. An unexpected partial store, conflicting slug, or registration pointing at another repository is a reason to stop and report, not to delete files. For each approved new registration:

```bash
waystation register "$SLUG" "$REPO"
```

## 4. Point OpenCode at the HTTPS authority

In the OpenCode configuration that governs the approved projects, merge
**one** object-form plugin entry with `serviceUrl`. Include `project` only
to pin it to one registered project. Otherwise, the service matches the GitHub
`origin` of the session checkout to a registration. The following is the
shape, not a literal hostname or tag to paste:

```json
{
  "plugins": [
    {
      "package": "github:rjroy/the-waystation#<approved-tag>",
      "options": { "serviceUrl": "https://waystation.example.ts.net" }
    }
  ]
}
```

To migrate an older client, replace `store` or `serviceSocket` with
`serviceUrl`, and remove inherited `WAYSTATION_SOCKET` and
`WAYSTATION_MODE=local` from the client process. `WAYSTATION_URL` and
`WAYSTATION_PROJECT` can supply defaults in the OpenCode host’s environment
when the corresponding plugin options are omitted. Exports in a separate
installer shell do not change a running host. Application CLI commands use
`WAYSTATION_URL` too, not `WAYSTATION_STORE`. Missing, invalid, or
unreachable HTTPS configuration does not select a local fallback.

The entry names the release by spec; do not substitute a path inside a
machine-specific package install directory. If I ask for the development
copy instead, use its own configuration and a disposable HTTPS authority.
OpenCode keeps the first plugin it loads under a given id and reads the
global configuration before the project's, so a second entry alongside the
release is reported as a duplicate.

Preserve existing plugins, settings and comments; back up existing configuration privately before editing. Inspect the actual config first and prefer the broadest file that already loads the plugin for every participating project (for example the global `~/.config/opencode/opencode.json`), so one entry covers all repos and no per-project duplication is needed. Do not replace a JSONC config with a second competing JSON file, duplicate the entry on rerun, or add a separate `/tui` entry. If the effective configuration can't be edited safely, explain why. Do not create launcher scripts or change login profiles; do not restart running sessions.

## 5. Verify and hand off

1. Run `opencode plugin list` and confirm the plugin resolves to `the-waystation` at the expected version, then start a **new** OpenCode session from a registered repository. Verify the primer names the expected slug. Invoke `waystation_help({topic:"issues"})` and `waystation_work()` as **host tools**, not shell commands. An empty work list is valid.
   When using automatic repository matching with at least two repositories registered, launch from each and confirm the primer changes slugs while the configuration uses the same HTTPS origin. From repo A, use `waystation_refresh({knowledgeRefs:[{scope:"beta",path:"guide.md"},{scope:"global",path:"guide.md"}]})` with the actual second slug and known paths. It should return the requested notes while the work list stays scoped to A. If those notes do not exist yet, a missing-reference result is expected; do not call that proof of reading content or seed the real store without permission.
2. Open `/waystation-work` in the terminal. Confirm the selected project and the **In progress** and **Ready** groups. If you cannot control the interactive host or no model is configured, report exactly which check remains manual and give me the keystrokes or prompt. Do not claim a config-file inspection is a host test. Do not send private project data to a new provider for verification.
3. Do not create a throwaway issue in my real store. Use a disposable project **and a separate disposable store** if a write smoke test is needed.
4. Report the installed plugin version and spec, install path, HTTPS origin, project scope, files changed, checks passed, and any manual check remaining. Include the store path only if you administered it. For rollback, explain how to remove only the new managed entry or restore the prior config. Leave the store, backups, and project data intact.

**Stop after the authorized setup.** Do not provision ingress, migrate live Beads data, change the authoritative tracker, commit or push, or configure a backup remote. Backups are Git-native and authority-local: `waystation-backup checkpoint` commits `data/` on the current branch; `waystation-backup push --remote <remote> --branch <branch>` publishes the current HEAD. Do not schedule or run either without explicit instruction.
