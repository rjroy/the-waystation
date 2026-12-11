# The Waystation
## Revised design brief

Status: exploratory design, ready for technical discovery and incremental implementation. This document records agreed direction and proposed architecture, not a verified implementation specification.

## 1. Purpose

**Repository:** https://github.com/rjroy/the-waystation (formerly `opencode-projman-plugin`). The existing repository is the basis for shared business logic and the OpenCode plugin, not a disposable prototype. Its current emphasis is task management; its longer-term purpose is centralized context associated with agents.

**Naming:** The Waystation names both the shared context and communication infrastructure and the human-facing experience, initially presented in Herdr. The Keeper is a provisional name for the contextual intelligence agent, not an approved product name.

This revision supersedes the earlier greenfield Studio Service proposal. Extend the existing system rather than creating a competing context store.

Create a personal creative engineering environment that supports AI-assisted development without imposing a rigid workflow or replacing the coding agent's native interface. Herdr-app is the initial presentation layer; OpenCode remains the primary conversational and execution environment.

The studio should reflect the creative process without requiring the creator to administer it. Human judgment, curiosity, and creative direction are central. Agents perform work and help discover and clarify intentions; intentions are not necessarily known at the outset and should not require manual tracking.

Two complementary conceptual models guide the design:

- **Envision → Explore → Decide → Experience → Refine:** modes of human creative engagement, not mandatory stages or navigation buttons. Movement is nonlinear and iterative.
- **Observe → Associate → Understand:** capabilities of the environment. Capture evidence, connect it to relevant work, and derive useful interpretations while preserving the distinction between evidence and inference.

## 2. Experience and visual identity

The initial experience should feel like a personal creative space, not an operations dashboard. A sophisticated engineering layout may be a separate future mode.

Use the existing Assume the Possible / The Guide personal brand: near-black and white, gold, signature blue (#538bd6), keystone arch and lantern imagery. Use existing brand assets where available; do not invent replacement branding. Typography should follow the existing brand where practical (IM Fell English SC for identity, Source Sans 3 for UI, optional Libre Baskerville for titles); preserve readable monospace terminal text.

Herdr's central terminal workspace remains intact, including native OpenCode TUI interaction, local and remote sessions, terminal tabs and ordinary shell terminals. Avoid custom header changes that compete with OS window chrome. Optional right-side panels and footer should earn their space through useful functionality; defer them initially. The first focus is the left sidebar.

## 3. The Waystation sidebar

Four sections form the intended experience. The ordering below prioritizes attention over background activity; it is a proposed default, not a fixed requirement.

```text
┌──────────────────────────────────┐
│ Assume the Possible              │
│ THE WAYSTATION                   │
├──────────────────────────────────┤
│ Creations                     +  │
│ ▸ Order of Last Resort           │
│   Shattered Worlds               │
│   Personal tooling               │
│ ▾ Paused (2)                     │
│   Borrowed Turns                 │
│   Shining Stars                  │
├──────────────────────────────────┤
│ Ready for you                 2  │
│ • Which enemy behavior to use?   │
│   Last Resort · Question         │
│ • Card implementation complete   │
│   Shattered Worlds · Unread      │
├──────────────────────────────────┤
│ Possibilities          2 working │
│ • Exploring encounter pacing     │
│   Last Resort · OpenCode         │
│ • Investigating SSH connection   │
│   Personal tooling · OpenCode    │
├──────────────────────────────────┤
│ Observations                  +  │
│ Opening deployment feels cramped │
│ Last Resort · Unresolved         │
└──────────────────────────────────┘
```

All sample states are illustrative.

### Creations — where work lives

Evolve Herdr Spaces rather than replace their navigation semantics. A space is a grouping of terminals, not necessarily a repository or project; a terminal is not necessarily an agent. In Slice 1, label the native list “Creations” in the Waystation profile while preserving ordinary terminals and all native Space operations. The profile owns a copy of the shipped sidebar mod at `herdr/mods/waystation-creations/`, so it can change the section's behavior in later slices without editing shipped Herdr files or affecting native layouts. For now the change is only to the label. Herdr-app 0.1.21 closes a Space when its last tab closes; it has no persistent Space-to-Creation association or paused-Space state. Defer independent Creation persistence and Paused state to a later slice. Do not introduce a separate local Creation store.

### Possibilities — work in motion

Display running agents associated with active creations. Lead with an evolving one-line description of the activity rather than the agent technology; show creation and harness as secondary context. Derive descriptions automatically from available session titles or Keeper interpretation. Do not require the user to maintain task names or intentions. Fall back to existing agent names/status when enrichment is unavailable.

### Ready for you — attention

Highlight agents that have questions or unread answers; distinguish blocked states if supported. Preserve direct navigation to the correct session. A waiting agent should move out of the background-working presentation into attention; if working and unread overlap, prioritize attention while retaining accurate running state. Do not infer a question or completion from mere inactivity. Later, richer items may include decisions, reviews and playable experiences. Verify existing Herdr semantics for unread, focus, acknowledgement and attention before implementing custom state.

### Observations — continuity

Capture ideas, questions, feedback, discoveries and defects. Observations are broader than open issues: they need not imply a problem or commitment to action. They can lead to exploration, refinement, a formal issue or no action. Start with manual capture and explicit creation association; later attach screenshots, game state, documents, selected regions and relevant session context. Preserve original observations separately from agent-generated interpretations. Extend Waystation with an observation entity distinct from tasks; reuse existing persistence conventions where appropriate. Exact schema and issue conversion semantics remain open.

## 4. Architecture

```mermaid
flowchart TD
    U[Creator] <--> H[Waystation layout in Herdr]
    H <--> S[Waystation service API and events]
    O1[OpenCode plugin - local] <--> S
    O2[OpenCode plugin - remote] <--> S
    C[Existing CLI] <--> S
    S <--> B[Existing Waystation business logic]
    B <--> D[(Markdown and Git durable context)]
    S <--> R[(Operational state)]
    S <--> K[Keeper - contextual intelligence]
    S <--> F[Future clients: Godot, browser, other harnesses]
```

### Existing foundation and migration

The repository README and documented workflows indicate project registration, a shared Markdown store, session-based issue ownership, revision/concurrency controls, knowledge curation and review, cross-session refresh, OpenCode integration and Git-backed persistence. These are documented capabilities, not independently verified source-level findings. The README describes a pilot; verify current implementation and any remaining Beads dependency before migration.

- **Herdr mod:** presentation, navigation and human interaction; preserve native terminal and agent functionality. Minimal business logic.
- **OpenCode plugin:** extend the existing plugin with instrumentation, session identity and communication. Preserve current tools and behavior.
- **Waystation service:** expose existing business logic through an authenticated API; coordinate shared mutations, event delivery, associations and queries. Remain usable without an LLM. Avoid duplicating task or knowledge stores.
- **Keeper:** interpret and synthesize creative activity, not orchestrate coding agents. Initially generate evolving one-line session descriptions. No initial authority to modify code, assign work or direct other agents.
- **CLI:** retain existing interfaces; migrate transport incrementally where appropriate.

In networked operation, the service should become the authority for shared state mutations. Investigate existing filesystem locks and revision checks before introducing a second writer or changing concurrency semantics. Preserve existing data and provide a reversible migration path.

### Domain model

| Entity | Meaning |
|---|---|
| Creation/project | Persistent creative endeavor, independent of running terminals |
| Session | Harness conversation, associated with machine and project |
| Observation | Raw idea, feedback, question or discovery; no commitment implied |
| Question | Unresolved uncertainty |
| Decision | Chosen direction, with provenance |
| Knowledge | Curated durable understanding |
| Task/issue | Commitment to perform work; retain existing lifecycle |
| Artifact | Reference to a document, image, build or other output |

These are candidate domain concepts, not a requirement to implement separate schemas for all of them now. An observation may lead to exploration, a decision and tasks, or simply be retained. Do not force everything into the issue system.

### Sidebar sources and identity

| Section | Source |
|---|---|
| Creations | Native Herdr Spaces in Slice 1; later, the Waystation project registry associated with Herdr Spaces |
| Possibilities | Native/harness session activity enriched with Waystation descriptions |
| Ready for you | Native Herdr attention state and verified Waystation attention events |
| Observations | Waystation persistent observations |

A project is not a space. A project can have multiple spaces on different machines or no active terminals; a space may contain unrelated shells. Explicitly associate project, machine, terminal and harness session identities. Do not assume paths or session titles uniquely identify them. Define authority and reconciliation for overlapping native and service state; do not duplicate attention items.

### Durable context versus operational state

Preserve existing Markdown/Git storage for durable project context, tasks and curated knowledge; extend it for observations and decisions as appropriate. Do not replace it with SQLite merely because a service is introduced.

Keep high-frequency operational state (session activity, heartbeats, unread markers, delivery state, temporary summaries) separate from Git-tracked knowledge. Runtime memory or SQLite are candidates, depending on recovery and persistence requirements. Do not commit every heartbeat. Retain current runtime and storage choices until technical discovery demonstrates a reason to change them.

### Evidence and interpretation

Maintain distinct representations of observed facts (session lifecycle, completed messages, user feedback), associations (machine, creation, repository, session, observation), and derived understanding (activity descriptions, candidate intentions, hypotheses). Mark inferred associations and retain provenance and timestamps. Derived information must not overwrite source facts or silently become authoritative. Prefer deterministic harness signals over LLM inference for operational state.

The Keeper produces ephemeral understanding automatically (evolving session descriptions) and may later propose durable understanding through the existing knowledge curation and acceptance mechanisms. Preserve conflicting claims and original evidence. Intent is discovered through interaction, not a required field the creator maintains.

### Remote-first operation

The Linux development desktop is the proposed service host. Local and remote Herdr clients consume shared state; OpenCode plugins publish from the machines where sessions actually run. Existing SSH terminal transport remains independent of application-level communication. Do not assume remote paths are locally readable or terminal paste is a reliable protocol.

HTTP JSON and SSE over authenticated Tailscale connectivity are proposed transports, not settled requirements. Reuse the repository's existing runtime where practical. Use a replaceable model provider adapter and event-triggered background jobs; avoid message brokers, vector databases and continuous LLM polling unless justified.

Design for stable identities, reconnect/reconciliation, stale/offline indicators, idempotent event ingestion and nonblocking plugin failures. Authenticate clients even on a private network. Minimize transcript collection and provider exposure; do not transmit credentials. Future inbound delivery must target the correct session and respect explicit user intent. Keep native terminal interaction functional when the service or Keeper is unavailable.

## 5. Incremental delivery

1. **The Waystation interface:** use the separately named `waystation` layout and compact branded sidebar header. Label the native Spaces list “Creations” through the profile-owned sidebar copy. Use the approved A.5 mark, The Guide palette and available brand typography; preserve the terminal workspace, native navigation, attention, and footer controls. No Waystation service is required. Keep versioned source under `herdr/` in this repository and deploy it reversibly to `~/.config/herdr-app/` without editing shipped files. Omit independent Creations, Paused groups, and Observations from Slice 1. Do not add a separate local Creation store. Validate in an isolated Herdr home first, then visually in the installed app and in daily use.
2. **Service:** inspect existing Waystation module boundaries and expose existing business logic through a minimal network API. Preserve current plugin/CLI behavior and durable data.
3. **Association:** correlate registered projects, machine identities, OpenCode sessions and Herdr terminals. Prove remote events reach local Herdr and reconnect safely.
4. **Awareness:** publish verified lifecycle and attention events. Reconcile native Herdr state. Verify explicitly initiated inbound delivery before relying on it.
5. **Keeper:** generate evolving one-line session descriptions from bounded context at meaningful events, such as completed turns. Fall back to native titles/status on failure.
6. **Observations:** manual capture, persistence, creation association and retrieval; distinguish observations from tasks.
7. **Contextual intelligence:** associate observations, propose interpretations and candidate durable knowledge using existing curation mechanisms.
8. **Rich interaction:** artifact presentation, document/image annotations, interactive decisions and Godot playtesting. Defer browser embedding and product execution integration until justified.

Each slice should deliver standalone value. Do not implement a comprehensive agent memory system before proving live remote session awareness. Do not build all phases at once.

## 6. Technical discovery before implementation

Inspect the installed versions and actual API contracts, not just assumptions from earlier discussion. Relevant starting points:

- Waystation (existing implementation): https://github.com/rjroy/the-waystation
- Herdr-app: https://github.com/herdrdev/herdr-app
- Customization guide: https://github.com/herdrdev/herdr-app/blob/master/defaults/AGENTS.md
- Herdr-core: https://github.com/herdrdev/herdr-core
- Cockpit (reference only): https://github.com/quaresc/cockpit
- Installed Herdr configuration and generated API declarations (previously identified under `~/.config/herdr-app/`, verify platform/version): `AGENTS.md`, `herdr.d.ts`, `gpui-kit.d.ts`, layouts and mods.

Audit Waystation source boundaries, existing storage formats, locking/revision semantics, knowledge acceptance, plugin hooks, CLI contracts and migration compatibility. Determine the smallest service extraction that preserves existing behavior. Verify layout/mod composition, styling and asset rendering; existing Spaces and Agents implementations; persistent paused spaces; native attention/unread semantics; mod networking or supported command-based transport; OpenCode v2 plugin hooks and session metadata; correlation between Herdr terminal identity and OpenCode session identity, including SSH; authentication, reconnect behavior and supported inbound message delivery. Verify customization reload and screenshot/check tooling against the installed version. Preserve shipped defaults and use separate custom files where supported.

Cockpit is useful as an architectural reference for rich agent output and contextual feedback, but is too opinionated and Claude Code-oriented for adoption as the foundation. Do not assume its remote support or copy its workflow wholesale.

## 7. Acceptance criteria for the first slice

- Native terminal interaction, space navigation and agent attention behavior remain functional for local and remote sessions.
- The sidebar visibly expresses the Waystation identity while retaining native Space operations, active work and attention behavior. “Creations” names the Space list in this profile; it does not imply persistent Creations or paused state in Herdr-app 0.1.21.
- Paused creations are represented if supported without inventing misleading runtime state; otherwise document the limitation and defer persistence.
- No manual task administration, mandatory creative stages, new orchestration, or dependency on a model/service for ordinary terminal use.
- Changes are reversible and do not overwrite shipped defaults where avoidable.

## 8. Open decisions and boundaries

The design does not yet settle the precise sidebar dimensions, artwork density, ordering, service protocol schema, identity mapping, model/provider, retention policy, observation storage, or delivery semantics. Herdr/OpenCode API capabilities and Windows/Linux remote behavior have not been verified against the installed versions. The service stack and ordering are proposed defaults. The Keeper name is provisional. The existing Waystation repository is the agreed foundation; service extraction, operational storage and domain extensions are proposals, not verified implementation requirements. The current brief is a design handoff, not authorization to implement every future capability.

Start by inspecting the installed Herdr customization surface and implementing the smallest useful visual/sidebar iteration. Report API limitations and deviations before expanding scope.
