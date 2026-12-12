import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [installed, operation, ...args] = process.argv.slice(2);
const load = (module) => import(pathToFileURL(join(installed, "src", module)).href);
const store = process.env.WAYSTATION_STORE;

async function seed() {
  const { encodeIssueWithDividers, validateIssueImage } = await load("issue-store.mjs");
  // Fixed IDs make ID order disagree with priority order and define a stable P1 tie.
  const rows = [
    {
      id: "alpha-090", priority: "P1", name: "First tied task",
      description: Array.from({ length: 100 }, (_, index) =>
        `SCROLL-LINE-${String(index + 1).padStart(3, "0")}`).join("\n"),
    },
    {
      id: "alpha-080", priority: "P1", name: "Earlier tied task",
      description: "Description for alpha-080.\n<!-- waystation:notes -->\nStill the description.",
      notes: "  Notes for alpha-080.\n\nSecond note line.  \n",
    },
    { id: "alpha-060", priority: "P2", name: "Second priority" },
    { id: "alpha-040", priority: "P3", name: "Third priority" },
    { id: "alpha-020", priority: "P4", name: "Fourth priority" },
    { id: "alpha-010", name: "No priority" },
    { id: "alpha-100", status: "in-progress", priority: "P3", name: "Paused task", blocked_by: ["beta-101"] },
    { id: "alpha-110", status: "in-progress", priority: "P2", name: "Ongoing task" },
    { id: "alpha-120", priority: "P1", name: "Waiting task", blocked_by: ["beta-101"] },
    { id: "alpha-130", status: "closed", priority: "P1", name: "Finished task" },
    { id: "beta-101", priority: "P2", name: "Remote blocker" },
    { id: "beta-110", status: "in-progress", priority: "P1", name: "Beta task" },
  ];
  const records = new Map(rows.map((row) => [row.id, {
    project: row.id.split("-")[0], type: "task", status: "open", priority: null,
    parent: null, blocked_by: [], claim: null, claim_generation: 0, description: "", notes: "",
    ...row,
  }]));
  const issues = join(store, "issues");
  mkdirSync(issues);
  const dividers = new Map();
  for (const issue of records.values()) {
    writeFileSync(join(issues, `${issue.id}.md`), encodeIssueWithDividers(issue, dividers));
  }
  assert.match(records.get("alpha-080").body_divider, /^\n<!-- waystation:notes:[a-f0-9-]+ -->\n$/);
  writeFileSync(join(store, "issued-ids.md"), `# Issued IDs\n${rows.map((row) => `- ${row.id}\n`).join("")}`);
  validateIssueImage(store);
}

if (operation === "seed") {
  await seed();
} else if (operation === "work") {
  const { snapshot } = await load("work-query.mjs");
  // Independent authority-side comparison for the result OpenCode receives over HTTPS.
  const { project, inProgress, ready } = snapshot(process.cwd());
  console.log(JSON.stringify({
    project,
    inProgress: inProgress.map(({ id, blocked }) => ({ id, blocked })),
    ready: ready.map(({ id }) => id),
  }));
} else if (operation === "update-blocker") {
  const [sessionID, status] = args;
  assert.ok(["closed", "open"].includes(status));
  const { sessionOperation } = await load("refresh.mjs");
  const location = process.cwd();
  const id = "beta-101";
  const before = sessionOperation(location, sessionID, "get", { id });
  assert.equal(before.project, "beta");
  assert.notEqual(before.status, status);
  const after = sessionOperation(location, sessionID, "patch", { id, revision: before.revision, changes: { status } });
  assert.equal(after.status, status);
  assert.equal(after.project, before.project);
  assert.notEqual(after.revision, before.revision);
  console.log(JSON.stringify({ pid: process.pid, location, sessionID, id, status, revision: after.revision }));
} else {
  throw new Error(`Unknown fixture operation: ${operation}`);
}
