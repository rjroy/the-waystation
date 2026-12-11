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

Use the existing Assume the Possible / The Guide personal brand. Its approved core palette is Night (#031315), Parchment (#FEF6E1), Lantern (#EFB83F), and Horizon (#5E8BD6); the older #538bd6 value in this draft is superseded by the current brand specification. Use the approved A.5 mark for compact identity placements and existing assets only; do not invent replacement branding. Typography should follow the brand where practical (IM FELL English SC for identity, Source Sans 3 for UI, optional Libre Baskerville for editorial titles); preserve readable monospace terminal text.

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

The repository README and documented workflows indicate project registration, a shared Markdown store, session-based issue ownership, revision/concurrency controls, knowledge curation and review, cross-session refresh, OpenCode integration and Git-backed persistence. These are documented capabilities, not independently verified source-level findings. Verify current implementation before service extraction. Beads import or cutover is separate data-migration work, not a dependency of the Herdr UI slice; preserve support for other projects that still use Beads, and do not infer a live cutover from this design.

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

### Service-mediated multi-machine access

Keep one canonical writable Waystation checkout and store on the Linux development desktop. While networked mode is enabled, local and remote clients route shared mutations through the service, which is the single authority for that store. Do not allow direct local writes to bypass the service in networked mode or silently fall back to them if the service fails. Preserve existing direct plugin/CLI operation in an explicit local-only mode when no service is configured. Do not maintain independently writable store checkouts or synchronize copies between machines. Bind the service to localhost and expose it through Tailscale Serve as HTTPS on a unique port; do not bind the backend directly to a network interface. Keep the host-specific service unit and Tailscale Serve setup in `~/.dotfiles`, with service code and generic defaults in this repository. Git remains the durable context and backup mechanism, not the live multi-machine coordination transport. Existing SSH terminal transport remains independent of application-level communication. Do not assume remote paths are locally readable or terminal paste is a reliable protocol.

For local-only operation, rely on OS-user/socket permissions and the existing OpenCode host context; do not add a service login or per-project/per-session credentials. For networked operation, use Tailscale's authenticated user/device membership and ACLs as the client trust boundary for the operator's trusted machines. Discovery must verify how the service can validate that identity and bind machine/session/project context to the trusted host; projects and ephemeral sessions are not authentication principals. Add a separate service credential only if the service cannot rely on Tailscale identity/ACLs or the deployment later requires distinct user roles. HTTP JSON and SSE remain candidate transports. Reuse the repository's existing runtime where practical. Use a replaceable model provider adapter and event-triggered background jobs; avoid message brokers, vector databases and continuous LLM polling unless justified.

Design for stable identities, reconnect/reconciliation, stale/offline indicators, idempotent event ingestion and nonblocking plugin failures. Authorize at the trusted operator/device boundary, then associate requests with OpenCode/Herdr sessions and projects using host context rather than per-project or per-session login. Minimize transcript collection and provider exposure; do not transmit credentials. Future inbound delivery must target the correct session and respect explicit user intent. Keep native terminal interaction functional when the service or Keeper is unavailable.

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

## 6. Technical discovery by slice

The UI-first slice is independent of the Waystation network service. Do not gate it on service extraction or remote OpenCode integration.

### Before Slice 1: Herdr surface

The installed surface has been verified as Herdr-app 0.1.21 with herdr-core 0.1.23. Shipped layouts and mods are replaced on app start, so use uniquely named custom files and leave shipped files untouched.

- Layout/mod composition, styling and asset rendering, and the existing Spaces and Agents implementations.
- Herdr 0.1.21 has no persistent Space-to-Creation association or paused-Space state; keep native Space behavior under the Creations label and defer independent Creations.
- Native attention/unread semantics, customization reload, and screenshot/check tooling.
- Deploy only uniquely named files from `herdr/` to `~/.config/herdr-app/`; keep an explicit uninstall list and remove app-created `layouts/.state/waystation.json` on revert. Validate with `herdr-app check`, `herdr-app status`, and a live `herdr-app shot`; `check` alone does not validate layout rendering or asset paths.

Use an isolated `HERDR_APP_HOME` and separate `HC_SESSION` for initial visual iteration. The verified local loop can hot-reload custom files without restarting Herdr. Do not create temporary live spaces or blocked agents without user approval; remote machines are not configured in the current environment.

### Before Slice 2: Waystation service boundary

Audit Waystation source boundaries, existing storage formats, locking/revision semantics, knowledge acceptance, plugin hooks and CLI contracts. Determine the smallest service extraction that preserves existing behavior and existing Waystation data. Beads import or cutover is separate data-migration work unless separately authorized. Bind the service to localhost and expose it through Tailscale Serve as HTTPS on a unique port; keep the host-specific service unit and Serve setup in `~/.dotfiles`, and verify the required flags, lifecycle and identity context. Verify how the service can mediate remote mutations to the single authoritative checkout, including trusted caller context and concurrent access to the existing store.

### Before Slices 3–4: identity and event delivery

Verify OpenCode v2 plugin hooks and session metadata, and how a Herdr terminal identity maps to an OpenCode session identity, including over SSH. Reuse Herdr's existing system/machine/terminal IDs and OpenCode session IDs; verify their stability and availability rather than inventing replacements. Read-only access does not require an OpenCode session ID. Require a reliable session association for writes attributed to that session; if it is absent, keep the session unassociated and read-only until one is available. Do not infer identity from paths or titles. Verify lifecycle/attention event semantics, reconnection behavior and supported inbound delivery before relying on remote event delivery.

Relevant starting points:

- Waystation (existing implementation): https://github.com/rjroy/the-waystation
- Herdr-app: https://github.com/herdrdev/herdr-app
- Customization guide: https://github.com/herdrdev/herdr-app/blob/master/defaults/AGENTS.md
- Herdr-core: https://github.com/herdrdev/herdr-core
- Cockpit (reference only): https://github.com/quaresc/cockpit
- Installed Herdr configuration and generated API declarations under `~/.config/herdr-app/`: `AGENTS.md`, `herdr.d.ts`, `gpui-kit.d.ts`, layouts and mods.

Cockpit is useful as an architectural reference for rich agent output and contextual feedback, but is too opinionated and Claude Code-oriented for adoption as the foundation. Do not assume its remote support or copy its workflow wholesale.

## 7. Acceptance criteria for the first slice

- Native terminal interaction, space navigation and agent attention behavior remain functional for local and remote sessions.
- The sidebar visibly expresses the Waystation identity while retaining native Space operations, active work and attention behavior. “Creations” names the Space list in this profile; it does not imply persistent Creations or paused state in Herdr-app 0.1.21.
- Independent Creation and Paused state is deferred to the service slice; do not add a separate local Creation store.
- No manual task administration, mandatory creative stages, new orchestration, or dependency on a model/service for ordinary terminal use.
- Changes are reversible and do not overwrite shipped defaults where avoidable.

## 8. Open decisions and boundaries

The design does not yet settle the precise sidebar dimensions, artwork density, ordering, HTTP/SSE protocol details, Tailscale Serve flags/lifecycle, how the service consumes Tailscale user/device identity and ACLs, the host-to-session/project association, model/provider, retention policy, observation storage, or delivery semantics. Local-only mode adds no service login or per-project/per-session credentials; networked mode trusts authenticated Tailscale identity for the operator's devices. A separate service credential is a fallback only if Tailscale identity cannot be verified or distinct user roles are later required. The local Herdr customization surface is verified for Herdr-app 0.1.21; remote Herdr behavior, OpenCode API details and Windows/Linux behavior remain unverified. The service stack and ordering are proposed defaults. The Keeper name is provisional. The existing Waystation repository is the agreed foundation; service extraction, operational storage and domain extensions are proposals, not verified implementation requirements. The current brief is a design handoff, not authorization to implement every future capability.

Proceed with the branded, separately named Herdr layout/sidebar slice using the verified 0.1.21 contracts. Report remaining API limitations and deviations before expanding beyond that slice.
