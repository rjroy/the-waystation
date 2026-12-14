const invalid = () => { throw new Error("Invalid dashboard document"); };

function exact(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) invalid();
}

const unsafeCharacters = /[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const markup = /[<>`]|\]\s*\(|\*\*|^\s*#\s/u;
const link = /\/\/|\b(?:javascript|mailto|file|data):\S|\bwww\./iu;
const command = /\$\(|^\s*\$\s|(?:^|[;|&]\s*|\brun\s+)(?:sudo|bash|sh|curl|wget|rm|exec|powershell)\s/iu;

function text(value) {
  if (typeof value !== "string" || !value.trim() || unsafeCharacters.test(value) || markup.test(value) || link.test(value) ||
      command.test(value.trim())) invalid();
}

const sourceTools = new Set([
  "wick_dashboard_tree", "wick_dashboard_read", "wick_dashboard_search", "wick_dashboard_git_status",
  "wick_dashboard_git_diff", "wick_dashboard_git_log", "wick_dashboard_issue", "wick_dashboard_observations",
  "wick_dashboard_knowledge", "wick_dashboard_prior_edition",
]);
const sourceRef = (value) => /^(?:source-|retrieved-source-)[A-Za-z0-9_-]{0,95}[A-Za-z0-9](?![\s\S])/.test(value);
const sourceField = (value, maxBytes) => typeof value === "string" &&
  Buffer.byteLength(value) <= maxBytes && !unsafeCharacters.test(value);
const sourcePath = (value) => sourceField(value, 512) && !/[\\:%<>`]|^~/u.test(value) &&
  value.split("/").every((part) => part.trim() && part !== "." && part !== "..");
const sourceProject = (value) => typeof value === "string" &&
  /^[a-z0-9]+(?![\s\S])/.test(value) && value !== "global";

function registerSources(evidence, refs, capturedProjects) {
  if (!Object.hasOwn(evidence, "sources")) return;
  const registry = evidence.sources;
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) invalid();
  const members = capturedProjects === undefined ? null : new Set(capturedProjects);
  for (const [ref, record] of Object.entries(registry)) {
    if (!sourceRef(ref) || refs.has(ref) || !record || typeof record !== "object") invalid();
    const hasProject = Object.hasOwn(record, "project");
    const hasPath = Object.hasOwn(record, "path");
    exact(record, ["tool", "excerpt", ...(hasProject ? ["project"] : []), ...(hasPath ? ["path"] : [])]);
    if (!sourceTools.has(record.tool) || !sourceField(record.excerpt, 4096) ||
        (hasProject ? !sourceProject(record.project) ||
          (members !== null && !members.has(record.project)) : record.tool !== "wick_dashboard_prior_edition") ||
        (hasPath && !sourcePath(record.path))) invalid();
    refs.add(ref);
  }
}

// This is the entire model-writable language. Only the host can supply the
// targets of references, chart labels and values, or publication metadata.
export function validateDashboardDocument(document, evidence, {
  requireRefs = false, allowUnresolvedSources = false, capturedProjects,
} = {}) {
  exact(document, ["version", "brief", "blocks"]);
  if (document.version !== 1 || !Array.isArray(document.blocks) ||
      Buffer.byteLength(JSON.stringify(document)) > 64 * 1024) invalid();
  const issues = new Set(evidence.issues.map(({ id }) => id));
  const sources = new Set([...evidence.projects.map(({ project }) => project), ...issues]);
  registerSources(evidence, sources, capturedProjects);
  const series = new Set(evidence.series.map(({ id }) => id));
  function refs(values, { required = requireRefs, issuesOnly = false } = {}) {
    const allowed = issuesOnly ? issues : sources;
    // Only the runner lacks the run's live registry. Publication still
    // requires every reference to resolve, and dependencies are issue-only.
    if (!Array.isArray(values) || (required && !values.length) ||
        !values.every((ref) => typeof ref === "string" &&
          (allowed.has(ref) || (!issuesOnly && allowUnresolvedSources === true && sourceRef(ref))))) invalid();
  }
  exact(document.brief, ["text", "refs"]);
  text(document.brief.text);
  refs(document.brief.refs);
  let count = 0;
  function block(item, nested) {
    if (++count > 32) invalid();
    switch (item?.type) {
      case "heading":
        exact(item, ["type", "text"]);
        text(item.text);
        break;
      case "text":
      case "question":
      case "comparison":
        exact(item, ["type", "text", "refs"]);
        text(item.text);
        refs(item.refs, { required: requireRefs && item.type !== "question" });
        break;
      case "bars":
      case "metrics":
        exact(item, ["type", "series", "title"]);
        text(item.title);
        if (typeof item.series !== "string" || !series.has(item.series)) invalid();
        break;
      case "dependencies":
        exact(item, ["type", "title", "refs"]);
        text(item.title);
        refs(item.refs, { required: true, issuesOnly: true });
        break;
      case "columns":
        exact(item, ["type", "left", "right"]);
        if (nested) invalid();
        for (const column of [item.left, item.right]) {
          if (!Array.isArray(column) || !column.length) invalid();
          for (const child of column) block(child, true);
        }
        break;
      default: invalid();
    }
  }
  for (const item of document.blocks) block(item, false);
  return document;
}
