---
title: Shared project management for OpenCode agents
date: 2026-11-23
status: approved
tags: [opencode-plugin, issues, knowledge, cross-project]
---

# Shared project management for OpenCode agents

An agent working in any registered repository should have access to the same project management tools. Target OpenCode 2.4+. Store the authoritative project management data as Markdown files in the plugin's repository, not as separate databases in each project. The eventual goal is to replace Beads, not to switch trackers before the replacement is ready.

This is a private tool for one trusted operator managing hobby projects across several repositories. It is not a team tracker. Agents may read across projects; project scope is for finding relevant work and avoiding accidental writes, not for isolating different users. Any claim mechanism would coordinate the operator's agent sessions, not assign work to teammates.

Agent sessions share one writable local checkout. GitHub is a backup destination, not a second source of edits or a multi-machine synchronization service.

## Issues: distinguish identity, ownership, and hierarchy

Each project repository has a defined, unique slug. Project slugs are case-insensitive and stored in lowercase using only `a-z` and `0-9`. For example, `Game2` and `game2` identify the same project; `game-2` is not a valid slug.

A new root issue gets `<project-slug>-<uid>`. The UID is exactly three characters from `a-z` and `0-9`, so `game2-a3a` is valid. A new child gets its parent's ID followed by `.N`, numbered from 1. Any issue can have children at any depth, so `game2-a3a.1.1` is a valid grandchild ID.

An ID is permanent. The owning project and current parent are explicit properties, not values inferred by parsing the ID. Reparenting `proj-a3a.1` leaves its ID, and references to it, unchanged. This means allocating a child number from the *current* child count alone is unsafe: after `.1` moves away, the next child cannot also be `.1`.

An issue has a name, description, notes, and a required status of `open`, `in-progress`, or `closed`. Priority is optional: `P1` through `P4`. Status, name, description, notes, priority, and parent can all change. A list of blocker IDs names the issues this one depends on. Its type describes the work, not its position in the tree: an `epic` calls for decomposition, a `task` adds or changes functionality, and a `bug` corrects unexpected behavior.

## Knowledge: distinguish filing from deciding what is true

A knowledge item has a project, path, name, Markdown data, and `created-at`, `edited-at`, and `reviewed-at` timestamps. The `global` project value means the item belongs to no particular project. Add, patch, and remove operate on identified items. Import takes only `project` and `data`: the caller supplies the material and a knowledge-base agent decides where and how to file it.

The knowledge-base agent may review items for contradictions and reorganize material, but restructuring must preserve meaning. Its edits remain proposals until a different agent checks them against the source and approves them. The curator can revise a rejected proposal and resubmit it. If the sources themselves disagree, preserve both claims and ask the operator to resolve the contradiction.

## Session experience

At session start, prime the agent to use Projman in the current project. Show how to get started and discover the relevant tools, not the whole manual or the entire shared store. A useful first interaction would let an agent identify its project and find available work, then get detailed help on dependencies or knowledge curation only when needed.

Refreshing project context is part of normal use, not just disaster recovery. An agent can ask to refresh its view in the current conversation, including when the operator resumes a months-old session after other sessions have changed the project. It should consult the current store rather than treat remembered issue status, claims, or knowledge as current. A refresh does not require starting a new chat and must not silently overwrite other sessions' work.

The OpenCode TUI should show the active project's work in two groups:

1. **In progress:** show every `in-progress` issue for the project first, even if it has a blocker.
2. **Ready:** show `open` issues with no unresolved blockers, ordered by priority (`P1` first through `P4`). A closed blocker no longer prevents an open issue from appearing here.

Closed issues and blocked open issues appear in neither group. TUI placement, the position of issues without a priority, and tie-breaking within a priority are design details.

## Proposed defaults to discuss

- Keep the three statuses. Derive “blocked” from unresolved blocker IDs. Keep a claim separate from status and make claiming atomic so two sessions cannot both win. Decide how to identify a claimant and release an abandoned claim.
- Default writes to the current project. Treat cross-project transfers and global edits as explicit operations rather than side effects. Decide whether a transfer includes descendants.
- Never reuse an issued child number. Reserve `global` rather than allowing it as a project slug. Decide how clones and worktrees resolve to the same project.
- Start knowledge maintenance with duplicate detection, broken-link checks, and surfacing contradictions.
- Separate local Git history from publishing. Consider opt-in commits scoped to Projman data; do not include unrelated staged code. Configure GitHub pushes separately, only for a destination permitted to receive every included project's data. On conflicting edits, preserve both versions and report the conflict rather than overwriting either.
