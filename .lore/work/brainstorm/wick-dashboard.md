---
title: Wick’s dashboard
date: 2026-12-13
status: approved
tags: [wick, dashboard, project-management, creativity, editorial-memory]
---

# Wick’s dashboard

> Be inspirational, be inspired, be bold.

Wick, the Illumination Moth, gets to decide what to illuminate. Waystation is primarily a place to manage existing projects. It’s also a creative stopping place where you might discover where to go next. What would make you want to visit even when you have nothing you need to do?

This is a record of the brainstorm, not a specification. For V1, give Wick room to experiment before we decide what a good edition looks like. An occasional spectacular miss is worth risking if it gives us a few editions we couldn’t have imagined ourselves.

## One paragraph you can count on

Every visit starts with a one-paragraph briefing. If you only have a moment, you should come away with a sense of what’s happening across your projects and what matters most.

Below that, the page scrolls and Wick takes over. Wick picks the subjects, order, length, visual treatment and what to leave out. One day a single infographic might deserve most of the page. Another day three short observations might be plenty. Give Wick explicit permission to invent a way of showing something we never thought to ask for.

Aim for roughly **80% grounded in existing projects and 20% imagination**. Maybe that balance becomes configurable. Treat it as a tendency over time, not a quota that forces a creative suggestion onto every page. Wick should make it clear which observations come from project evidence and where speculation begins.

The imaginative part can be small. A question slipped in beside a project might be enough:

> You’ve spent considerable time building tools that help you capture knowledge. What would a tool designed to help you forget look like?

That’s an invitation, not another assignment. You could follow the thought, save it, turn it into an issue deliberately, or just keep scrolling.

## Things Wick might notice

These are sparks, not a menu of permanent widgets.

- **The shape of your attention.** Compare a month of recorded activity with stated priorities. Where do they diverge? What work might the activity record miss?
- **The ripple effect.** Draw the chain of work a small decision would unlock. The most useful next step might be nowhere near the top of a priority list.
- **An unexpected intersection.** Put two projects side by side. Are they solving the same problem from opposite directions? What could one borrow from the other?
- **The forgotten garden.** Revisit an abandoned idea because a constraint that once ruled it out has disappeared.
- **Alternate futures.** Sketch two plausible directions for a project that’s drifting from its original intent. Maybe the drift is the interesting part.
- **Room to breathe.** What could you stop doing? Which project is closer to finished than it feels?
- **The victory lap.** Show what recent work has made possible, including possibilities nobody has written into an issue.
- **The wildcard.** Ask a question that has no obvious connection to the backlog.

Heatmaps, constellations, dependency maps and timelines could help tell these stories. A visual vocabulary Wick can compose might keep rendering fast and safe. How much freedom would that leave for a genuinely new kind of infographic?

## How much of yesterday should Wick see?

We initially imagined Wick keeping threads of curiosity alive, revisiting concerns, changing its mind and following emerging connections. There’s an appealing continuity in that. There’s also a familiar failure mode: show an LLM yesterday’s work and it gives you yesterday again with a different coat of paint.

**Keep the project history. Question the value of editorial history.** An old project decision might be exactly the evidence Wick needs. Yesterday’s prose, conclusions and layout might only narrow its imagination.

For V1, try fresh eyes. Maybe Wick sees the previous day’s edition, maybe nothing at all. If repetition becomes a problem, one experiment would be to let Wick form ideas independently, then check a short list of recently covered topics during selection. That needn’t mean multiple model calls. Don’t build elaborate novelty scoring or a persistent curiosity system before seeing what actually goes wrong.

Freshness doesn’t require project activity. Looking at the same work as a historian, gardener, skeptic or artist can yield different questions. And if Wick independently rediscovers the same concern, that might be worth hearing again. It doesn’t make the concern true.

## Fast to open, quiet when closed

Opening the dashboard is the trigger. No scheduled generation, constant polling or model working away between visits. Opening it repeatedly shouldn’t mean paying for repeated reasoning.

One possibility is to treat the dashboard as a published edition:

1. Show the last saved edition immediately, clearly dated.
2. On open, cheaply check what changed and how recently Wick last published.
3. Use ordinary queries and calculations for counts, activity and chart data. Spend model effort on interpretation, connections and possibilities.
4. If a refresh is worthwhile, give Wick a bounded budget. Reuse unchanged project summaries or data, then save the new edition for the next visit.

Reusing whole sections might save more work but could quietly turn yesterday into a template. Reusing the evidence instead might be the better compromise. A later **Think deeper** action could let the reader explicitly request more effort.

Two questions remain: What appears on the very first open, when there’s no saved edition? And when nothing has changed, how often should an open give Wick a chance to surprise us anyway?

## Keep the experiment available for review

We want to be able to come back later and say something like:

> December 13th worked, December 14th didn’t, 16th was amazing, 17th was absolute garbage.

Those are examples of future feedback, not ratings of actual editions. We should be able to pull up those dates together and see what the reader saw, rather than ask a model to recreate it from today’s project data.

Preserve each published edition with its timestamp, wording, layout and visuals. Keep enough source context or stable references to understand what informed it, along with the model, generation settings, elapsed time and resource use. If several editions appeared on one day, make them distinguishable.

**The archive is for us to learn from. It doesn’t have to be Wick’s reading material.** Start by comparing actual editions in conversation. Was it the visual explanation, the unexpected connection, the timing, the restraint, or something else entirely? Leave ratings, automated preference learning and detailed controls until we know what we want to encourage.
