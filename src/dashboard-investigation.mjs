import { checkoutExcerpt, safePath } from "./dashboard-checkout.mjs";
import { redactDashboardText as redact } from "./dashboard-redaction.mjs";
import { IssueNotFoundError, runIssueOperationLocked } from "./issue-store.mjs";
import { KnowledgeNotFoundError, readKnowledgeLocked, readReviewedProjectKnowledgeLocked } from "./knowledge-store.mjs";
import { uuidPattern, validKnowledgePath } from "./knowledge-transaction.mjs";
import { issueIdPattern } from "./store-init.mjs";
import { readIssues } from "./work-query.mjs";

const excerptLimit = 4096;
const searchLeadLimit = 8;
const truncation = "[truncated] ";
const separator = " | ";
const validQuery = (query) => typeof query === "string" && query.length <= 256 &&
  !!query.trim() && !/[\p{Cc}\p{Cs}]/u.test(query);
export const magazineEvidencePathAllowed = (path) => safePath(path) && redact(path) === path;

export function isDashboardHistoryTool(tool, publicationVersion) {
  return publicationVersion === 2 &&
    ["wick_dashboard_history", "wick_dashboard_edition", "wick_dashboard_prior_edition"].includes(tool);
}

export function validInvestigation(tool, input, publicationVersion = 1) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  if (tool === "wick_dashboard_prior_edition") return !Object.keys(input).length;
  if (tool === "wick_dashboard_history") return publicationVersion === 2 && !Object.keys(input).length;
  if (tool === "wick_dashboard_edition") {
    return publicationVersion === 2 && Object.keys(input).length === 1 && Object.hasOwn(input, "editionId") &&
      typeof input.editionId === "string" && uuidPattern.test(input.editionId);
  }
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
    case "wick_dashboard_search_closed":
      return publicationVersion === 2 && only("query") && validQuery(query);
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

function searchClosed(store, request, snapshot) {
  const { project, query: subject } = request.params;
  const query = subject.trim().toLowerCase();
  // The work index contains only frontmatter. Enumerate the authorized
  // project's full records without passing the model's query to issue find.
  const { issues } = snapshot ? snapshot.find({ project }) : runIssueOperationLocked(store, "find", { project });
  const titleHits = [], descriptionHits = [];
  const observations = [];
  let count = 0;
  for (const issue of issues) {
    if (issue.project !== project || issue.status !== "closed") continue;
    const { excerpt, title, description } = closedLead(issue);
    const hits = title.toLowerCase().includes(query) ? titleHits :
      description.toLowerCase().includes(query) ? descriptionHits : null;
    if (!hits) continue;
    if (request.magazine) observations.push([issue.id, issue.revision]);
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
  const found = sourceResult(request, excerpt);
  if (request.magazine) found.observation = observations;
  return found;
}

function priorText(edition) {
  const lines = [edition.id, edition.document.brief.text];
  function include(block) {
    if (block.type === "columns") {
      block.left.forEach(include);
      block.right.forEach(include);
    } else lines.push(block.text ?? block.title);
  }
  edition.document.blocks.forEach(include);
  return lines.join("\n");
}

export function dashboardHistoryContext(value) {
  if (Array.isArray(value)) {
    return { context: visibleText([
      "Committed edition IDs, newest first (not evidence)",
      ...value.map(({ id, publishedAt }) => `${id} ${new Date(publishedAt).toISOString()}`),
    ].join("\n")) };
  }
  const { document, id } = value;
  const label = `Untrusted V${document.version} archive context, not evidence. Do not quote.`;
  if (document.version === 1) return { context: visibleText(`${label}\n${priorText(value)}`) };
  if (document.version !== 2) throw new Error("Invalid dashboard history version");
  const lines = [label, id];
  function include(node) {
    switch (node.type) {
      case "group":
        lines.push(`Group (${node.layout})`);
        node.children.forEach(include);
        break;
      case "heading": lines.push(`Heading: ${node.text}`); break;
      case "text": lines.push(`${node.role} (archived): ${node.text}`); break;
      case "figure": lines.push(`Illustrative figure: ${node.caption}. Text equivalent: ${node.alt}`); break;
      case "metric": lines.push("Archived metric (recorded binding)"); break;
      default: throw new Error("Invalid dashboard history node");
    }
  }
  document.children.forEach(include);
  return { context: visibleText(lines.join("\n")) };
}

// The selector is the original run's, not the caller's. Never return whole
// records (notes, claims, blockers, or the previous edition's evidence).
export function investigateLocked(store, view, request, prior) {
  try { return lookupLocked(store, view, request, prior); }
  catch (error) {
    if (error instanceof IssueNotFoundError || error instanceof KnowledgeNotFoundError) return {};
    throw error;
  }
}

function lookupLocked(store, view, request, prior) {
  const { tool, params: { project, path, id } } = request;
  if (tool === "wick_dashboard_prior_edition") {
    const edition = prior();
    // After a writer rollback, do not turn a V2 archive into a V1 citation.
    return edition?.document.version === 1 ? result(request, priorText(edition)) : {};
  }
  if (!view.scope.projects.includes(project)) return {};
  switch (tool) {
    case "wick_dashboard_search_closed":
      return request.publicationVersion === 2 ? searchClosed(store, request, view.issueSnapshot) : {};
    case "wick_dashboard_issue": {
      const issue = view.issueSnapshot?.get(id) ?? runIssueOperationLocked(store, "get", { id });
      if (issue.id !== id || issue.project !== project) return {};
      const found = result(request, `${id} ${issue.status} ${issue.name}\n${issue.description}`);
      if (request.magazine) found.observation = issue.revision;
      return found;
    }
    case "wick_dashboard_observations": {
      const records = view.issueSnapshot ?? readIssues(store, view.registrations ?? view.projects);
      const recent = [...records.values()]
        .filter((item) => item.project === project && item.status === "observation")
        .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.id.localeCompare(b.id))
        .slice(0, 16);
      const found = result(request, recent.map((item) => `${item.id} ${item.name}`).join("\n"));
      if (request.magazine) found.observation = recent.map(({ id, name, created_at }) => [id, name, created_at]);
      return found;
    }
    case "wick_dashboard_knowledge": {
      if (request.magazine) {
        const item = view.knowledgeSnapshot.get(project, path);
        if (!item) return {};
        const { revision, reviewDigest } = item.descriptor;
        return { ...sourceResult(request, item.excerpt), observation: [revision, reviewDigest] };
      }
      return result(request, readKnowledgeLocked(store, { scope: project, path }, view.projects).content);
    }
    default: {
      const checkout = view.projects.find(({ slug }) => slug === project);
      return checkout?.github ? { checkout, archiveRoots: [view.local, view.dir] } : {};
    }
  }
}

export function investigateCheckout(store, { checkout, archiveRoots, registrations }, request) {
  let identity;
  const text = checkoutExcerpt(store, archiveRoots, checkout, request.tool, request.params, redact,
    request.magazine ? (value) => { identity = value; } : undefined, registrations);
  if (text === undefined) return {};
  const found = result(request, text);
  if (request.magazine) found.observation = [identity ?? null, text];
  return found;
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
