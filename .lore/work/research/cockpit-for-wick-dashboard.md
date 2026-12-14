---
title: What Cockpit shows us about Wick’s dashboard
date: 2026-12-13
status: draft
tags: [cockpit, herdr, wick, dashboard]
related: [.lore/work/design/wick-dashboard.md]
---

# What Cockpit shows us about Wick’s dashboard

## Key Findings

Cockpit’s **Show** view is a closer technical reference for Wick than its **Home** dashboard. Show takes blocks supplied by an agent and draws them natively in Herdr. Home illustrates how to direct attention, but its live feeds and fixed board solve a different problem.

Keep the Waystation design. Add a small native chart to the first Herdr proof, before model integration. It can answer a question the text-only demonstration leaves open: can an edition stay legible and interactive in the space left beside a real sidebar, without fetching anything else?

## What to try

- **Let Wick choose the story and Herdr choose the geometry.** [Show dispatches blocks by type](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/show.js#L780-L798). [Its chart renderer](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/plot.js#L254-L271) reserves room for names and values on horizontal bars. Try “What would this unblock?” with long project names and a service-computed count of distinct issues freed by resolving each blocker. Count only visible issues with no other outstanding dependency. A zero is a real answer, not a missing observation.
- **Keep exploration local.** [Show separates chart data from hover, series visibility and zoom](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/show.js#L929-L955). Key transient state by edition and block. Selecting a bar could reveal captured issue references with a keyboard equivalent. No model call, new data request or mutation of the saved edition. Reset selection on edition switch.
- **Reflow rather than shrink.** [Home moves secondary material below the board](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/home.js#L771-L788). [Show can change diagram orientation](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/show.js#L957-L967). Measure the tab’s available width, not the monitor. For V1, a labeled list is preferable to a graph too small to read.
- **Distinguish the age of the facts from the outcome of an update.** [Cockpit’s freshness helper](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/fresh.js#L35-L65) pairs last-read information with specific failures. A Wick header could say “As of 08:42 · Refresh failed · Retry” while the page remains readable. A rate limit should show when to retry, not schedule another attempt.

## Where the analogy stops

Use a loading placeholder only when no edition is available. [Home distinguishes loading from a populated view](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/home.js#L605-L645). In Wick, once an edition is visible, a new publication changes the header until the reader chooses View. The page should not move under them.

[Home subscribes to several views and reloads events every minute](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/home.js#L118-L158). [Feed sharing](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/feed.js#L1-L18) deduplicates subscriptions within a window. Wick should deduplicate generation in Waystation across clients, not maintain subscriptions or heartbeat timers. Only open and manual refresh initiate work.

[Cockpit selects layout screens](https://github.com/quaresc/cockpit/blob/98f367e686fa007b089d83b9e1b287db57339cbe/app/mods/cockpit/screens.js#L78-L89). That does not prove mod-tab lifecycle or packaging in Waystation. Keep the ordinary workspace tab proof. Also exclude Show’s live command-backed blocks: Wick receives a bounded snapshot and emits only validated presentation choices.

## Evidence limits

Source review of [Cockpit’s app at `98f367e`](https://github.com/quaresc/cockpit/tree/98f367e686fa007b089d83b9e1b287db57339cbe/app), not a benchmark or a running-app test. Local `gpui-kit.d.ts` declares `PathBuilder` for native geometry. That makes richer charts plausible, not required. Verify the installed build with a simple bar and text fallback first. No Cockpit implementation or assets are needed.
