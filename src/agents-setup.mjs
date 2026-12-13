import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { projectRecords } from "./work-query.mjs";

// The managed block is generated from this single content constant, never
// hand-edited per project. Bump the version in beginMarker when the content
// changes so stale blocks are replaced in place.
const beginMarker = "<!-- BEGIN WAYSTATION INTEGRATION v:2 -->";
const endMarker = "<!-- END WAYSTATION INTEGRATION -->";
// Projects may still carry a block written under the tool's former name. The
// region detector accepts both generations so an existing legacy block is
// replaced in place instead of being appended to.
const beginPattern = /^<!-- BEGIN (?:WAYSTATION|PROJMAN) INTEGRATION/;
const endMarkers = new Set([endMarker, "<!-- END PROJMAN INTEGRATION -->"]);

const quickReference = [
  "- `waystation_work()` — ready and in-progress work for the active project",
  "- `waystation_refresh()` — current issues and knowledge",
  "- `waystation_issue_find({query?, project?})` — find issues by ID or title, including blocked and closed ones",
  "- `waystation_issue_get({id})` then `waystation_issue_patch({id, revision, changes})` — read an issue, then edit or reparent it",
  "- `waystation_issue_claim` — claim ready work atomically; release with its epoch and generation, or take over with `previousSession` and that token",
  "- `waystation_issue_create` — create an issue in the active project",
  "- `waystation_knowledge_get/add/patch/remove` — explicitly scoped project knowledge; patch and remove require the current revision",
  "- `waystation_knowledge_import` — import source as a pending proposal for an assigned curator and independent reviewer; use `waystation_knowledge_redispatch` if dispatch needs retrying",
];

export function agentsBlock() {
  return [
    beginMarker,
    "## Waystation",
    "",
    "Project work for this repository is tracked in Waystation. Mutations are",
    "scoped to the active project, and model inputs cannot override mutation",
    "authority. Use Waystation for all durable task tracking; do not duplicate or",
    "drop work by tracking it in a parallel system.",
    "",
    "### Quick Reference",
    "",
    ...quickReference,
    endMarker,
    "",
  ].join("\n");
}

// Write the managed block into an AGENTS.md file, creating it when missing,
// replacing the marked region when present, or appending otherwise. Returns
// "created", "updated", or "unchanged".
export function writeAgentsBlock(filePath) {
  let existing = "";
  try {
    existing = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const block = agentsBlock();
  const blockLines = block.split("\n");
  // The block string ends with a single newline; its split carries a trailing
  // empty element that must not stack with preserved trailing lines.
  if (blockLines[blockLines.length - 1] === "") blockLines.pop();
  const lines = existing === "" ? [] : existing.split("\n");
  const begins = [];
  const ends = [];
  lines.forEach((line, index) => {
    if (beginPattern.test(line)) begins.push(index);
    if (endMarkers.has(line.trim())) ends.push(index);
  });
  let next;
  if (begins.length > 0 || ends.length > 0) {
    // Exactly one region is allowed: one begin and the first end marker after
    // it. A stray end, a second begin or a begin without a following end is a
    // malformed block rather than something to guess at.
    if (begins.length !== 1) throw new Error(`Malformed Waystation managed block in ${filePath}`);
    const begin = begins[0];
    const end = ends.find((index) => index > begin);
    if (end === undefined) throw new Error(`Malformed Waystation managed block in ${filePath}`);
    next = [...lines.slice(0, begin), ...blockLines, ...lines.slice(end + 1)].join("\n");
  } else {
    const body = existing === "" ? "" : `${existing.replace(/\n+$/, "")}\n\n`;
    next = `${body}${block}`;
  }
  // Collapse trailing newlines so repeated runs are byte-stable.
  next = next.replace(/\n+$/, "\n");
  if (next === existing) return "unchanged";
  const temporary = `${filePath}.waystation-setup-${randomUUID()}.tmp`;
  writeFileSync(temporary, next, { mode: 0o644 });
  try {
    renameSync(temporary, filePath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* already gone */ }
    throw error;
  }
  return existing === "" ? "created" : "updated";
}

// Install the managed block in every registered project's AGENTS.md.
export function setupProjects(store) {
  const projects = projectRecords(store);
  if (!projects.length) throw new Error("No registered projects; run waystation register <slug> <repository> first");
  for (const record of projects) {
    // A normal repository records <root>/.git as its common directory; a bare
    // repository or worktree records the Git directory itself, which has no
    // working-tree root to anchor AGENTS.md.
    const root = basename(record.common) === ".git" ? dirname(record.common) : record.common;
    const target = join(root, "AGENTS.md");
    const label = record.name && record.name !== record.slug ? `${record.name} (${record.slug})` : record.slug;
    console.log(`${label}: ${writeAgentsBlock(target)} ${target}`);
  }
}
