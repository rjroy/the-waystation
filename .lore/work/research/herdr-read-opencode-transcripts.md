---
title: Reading opencode conversations from herdr (hc read limits and the transcript workaround)
date: 2026-12-09
status: completed
tags: [herdr, hc, opencode, tui, transcripts, orchestration, workaround]
---

# Reading opencode conversations from herdr

## Upshot

`hc read` cannot return the conversation of an opencode pane. On an opencode terminal it returns the rendered TUI frame (a picture of the UI), and any history request (`--lines N`) degrades to that same frame marked `complete: false` with no reason. The only reliable way to get opencode conversation content is to bypass herdr and ask opencode itself, which is server-backed and works from any directory:

```sh
opencode session export <sessionID>                              # full transcript as JSON
opencode api session.message.list --param sessionID=<sessionID>  # message list as JSON
```

The session id for a herdr-hosted opencode pane is already in herdr's own metadata: `hc get <t> --json` puts it in `foreground.argv` as `-s ses_...`.

Any project that supervises opencode agents running inside herdr should use the opencode CLI/API for content and use `hc` only for lifecycle (status, wait, send, interrupt).

## Environment measured

| Component | Version |
| --- | --- |
| `hc` (herdr-core) | 0.1.23 |
| herdr app (`herdr-client`) | 0.9.5 |
| opencode CLI | 2.5.1 (`@opencode/cli`) |
| terminal | ghostty 1.3.2-dev |
| opencode integration | `~/.config/opencode/herdr-tui-session.js`, `HERDR_INTEGRATION_VERSION=13` |

## How `hc read` works

`terminal.read` returns a `ReadResult` with three fields:

- `how`: `"screen"`, `"history"`, or `"stitched"`
- `complete`: false when part of what was asked for may be missing
- `why`: `"working"`, `"blocked"`, or `"error"`, null otherwise

There are three strategies:

| Strategy | Applies to | Result |
| --- | --- | --- |
| `history` | ordinary scrollback (a plain shell) | real history lines above the screen |
| `stitched` | a full-screen app, read by scrolling it and merging frames | merged frames |
| `screen` | fallback | the current frame only, `complete: false` |

A full-screen app has no terminal scrollback, so the only way to read above the visible frame is to make the app redraw earlier content. herdr does that by injecting scroll input into the app, capturing frames, merging them, then restoring the view. That is the `stitched` path.

The manual states the contract for the fallback: history reads while the status is `working`, `blocked` or `error` return only the screen immediately, marked incomplete with `why` set to that status, and no scroll input is sent.

## Why opencode is the hard case

opencode runs as a full-screen TUI on the alternate screen buffer, so there is no scrollback to read and `hc read` must fall back to screen scraping.

The opencode integration herdr installs (`~/.config/opencode/herdr-tui-session.js`) reports only *state* to herdr, never content. It sends `pane.report_agent_session` (selected session id) and `pane.report_agent` (state: idle, working, blocked) over the herdr socket. So herdr has no structured transcript source for opencode and must read pixels.

## Measured behavior

| Terminal | State | Request | Result |
| --- | --- | --- | --- |
| t18 | opencode idle | `--lines 1..500` | `how=screen complete=false why=null`, byte-identical output every time, 3596 chars |
| t1q | opencode idle | `--lines 120` | `how=screen complete=false why=null` |
| t2y | opencode at welcome screen | `--lines 100` | `how=stitched complete=true` |
| t2v | opencode working | `--lines 100` | `how=screen complete=false why=working` |
| t30 | opencode working | `--lines 100` | `how=screen complete=false why=working` |
| scratch `less -m` | bottom of a 400-line file | `--lines 80` | `how=screen complete=false why=null` |
| scratch bash | exited | `--lines 40` | `how=history complete=true` |

## The three surprising parts

### 1. `--lines N` never returns history for an opencode pane

N=1 and N=500 produce identical output. The stitch only reports success (`how=stitched`) when there is nothing above the view to scroll, which is why the opencode welcome screen succeeds and a real conversation does not. This is not opencode-specific: `less -m` with mouse reporting enabled fails the same way, so the harvest path in this core build fails for alternate-screen apps in general, not only for opencode.

### 2. `why` is null while `complete` is false

The schema documents `why` as "working, blocked or error", and the manual promises a screen-only read is marked incomplete with `why` set to that status. When the stitch fails, the result is `complete: false` with `why: null`, so a caller cannot distinguish "this app has no scrollback", "the stitch failed" from "the app could not be scrolled".

### 3. What you do get is a UI frame, not a transcript

The 147x39 frame of t18 was 3596 characters of sidebar chrome (the OMO-Slim panel, model list, MCP count), the prompt box, the status line, plus opencode's own path truncation (`…/order-of-last-…/battle-letter-badges`). The same session exported was 379 messages and 9.1 MB of JSON. During a turn, reads are gated by status (`why=working`), so only the current frame is available.

## Verified non-behaviors

A failed history read does not disturb the application:

- The view was restored exactly. Frames before and after a failed read on opencode and on `less` were byte-identical.
- No stray input reached the prompt. On a scratch opencode pane, text typed into the prompt survived a failed history read unchanged.
- Nothing was sent to the running session.

One loose observation: `hc keys <t> G` appeared to send lowercase `g` to `less` (which jumps to the first line, not the last). Not confirmed beyond that single case; treat uppercase key names as suspect.

## The workaround

### Map a herdr pane to an opencode session

```sh
hc get <t> --json | python3 -c "import json,sys; print(json.load(sys.stdin)['foreground'])"
# {"argv": [".../opencode.exe", "-s", "ses_dae9cf919ffeclWReMYW5ZXg2J"], "cwd": "/home/rjroy/Projects/games/order-of-last-resort", ...}
```

The `-s` argument is the session id. It is present when opencode was launched with an explicit session. Otherwise, list sessions and match on project path and title:

```sh
opencode api session.list          # JSON, newest first, with projectID, title, agent, model, time
opencode session list              # same idea, tabular: id, title, updated
```

`foreground.cwd` gives the project directory, and `hc get` also exposes a `title` of the form `OC | <session title>` that matches the opencode session title.

### Pull the transcript

```sh
opencode session export ses_dae9cf919ffeclWReMYW5ZXg2J > transcript.json
opencode session export ses_dae9cf919ffeclWReMYW5ZXg2J --sanitize      # redact transcript and file data
opencode api session.message.list --param sessionID=ses_dae9cf919ffeclWReMYW5ZXg2J
opencode api session.get --param sessionID=ses_dae9cf919ffeclWReMYW5ZXg2J   # cost, tokens, model
```

Both routes are server-backed, so they work from any working directory (verified from an unrelated directory).

Export shape: `{ "info": {...session metadata...}, "messages": [...] }` where each message carries `id`, `time`, `type` (`user`, `assistant`, `synthetic`, `compaction`), `agent`, `model`, `content`, `snapshot`, `finish`, `cost`, `tokens`.

Caveats:

- Exports are large (9.1 MB for a 379-message session). Filter or paginate before feeding them to a model.
- `opencode api <operation>` takes an OpenAPI operation id, not a raw path. `opencode api GET /session/<id>/message` returns the SPA HTML, not JSON, because the API lives under `/api/...`. Use `session.message.list` with `--param sessionID=...`.
- The API surface is described as experimental (`HttpApi surface for selected instance routes`).

### Other content routes

- For a plain shell, `hc read --lines N` works normally (`how=history`). If a project needs machine-readable agent output, redirect the agent's output to a file instead of scraping a TUI.
- `opencode run` (non-interactive) writes to stdout and can be captured directly.

## Upstream references

- The public repository `herdrdev/herdr` carries the older herdr app, not the core. The core's `crates/herdr-core/src/stitch.rs` is not public.
- The older public implementation shows the approach: `src/server/alt_screen_read.rs` injects mouse wheel events, probes the bottom, harvests by scrolling up, merges frames upward (`UpwardMerge::Advanced` / `Unchanged` / `Unaligned`), then restores the view, with a fallback to screen-only on any failure. `src/terminal/history_read.rs` covers the ordinary scrollback path.
- The installed core exposes `HC_STITCH_MS` (stitch timing budget) and the JSON-RPC surface via `hc schema`. `terminal.read` is method 12 in that schema.
- Raising `HC_STITCH_MS` to 15000 did not change the outcome for t1q, so the failure is not simply a timing budget.
- Candidate causes for the opencode failure, in order of likelihood: wheel events do not move the opencode viewport; or frames do not align because the fixed OMO-Slim sidebar changes every row, which would fail the overlap merge. Not proven, since the core source is not public.

## Implications for other projects

- A supervising agent should treat `hc read` on an opencode pane as a screenshot for a human, not as a transcript for reasoning.
- Pull content with `opencode session export` or `opencode api session.message.list` and keep `hc` for status, waiting, sending and interrupting.
- Do not rely on `hc read --lines` for opencode panes, and do not treat `complete: false` with `why: null` as a meaningful signal.
- If a project needs `hc read` itself to return opencode content, that is an upstream change in the core's stitch path, or a new content channel on the opencode integration that reports message content the way it already reports state.

## Reproduction

```sh
# frame vs transcript for one pane
hc get <t> --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(d['foreground']['argv'], d['foreground']['cwd'])"
hc read <t> --lines 100 --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(d['how'], d['complete'], d.get('why'), len(d['text']))"

# scratch alt-screen app for comparison
hc run --bg --name lesstest "less -m -R big.txt"
hc keys lesstest space            # page down
hc read lesstest --lines 80 --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(d['how'], d['complete'], d.get('why'))"
hc kill lesstest; hc rm lesstest
```

## Not verified

- Whether a newer `hc` core release fixes the alt-screen harvest. `hc update` swaps the binary, so it was not run. `hc -V` reports 0.1.23.
- Whether opencode responds to injected wheel events at all, and whether the sidebar is the cause of the merge failure.
- Behavior on macOS or Windows.
