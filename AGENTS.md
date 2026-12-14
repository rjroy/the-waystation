# Agent Instructions

## Non-Interactive Shell Commands

**ALWAYS use non-interactive flags** with file operations to avoid hanging on confirmation prompts.

Shell commands like `cp`, `mv`, and `rm` may be aliased to include `-i` (interactive) mode on some systems, causing the agent to hang indefinitely waiting for y/n input.

**Use these forms instead:**
```bash
# Force overwrite without prompting
cp -f source dest           # NOT: cp source dest
mv -f source dest           # NOT: mv source dest
rm -f file                  # NOT: rm file

# For recursive operations
rm -rf directory            # NOT: rm -r directory
cp -rf source dest          # NOT: cp -r source dest
```

**Other commands that may prompt:**
- `scp` - use `-o BatchMode=yes` for non-interactive
- `ssh` - use `-o BatchMode=yes` to fail instead of prompting
- `apt-get` - use `-y` flag
- `brew` - use `HOMEBREW_NO_AUTO_UPDATE=1` env var

## CI, Releases, and Deployment

- **Routine execution:** Run documented test and deployment commands directly
  by default. An authorized deployment is routine, just like running a test.
  Do not involve Oracle just to run either command. Keep the required approval,
  plan review, and verification steps.
- **On failure:** Treat a failed test or deployment as a signal to diagnose
  and fix the underlying problem. Start with the documented command, not a
  custom wrapper. If a recurring step needs a workaround, fix the shared
  script or runbook and verify the documented command works without the
  workaround. If the agent's setup caused the failure, remove that setup
  rather than changing the project to accommodate it. Escalate only when a
  concrete blocker or consequential decision requires senior judgment.
- **Agent scratch space:** For manual gates, release rehearsals, and native
  Herdr/Wick checks, create a private `mktemp -d /tmp/opencode/ws-XXXXXXXX`
  directory. Keep copies, logs, disposable profiles, and nested fixtures
  inside it, never under `~` or `~/.cache`. Point `HOME`, `TMPDIR` and
  XDG profile paths into it for sandboxed processes. Register cleanup
  immediately with a trap or `finally`, and verify removal on failure too.
  Do not remove other sessions' directories.
- **CI:** Run `node scripts/waystation-test.mjs` for the focused local gate.
  [CI](.github/workflows/ci.yml) runs it on pull requests and pushes to
  `master`, then builds the release archive and smoke-tests it with the
  standalone installer in scratch space. See the [release runbook](docs/waystation-release.md)
  for dependencies and local build and smoke commands.
- **Publishing:** The [manual release workflow](.github/workflows/release.yml)
  requires a version tag that matches the workflow commit. It verifies the
  uploaded archive and checksum before promoting a draft GitHub Release.
  Merging, tagging, passing CI, and publishing are not deployment approval.
- **Deployment:** Treat each live host change as a separate, explicitly
  authorized operation. Use the [standalone installer](docs/waystation-installer.md)
  to stage, plan, apply, verify, or roll back. Dotfiles and Ansible
  orchestration must call the installer, not duplicate it. Use disposable
  environments for development and CI. Do not deploy to `gsai` or change
  live services or ingress as part of a test, merge, or release.
- **Remote Herdr clients:** Follow the [hc upgrade procedure](docs/herdr-remote-upgrades.md).
  Use the connected machine, stage before publishing, and never roll back
  solely because Herdr rewrites its own layout state.

<!-- BEGIN WAYSTATION INTEGRATION v:2 -->
## Waystation

Project work for this repository is tracked in Waystation. Mutations are
scoped to the active project, and model inputs cannot override mutation
authority. Use Waystation for all durable task tracking; do not duplicate or
drop work by tracking it in a parallel system.

### Quick Reference

- `waystation_work()` — ready and in-progress work for the active project
- `waystation_refresh()` — current issues and knowledge
- `waystation_issue_find({query?, project?})` — find issues by ID or title, including blocked and closed ones
- `waystation_issue_get({id})` then `waystation_issue_patch({id, revision, changes})` — read an issue, then edit or reparent it
- `waystation_issue_claim` — claim ready work atomically; release with its epoch and generation, or take over with `previousSession` and that token
- `waystation_issue_create` — create an issue in the active project
- `waystation_knowledge_get/add/patch/remove` — explicitly scoped project knowledge; patch and remove require the current revision
- `waystation_knowledge_import` — import source as a pending proposal for an assigned curator and independent reviewer; use `waystation_knowledge_redispatch` if dispatch needs retrying
<!-- END WAYSTATION INTEGRATION -->
