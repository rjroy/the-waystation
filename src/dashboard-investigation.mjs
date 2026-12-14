import { checkoutExcerpt, safePath } from "./dashboard-checkout.mjs";
import { IssueNotFoundError, runIssueOperationLocked } from "./issue-store.mjs";
import { KnowledgeNotFoundError, readKnowledgeLocked } from "./knowledge-store.mjs";
import { validKnowledgePath } from "./knowledge-transaction.mjs";
import { issueIdPattern } from "./store-init.mjs";
import { readIssues } from "./work-query.mjs";

export function validInvestigation(tool, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  if (tool === "wick_dashboard_prior_edition") return !Object.keys(input).length;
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
    case "wick_dashboard_search":
      return only("path", "query") && typeof query === "string" && query.length <= 256 && !!query.trim() &&
        !/[\p{Cc}\p{Cs}]/u.test(query);
    case "wick_dashboard_git_status":
    case "wick_dashboard_git_log":
    case "wick_dashboard_observations": return only();
    case "wick_dashboard_issue":
      return only("id") && typeof id === "string" && id.length <= 256 && issueIdPattern.test(id);
    case "wick_dashboard_knowledge": return only("path") && validKnowledgePath(path);
    default: return false;
  }
}

// Redact before line selection and literal matching, not just on the way out:
// otherwise a search can disclose information about a hidden credential.
function redact(text) {
  return text.replace(/\r\n?/g, "\n")
    .replace(/(?!\n)[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ")
    .replace(/-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n-]*PRIVATE KEY-----|$)/gi,
      (key) => key.replace(/[^\n]+/g, "[redacted]"))
    .replace(/\b(?:bearer[ \t]+|[\w.-]{0,128}(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|authorization)["']?[ \t]*[:=])[^\n]*/gi, "[redacted]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)\S+/gi, "[redacted]")
    .replace(/(?:\b\w+:\/\/|(?<![\w.])(?:~?\/|[a-z]:[\\/]|\\\\))\S+/gi, "[redacted]");
}

function result({ tool, params: { project, path } }, text) {
  const single = redact(text).replace(/\n/g, " | ").trim();
  // Buffer.write stops before an incomplete UTF-8 code point.
  const buffer = Buffer.alloc(4096);
  const size = buffer.write(Buffer.byteLength(single) > buffer.length ? `[truncated] ${single}` : single);
  const excerpt = buffer.toString("utf8", 0, size);
  return { source: { tool, ...(project && { project }), ...(path && { path }), excerpt } };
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
    return edition ? result(request, priorText(edition)) : {};
  }
  if (!view.scope.projects.includes(project)) return {};
  switch (tool) {
    case "wick_dashboard_issue": {
      const issue = runIssueOperationLocked(store, "get", { id });
      if (issue.id !== id || issue.project !== project) return {};
      return result(request, `${id} ${issue.status} ${issue.name}\n${issue.description}`);
    }
    case "wick_dashboard_observations": {
      const recent = [...readIssues(store, view.projects).values()]
        .filter((item) => item.project === project && item.status === "observation")
        .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.id.localeCompare(b.id))
        .slice(0, 16);
      return result(request, recent.map((item) => `${item.id} ${item.name}`).join("\n"));
    }
    case "wick_dashboard_knowledge":
      return result(request, readKnowledgeLocked(store, { scope: project, path }, view.projects).content);
    default: {
      const checkout = view.projects.find(({ slug }) => slug === project);
      return checkout?.github ? { checkout, archiveRoots: [view.local, view.dir] } : {};
    }
  }
}

export function investigateCheckout(store, { checkout, archiveRoots }, request) {
  const text = checkoutExcerpt(store, archiveRoots, checkout, request.tool, request.params, redact);
  return text === undefined ? {} : result(request, text);
}
