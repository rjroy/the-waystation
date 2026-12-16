import { redactDashboardText } from "./dashboard-redaction.mjs";
import { readIssues } from "./work-query.mjs";

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
export const dashboardEvidenceBudget = 64 * 1024;
const counts = () => ({ open: 0, "in-progress": 0, closed: 0, blocked: 0 });
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// Titles are untrusted data, not instructions. Never forward issue bodies,
// observations, checkout metadata, claims, or unrecognized frontmatter.
function legacyTitle(value) {
  const clean = value.slice(0, 1024).replace(/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/(?:\w+:\/\/|(?<!\w)(?:~?\/|[a-z]:\\))\S+/giu, "[redacted]")
    .replace(/\b(?:bearer\s+|(?:\w*token|password|secret|api[_-]?key)\s*[:=]\s*|sk-|gh[pousr]_|github_pat_)\S+/giu, "[redacted]");
  return [...clean].slice(0, 256).join("").trim() || "[redacted]";
}

function publicationTitle(value) {
  let title = "";
  let remaining = 256;
  for (const character of redactDashboardText(value)) {
    if (remaining-- === 0) break;
    title += character === "\n" ? " " : character;
  }
  return title.trim() || "[redacted]";
}

function order(a, b) {
  // There is no reliable edit date. Recency means recorded creation only.
  const rank = (issue) => issue.status === "in-progress" ? 0 :
    issue.status === "closed" ? 3 : issue.blocked_by.length ? 1 : 2;
  return rank(a) - rank(b) || compare(b.created_at ?? "", a.created_at ?? "") || compare(a.id, b.id);
}

export function captureDashboardEvidence(store, projects, scope, budget = dashboardEvidenceBudget,
  { publicationVersion = 1 } = {}) {
  if (![1, 2].includes(publicationVersion)) throw new Error("Invalid dashboard publication version");
  const title = publicationVersion === 2 ? publicationTitle : legacyTitle;
  const inventory = new Map(projects.map((project) => [project.slug, project]));
  const groups = new Map(scope.projects.map((project) => [project, {
    summary: { project, name: title(inventory.get(project).name ?? project), counts: counts() }, rows: [],
  }]));
  const records = readIssues(store, projects);
  const totals = counts();
  let issueCount = 0;
  for (const item of records.values()) {
    const group = groups.get(item.project);
    if (!group || item.status === "observation") continue;
    const blocked_by = item.blocked_by.filter((id) => {
      const blocker = records.get(id);
      return groups.has(blocker.project) && ["open", "in-progress"].includes(blocker.status);
    }).sort();
    for (const tally of [group.summary.counts, totals]) {
      tally[item.status]++;
      if (item.status !== "closed" && blocked_by.length) tally.blocked++;
    }
    issueCount++;
    const { id, project, status, priority, created_at } = item;
    group.rows.push({ id, project, name: title(item.name), status, priority, created_at, blocked_by });
  }
  const coverage = { totalProjects: groups.size, totalIssues: issueCount, includedProjects: 0, includedIssues: 0, partial: false };
  const series = Object.keys(totals).map((id) => ({ id, unit: "issues", values: [] }));
  const evidence = { totals, coverage, projects: [], issues: [], series };
  // Reserve space for coverage digits; each row below includes its comma.
  let remaining = budget - bytes(evidence) - 32;
  function addIssue(row) {
    const cost = bytes(row) + 1;
    if (cost > remaining) return;
    evidence.issues.push(row);
    remaining -= cost;
  }
  const queues = [];
  for (const { summary, rows } of groups.values()) {
    const values = series.map(({ id }) => ({ label: summary.project, value: summary.counts[id] }));
    const cost = bytes(summary) + 1 + values.reduce((sum, value) => sum + bytes(value) + 1, 0);
    if (cost > remaining) {
      if (publicationVersion === 1) break;
      continue;
    }
    remaining -= cost;
    evidence.projects.push(summary);
    values.forEach((value, index) => series[index].values.push(value));
    if (!rows.length) continue;
    rows.sort(order);
    if (publicationVersion === 1) {
      queues.push(rows);
      continue;
    }
    // Offer a summary and one lead of each kind before revisiting any project.
    // Closed status makes an issue a lead, not evidence of a shipped change.
    const closed = rows.filter(({ status }) => status === "closed");
    const active = rows.filter(({ status }) => status !== "closed");
    for (const leads of [closed, active]) {
      if (leads.length) addIssue(leads[0]);
      if (leads.length > 1) queues.push(leads.slice(1));
    }
  }
  // Take one row per queue each round, dropping empty queues.
  for (let index = 0; queues.length; index++) {
    for (let q = 0; q < queues.length;) {
      addIssue(queues[q][index]);
      if (index + 1 === queues[q].length) queues.splice(q, 1);
      else q++;
    }
  }
  const included = new Set(evidence.issues.map(({ id }) => id));
  for (const issue of evidence.issues) issue.blocked_by = issue.blocked_by.filter((id) => included.has(id));
  coverage.includedProjects = evidence.projects.length;
  coverage.includedIssues = evidence.issues.length;
  coverage.partial = coverage.includedProjects !== groups.size || coverage.includedIssues !== issueCount;
  if (bytes(evidence) > budget) throw new Error("Dashboard evidence exceeded budget");
  return evidence;
}
