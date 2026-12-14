---
title: Wick’s dashboard in Herdr
date: 2026-12-13
status: approved
tags: [wick, dashboard, herdr, opencode, editorial-design]
modules: [waystation-creations, wick, waystation-service]
related: [.lore/work/brainstorm/wick-dashboard.md]
---

# Wick’s dashboard in Herdr

**Decision:** Open a native Herdr mod tab from the Waystation sidebar. Waystation publishes dated, immutable editions using Wick’s existing OpenCode connection. Herdr displays the last good edition before asking whether to make another. Only opening the dashboard or pressing Refresh can start that work.

## What the reader sees

Add **Wick Dashboard** beside the existing Wick entry in the sidebar. Keep “What’s next?” as the quick per-project answer. Dashboard opens in the same area as terminal tabs, without replacing a shell or launching a browser. The tab belongs to a space, but its contents follow the configured Waystation service scope, not the focused terminal.

```text
Waystation        │  Terminal   Wick Dashboard ×
                  │
Wick Dashboard    │  Wick     All projects · Dec 13, 08:42     Refresh
What’s next?      │
                  │  One paragraph to catch up on what matters.
                  │
                  │  ↓ A single scrolling page composed by Wick
```

The header shows the actual scope, publication time and refresh state. The one-paragraph brief is the only fixed editorial element. Keep it useful even if the reader goes no further. Below it, Wick chooses the order, length, emphasis and combinations of text and infographics. Use Herdr’s theme, readable type, keyboard-accessible controls and a single scroll surface. Stack columns at narrow widths. Every chart has a text equivalent and labels independent of color.

The installed `herdr.d.ts` documents `tab.new` with `{name, space, mod, focus}`, `tab.select` and `panes()` with `mod` and `tab` (lines 64–67, 224–255). Use a distinct `wick-dashboard` mod. Find its pane among the active space’s tabs and select it, or create one. Identify it by mod, never by display name. Disable creation when there’s no ready space. Confirm this against the supported Herdr build in a disposable profile before building out the renderer. A dialog or side panel would not meet the workspace requirement.

## Give Wick a brief, not a template

> Be inspirational, be inspired, be bold. Start with what matters across the projects. Look for something the reader might have missed. Show why it matters. Experiment with how you tell that story. Leave out anything that doesn’t earn its place.

Aim for roughly 80% grounded project management and 20% imagination over time. Use this as prompt guidance, not a quota, score or V1 settings panel. A prompt can be one sentence, not an assignment. Distinguish evidence, interpretation and possibility. Never manufacture activity, turn speculation into an issue, or imply that issue counts measure effort.

One edition might trace the work a single decision unlocks. Another might put two projects side by side and ask what one could borrow from the other. A quiet day might warrant just the brief. Wick can invent arrangements and comparisons, not executable components. No previous dashboard, topic ledger or saved recommendation prose goes into the V1 prompt. A fresh reading of the same facts is legitimate.

## Open and Refresh

1. **Open** means the dashboard tab becomes selected, including a visible restored tab. Coalesce the sidebar click and selection into one event. Renders, app focus changes, hidden tabs, issue writes and the existing Wick worker’s scans never trigger generation. A click on an already selected dashboard just focuses it.
2. Read the latest eligible edition first. Paint it immediately on receipt, without a project scan or model call. Keep a displayed copy in tab memory only while its service and scope remain valid. On a cold start show the header and a short loading state. If the service confirms no edition exists, show “Wick is preparing the first briefing” while generating. An empty project inventory gets an honest empty state without a model call.
3. Request an **open** refresh. The service skips generation for an edition less than one hour old by default, configurable on the service. Otherwise give Wick one opportunity to reinterpret the current facts even if nothing changed. There is no expiry timer. **Refresh** bypasses freshness, not scope checks, resource limits or an existing run.
4. On success, show the first edition automatically. If there’s already something to read, keep it and its scroll position. Show **New edition ready · View** in the header. View switches to the new edition at the top. Reopening selects the latest. Never silently rearrange a page in use.
5. On failure, preserve the last valid edition for the same authorized scope, show its date and a short reason, and offer Refresh when appropriate. With no edition, show a retryable error instead of an endless spinner. If access changes or cannot be verified on reopen, clear the view. Never substitute another scope’s edition.

## Service boundary and completion

Extend the existing path from `herdr/mods/waystation-creations/creation-cli.js` through `bin/waystation-herdr.mjs`, `src/service-client.mjs` and the HTTPS routes in `src/service-socket.mjs`. Share the service configuration and selector validation. The following are proposed adapter operations, not existing APIs:

| Operation | Contract |
|---|---|
| `dashboard.latest` | Read only. Return resolved scope, latest eligible edition or null, availability and any matching active run with ID and deadline. An optional request ID also returns the recorded outcome for that scope or `unknown`. Never schedules work. |
| `dashboard.refresh` | Accept only `open` or `manual` plus a client request ID. Return `fresh`, `empty`, `deferred`, `busy`, or a started/joined run promptly. Every start and join returns the run ID and original service-issued deadline, including joins racing the initial read. Include latest edition ID to detect a publication racing the initial read. |
| `dashboard.wait` | Read only, scoped to a known run. Hold in the daemon outside the worker pool and store lock for at most two seconds total including scope lookup. Leave headroom under the HTTPS client’s five-second timeout (`src/service-client.mjs`). Return pending, published with edition ID, or a terminal reason. |

Use POST under `/v1/wick/dashboard/` with the operation suffix. **V1 is for a single trust domain.** Every client admitted by the service ingress is trusted to read the full portfolio, including history, and, when enabled, trigger bounded generation. Ingress does not identify individual applications. Do not enable this feature on a shared service requiring different rights per reader. A Herdr pin is a view filter, not a security boundary. Omitting it intentionally requests the full registered inventory.

The adapter always forwards its configured selector. Resolve aliases server-side and reject unknown, inconsistent or ambiguous selectors rather than silently widening them. Never accept project lists, prompts, models or checkout paths from the UI. A run ID grants no access. Check epoch and current membership on each live read and before publication. Historical lookup uses the separate archive rules below. Pinned snapshots include one canonical project only, excluding external blocker links and counts.

**Historical ownership follows capture time.** An issue transferred after capture remains part of that dated edition, including its prose, aggregates and replay, even if the transfer precedes publication. This is intentional under the all-project trust model. Show “As of” with capture time. Resolve any live drill-down against current ownership and suppress it outside the selected scope. New snapshots reflect transfers. Never recompute historical values or scan all issues on open.

Only while a known run is pending and the tab is selected, chain bounded waits until the run deadline. No idle polling. Stop on hide, close, configuration change or timeout. An already accepted run may finish once without a viewer. Reopen uses latest and joins any active run. On publication or a newer ID, read latest once and apply the display rules above. Ignore late replies using a view generation token tied to service URL, selector and tab lifetime.

Persist the scoped request-to-run mapping and deadline before acknowledging or starting inference, including joined requests. Share this small run record across service processes; retain outcomes for ten minutes after completion. On a lost acknowledgment or wait failure, reconcile once with `latest(requestId)`. Resume waiting for a confirmed active run even if there is no edition yet. For published work use latest; for abandoned or failed work show the reason. If no run or publication can be confirmed, stop the spinner, show “Update unconfirmed” and offer Refresh. Never silently resubmit. On recovery the publication record wins over stale run state.

## One bounded generation

Keep this separate from `src/wick-worker.mjs`’s periodic per-project reconciliation and latest-answer files. Reuse its store discipline and `bin/waystation-service.mjs`’s Wick enablement and model selection. Require explicit service-side dashboard opt-in for generation, enforce a service-wide rate limit and reject unknown fields. No dashboard operation mutates project work.

- **Admission.** Key by store epoch, effective access scope and canonical project membership. Join a matching active run before testing freshness. Serialize dashboard generation per store across service processes with an exclusive producer lock. Other scopes get busy, not a queue. Recheck eligibility under lock. Deduplicate request IDs for the run and a bounded retry window. Start with a one-minute minimum between starts per store, a five-minute automatic cooldown after failure, and a five-minute hard run deadline. Manual bypasses the automatic cooldown only. Return retry timing; never schedule a retry.
- **Evidence.** In a bounded service worker under the canonical store lock, capture a consistent inventory and issue projection. Include project names, counts by state, selected recent changes, active or blocked items and visible dependency edges with stable references. Use recorded timestamps only. Exclude raw notes, transcripts, credentials, private paths and unrelated knowledge. Compute chart values in the service. Give each project a compact summary before allocating detail fairly. Cap serialized evidence at 64 KiB; if necessary supply portfolio totals plus a clearly marked deterministic subset and coverage counts. Do not describe partial coverage as comprehensive. Release the store lock before inference.
- **Inference.** Factor the shared client discovery, provider/model selection, guard lifecycle, timeout and cleanup out of `src/wick-opencode.mjs`. Use one fresh protected session and one prompt per attempt. No per-project model fan-out, new provider credentials, automatic repair turns or fallback model. Treat all record text as untrusted data.
- **Isolation.** The current `src/wick-rpc.mjs` and `src/wick-guard.mjs` require a verified checkout and permit some reads. Do not run portfolio inference inside an arbitrary project’s context. Add a distinct snapshot-only guard mode using a service-owned neutral workspace explicitly bound by the host, with no project instructions, injected project context, tools, delegation, permissions or mutations. Keep the existing checkout checks unchanged for ordinary Wick. Prove this isolation on the shared host before enabling dashboard generation. If unsupported, defer and retain the saved edition rather than weakening the guard.
- **Publish.** Validate the complete response, reacquire the store lock briefly, recheck epoch, access, membership and run ownership, and reject stale results. Ordinary issue edits during inference need not restart it: label the evidence capture time. Discard on scope changes. A crashed producer leaves no partial publication; expire abandoned run state on the next request.

## Edition format and archive

Use a versioned JSON document, not model-authored HTML. The model supplies a plain-text brief and an ordered sequence of blocks. Start with headings, text, questions, comparisons, metric groups, native bars and dependency lists, with optional two-column grouping. Each factual block and the brief carry evidence references. Charts select named data series from the snapshot, never arbitrary model values. The renderer supplies source labels, numerical values and a visible “What if?” treatment for speculation.

Reject unknown types, invalid references, multiline briefs, unsafe targets, excessive nesting and oversized output before publication. Start with 32 blocks including children, one grouping level and 64 KiB of generated JSON. Use native text only, no remote assets, raw markup, shell commands or arbitrary links. Validate again at the client boundary. References help readers check claims; they cannot prove that prose is true.

Waystation stamps an opaque edition ID, scope, UTC capture and publication times, display timezone context, trigger, schema and renderer versions, model/variant, prompt version, generation duration and reported usage if available. Save the exact document, resolved chart data and bounded evidence projection. Keep each full response below the existing 1 MiB service limit. Record missing usage as unknown.

Store private immutable edition bundles beside the store, outside Git-backed canonical data, separately from disposable per-project Wick answers. Each bundle includes the run ID and the previous committed edition ID for its scope. Write and sync a temporary bundle, rename it atomically and sync its directory. Under the producer lock, atomically replace the scoped head file via a synced temporary file and sync its directory before acknowledging success.

**Archive identity outlives the generation key.** Within a store epoch use one stable portfolio head independent of membership. For pinned views, use separate project heads, resolving the current slug and its verified historical aliases to the same lineage across renames. Reject ambiguous lineage. Each edition retains its exact capture-time selector, canonical names and membership. Registration or rename changes the live generation key, not the archive chain. Latest reads only the appropriate head and bundle and returns no live edition on a key mismatch. The next publication links back to that head even when its membership differs.

**Commit means reachable from the durable head.** Authorized operator date/ID lookup walks that chain, never a directory listing. Require current portfolio access for portfolio history, or a currently verified matching project lineage for pinned history, within the same epoch. Never return portfolio history through a pin. Replay shows the original names and membership, not today’s inventory. A crash before head replacement leaves an unreachable orphan; the next publication links only to the recovered head. If durability is uncertain after replacement, reconcile from disk before reporting an outcome. Never link an orphan into history. No automatic expiry in V1; monitor archive size and document that canonical backups do not include it.

The review question is “Why did December 16 work when December 17 didn’t?” Preserve the actual words, order, visual composition and values, not a recipe for asking the model again. Retain versioned renderer support and presentation metadata for replay. Window size and theme may differ; this is not a pixel-identical screenshot. No archive browser, ratings, automated preference learning or past-edition prompt injection in V1.

Log request/run/edition IDs, trigger, scope fingerprint, freshness decision, joins, timings, byte counts, outcome and sanitized failure stage. Do not log issue text, prompts, model output, secrets or checkout paths.

## How we’ll know it works

| Check | Evidence needed before shipping |
|---|---|
| Herdr workspace | Include the mod in the explicit lists in `scripts/waystation-release.mjs`, `scripts/waystation-install.mjs` and `scripts/waystation-herdr.mjs`. Test the packaged archive in disposable profiles, both clean install and upgrade from today’s profile. Open twice, rename, switch spaces, resize, scroll and close. One mod tab per space, terminals intact. |
| Fast path | With a deliberately stalled model, paint the saved edition after one bounded read and before generation starts. Measure click-to-paint separately from generation. Verify zero model calls for fresh opens, idle time, ordinary edits and empty inventory. |
| Resource bounds | With a fake clock and controlled runner, race open/manual requests and multiple clients. Verify one run, rate limits, cross-process exclusion, deadline cleanup, no hidden waits and no automatic retries. |
| Reader continuity | Drop the first acknowledgment before any edition exists. Recover by request ID without a second generation. Test unknown runs, two-second pending waits over HTTPS, stale content, completion during reading, manual refresh, offline service, disabled Wick and switching scope mid-run. |
| Trust | Exercise unpinned portfolio access, invalid pins, aliases, removals, excluded blockers, hostile issue text, tool attempts and malformed documents. Transfer an issue during generation and after publication: preserve captured evidence, exclude it from subsequent old-project snapshots and prevent out-of-filter live navigation. |
| Replay | Publish A, interrupt B after bundle rename but before head replacement, restart and publish C the same day. Change underlying records. Date and ID lookup must return only A and C with original text, ordering, chart data and provenance, without invoking the model. |
| Portfolio changes | Publish portfolio and pinned editions, register another project, publish again, rename the original project and publish again. Before each new publication, reject stale live keys. Retrieve every committed portfolio edition by date and ID with its original membership. The renamed pin recovers only its own history through verified aliases. |

Extend the existing Herdr sidebar, adapter, service, Wick runner and worker test patterns with isolated fixtures. Verify the mod tab and neutral guarded session against real supported hosts in scratch environments. These are implementation gates, not claims of completed runtime testing.

**V1 boundary:** let Wick take editorial risks while the host controls access, cost, rendering and publication. Judge real editions together before adding more rules.
