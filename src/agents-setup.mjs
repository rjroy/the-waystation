import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { projectRecords } from "./work-query.mjs";

// The managed block is generated from this single content constant, never
// hand-edited per project. Bump the version in beginMarker when the content
// changes so stale blocks are replaced in place.
const beginMarker = "<!-- BEGIN PROJMAN INTEGRATION v:1 -->";
const endMarker = "<!-- END PROJMAN INTEGRATION -->";

const quickReference = [
  "- `projman_work()` — ready and in-progress work for the active project",
  "- `projman_refresh()` — current issues and knowledge",
  "- `projman_issue_find({query?, project?})` — find issues by ID or title, including blocked and closed ones",
  "- `projman_issue_get({id})` then `projman_issue_patch({id, revision, changes})` — read an issue, then edit or reparent it",
  "- `projman_issue_claim` — claim ready work atomically; release with its epoch and generation, or take over with `previousSession` and that token",
  "- `projman_issue_create` — create an issue in the active project",
  "- `projman_knowledge_get/add/patch/remove` — explicitly scoped project knowledge; patch and remove require the current revision",
  "- `projman_knowledge_import` — import source as a pending proposal for an assigned curator and independent reviewer; use `projman_knowledge_redispatch` if dispatch needs retrying",
];

export function agentsBlock() {
  return [
    beginMarker,
    "## Projman",
    "",
    "Project work for this repository is tracked in Projman. Mutations are",
    "scoped to the active project, and model inputs cannot override mutation",
    "authority. Where Beads (bd) is also present it remains the authoritative",
    "tracker; do not duplicate or drop work by tracking it in both places.",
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
    if (line.startsWith("<!-- BEGIN PROJMAN INTEGRATION")) begins.push(index);
    if (line.trim() === endMarker) ends.push(index);
  });
  let next;
  if (begins.length > 0 || ends.length > 0) {
    if (begins.length !== 1 || ends.length !== 1 || ends[0] <= begins[0]) {
      throw new Error(`Malformed Projman managed block in ${filePath}`);
    }
    next = [...lines.slice(0, begins[0]), ...blockLines, ...lines.slice(ends[0] + 1)].join("\n");
  } else {
    const body = existing === "" ? "" : `${existing.replace(/\n+$/, "")}\n\n`;
    next = `${body}${block}`;
  }
  // Collapse trailing newlines so repeated runs are byte-stable.
  next = next.replace(/\n+$/, "\n");
  if (next === existing) return "unchanged";
  const temporary = `${filePath}.projman-setup-${randomUUID()}.tmp`;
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
  if (!projects.length) throw new Error("No registered projects; run projman register <slug> <repository> first");
  for (const record of projects) {
    // A normal repository records <root>/.git as its common directory; a bare
    // repository or worktree records the Git directory itself, which has no
    // working-tree root to anchor AGENTS.md.
    const root = basename(record.common) === ".git" ? dirname(record.common) : record.common;
    const target = join(root, "AGENTS.md");
    console.log(`${record.slug}: ${writeAgentsBlock(target)} ${target}`);
  }
}
