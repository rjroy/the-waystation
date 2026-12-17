import { checkoutExcerpt, safePath } from "./dashboard-checkout.mjs";
import { redactDashboardText as redact } from "./dashboard-redaction.mjs";
import { IssueNotFoundError } from "./issue-store.mjs";
import { KnowledgeNotFoundError, readReviewedProjectKnowledgeLocked } from "./knowledge-store.mjs";
import { validKnowledgePath } from "./knowledge-transaction.mjs";
import { issueIdPattern } from "./store-init.mjs";

const excerptLimit = 4096;
const searchLeadLimit = 8;
const truncation = "[truncated] ";
const separator = " | ";
const validQuery = (query) => typeof query === "string" && query.length <= 256 &&
  !!query.trim() && !/[\p{Cc}\p{Cs}]/u.test(query);
export const magazineEvidencePathAllowed = (path) => safePath(path) && redact(path) === path;

// These wire identifiers are also stored in published Magazine citations.
export function validInvestigation(tool, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const { project, path, startLine, query, id } = input;
  if (typeof project !== "string" || !/^[a-z0-9]{1,252}$/.test(project) || project === "global" ||
      (path !== undefined && !safePath(path))) return false;
  const only = (...keys) => Object.keys(input).every((key) => key === "project" || keys.includes(key));
  switch (tool) {
    case "wick_dashboard_tree":
    case "wick_dashboard_git_diff": return only("path");
    case "wick_dashboard_read":
      return only("path", "startLine") && !!path &&
        (startLine === undefined || (Number.isSafeInteger(startLine) && startLine > 0));
    case "wick_dashboard_search": return only("path", "query") && validQuery(query);
    case "wick_dashboard_search_closed": return only("query") && validQuery(query);
    case "wick_dashboard_git_status":
    case "wick_dashboard_git_log":
    case "wick_dashboard_observations": return only();
    case "wick_dashboard_issue":
      return only("id") && typeof id === "string" && id.length <= 256 && issueIdPattern.test(id);
    case "wick_dashboard_knowledge": return only("path") && validKnowledgePath(path);
    default: return false;
  }
}

function truncate(text, limit = excerptLimit) {
  if (Buffer.byteLength(text) <= limit) return text;
  // Buffer.write stops before an incomplete UTF-8 code point.
  const buffer = Buffer.alloc(limit);
  const size = buffer.write(truncation + text);
  return buffer.toString("utf8", 0, size);
}

const visibleText = (text) => truncate(redact(text).replace(/\n/g, separator).trim());

function sourceResult({ tool, params: { project, path } }, excerpt) {
  return { source: { tool, ...(project && { project }), ...(path && { path }), excerpt } };
}

function result(request, text) {
  return sourceResult(request, visibleText(text));
}

function closedLead({ id, status, name, description }) {
  const header = redact(`${id} ${status} `);
  const titleLines = name.replace(/\r\n?/g, "\n").split("\n").length;
  // Redact both fields together, including a private key crossing fields.
  // Redaction preserves line boundaries so the title can be scored separately.
  const lines = redact(`${name}\n${typeof description === "string" ? description : ""}`).split("\n");
  const titleEnd = header.length + lines.slice(0, titleLines).join(separator).length;
  const text = (header + lines.join(separator)).trim();
  // Leave space for the response's match count. Match only what survives.
  const limit = excerptLimit - 128;
  const offset = Buffer.byteLength(text) > limit ? truncation.length : 0;
  const excerpt = truncate(text, limit);
  return {
    excerpt,
    title: excerpt.slice(offset + header.length, offset + titleEnd),
    description: excerpt.slice(offset + titleEnd + separator.length),
  };
}

function searchClosed(request, snapshot) {
  const { project, query: subject } = request.params;
  const query = subject.trim().toLowerCase();
  // The work index contains only frontmatter. Enumerate the authorized
  // project's full records without passing the model's query to issue find.
  const { issues } = snapshot.find({ project });
  const titleHits = [], descriptionHits = [];
  const observations = [];
  let count = 0;
  for (const issue of issues) {
    if (issue.project !== project || issue.status !== "closed") continue;
    const { excerpt, title, description } = closedLead(issue);
    const hits = title.toLowerCase().includes(query) ? titleHits :
      description.toLowerCase().includes(query) ? descriptionHits : null;
    if (!hits) continue;
    observations.push([issue.id, issue.revision]);
    count++;
    if (hits.length < searchLeadLimit) hits.push(excerpt);
  }
  let excerpt = `${count} matching closed issues`;
  let included = 0;
  for (const lead of [...titleHits, ...descriptionHits]) {
    if (included === searchLeadLimit) break;
    const next = excerpt + separator + lead;
    if (Buffer.byteLength(next) > excerptLimit) continue;
    excerpt = next;
    included++;
  }
  return { ...sourceResult(request, excerpt), observation: observations };
}

// Expose only excerpts from the authority's scope, never whole records.
export function investigateLocked(view, request) {
  try { return lookupLocked(view, request); }
  catch (error) {
    if (error instanceof IssueNotFoundError || error instanceof KnowledgeNotFoundError) return {};
    throw error;
  }
}

function lookupLocked(view, request) {
  const { tool, params: { project, path, id } } = request;
  if (!view.scope.projects.includes(project)) return {};
  switch (tool) {
    case "wick_dashboard_search_closed": return searchClosed(request, view.issueSnapshot);
    case "wick_dashboard_issue": {
      const issue = view.issueSnapshot.get(id);
      if (issue.id !== id || issue.project !== project) return {};
      return { ...result(request, `${id} ${issue.status} ${issue.name}\n${issue.description}`), observation: issue.revision };
    }
    case "wick_dashboard_observations": {
      const recent = [...view.issueSnapshot.values()]
        .filter((item) => item.project === project && item.status === "observation")
        .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.id.localeCompare(b.id))
        .slice(0, 16);
      return {
        ...result(request, recent.map((item) => `${item.id} ${item.name}`).join("\n")),
        observation: recent.map(({ id, name, created_at }) => [id, name, created_at]),
      };
    }
    case "wick_dashboard_knowledge": {
      const item = view.knowledgeSnapshot.get(project, path);
      if (!item) return {};
      const { revision, reviewDigest } = item.descriptor;
      return { ...sourceResult(request, item.excerpt), observation: [revision, reviewDigest] };
    }
    case "wick_dashboard_tree":
    case "wick_dashboard_read":
    case "wick_dashboard_search":
    case "wick_dashboard_git_diff":
    case "wick_dashboard_git_status":
    case "wick_dashboard_git_log": {
      const checkout = view.projects.find(({ slug }) => slug === project);
      return checkout?.github ? { checkout } : {};
    }
    default: return {};
  }
}

export function investigateCheckout(store, { checkout, archiveRoots, registrations }, request) {
  let identity;
  const text = checkoutExcerpt(store, archiveRoots, checkout, request.tool, request.params, redact,
    (value) => { identity = value; }, registrations);
  if (text === undefined) return {};
  return { ...result(request, text), observation: [identity ?? null, text] };
}

// One lock acquisition, including negative results. Keep only the approved
// visible text and its review identity, never the underlying knowledge body.
export function magazineKnowledgeSnapshotLocked(store, projects, eligible) {
  const entries = new Map();
  function get(project, path) {
    const paths = eligible.get(project);
    if (!paths?.has(path)) return;
    const key = `${project}\0${path}`;
    if (!entries.has(key)) {
      const item = readReviewedProjectKnowledgeLocked(store, projects, project, path, paths);
      let entry;
      if (item && magazineEvidencePathAllowed(item.path)) {
        const excerpt = visibleText(item.content);
        const descriptor = { path: item.path, revision: item.revision, reviewDigest: item.reviewDigest };
        entry = { descriptor, excerpt, searchText: `${item.path} ${excerpt}`.toLowerCase() };
      }
      entries.set(key, entry);
    }
    return entries.get(key);
  }
  return {
    get,
    index(project, paths, query) {
      const search = query?.trim().toLowerCase();
      const items = [];
      for (const path of paths) {
        const entry = get(project, path);
        if (entry && (!search || entry.searchText.includes(search))) items.push(entry.descriptor);
      }
      return items;
    },
  };
}
