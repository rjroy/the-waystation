import { inspectDashboardComposition } from "./dashboard-figures.mjs";

const invalid = () => { throw new Error("Invalid dashboard document"); };

function exact(value, keys, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !keys.every((key) => Object.hasOwn(value, key)) ||
      (optional.length ? !Object.keys(value).every((key) => keys.includes(key) || optional.includes(key)) :
        Object.keys(value).length !== keys.length)) invalid();
}

const unsafeCharacters = /[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const markup = /[<>`]|\]\s*\(|\*\*|^\s*#\s/u;
const link = /\/\/|\b(?:javascript|mailto|file|data):\S|\bwww\./iu;
const command = /\$\(|^\s*\$\s|(?:^|[;|&]\s*|\brun\s+)(?:sudo|bash|sh|curl|wget|rm|exec|powershell)\s/iu;

export function isDashboardPlainText(value) {
  return typeof value === "string" && !!value.trim() && !unsafeCharacters.test(value) &&
    !markup.test(value) && !link.test(value) && !command.test(value.trim());
}

function text(value) {
  if (!isDashboardPlainText(value)) invalid();
}

const currentSourceTools = new Set([
  "wick_dashboard_tree", "wick_dashboard_read", "wick_dashboard_search", "wick_dashboard_git_status",
  "wick_dashboard_git_diff", "wick_dashboard_git_log", "wick_dashboard_issue", "wick_dashboard_observations",
  "wick_dashboard_knowledge",
]);
const legacySourceTools = new Set([...currentSourceTools, "wick_dashboard_prior_edition"]);
const publicationSourceTools = new Set([...currentSourceTools, "wick_dashboard_search_closed"]);
const sourceRef = (value) => /^(?:source-|retrieved-source-)[A-Za-z0-9_-]{0,95}[A-Za-z0-9](?![\s\S])/.test(value);
const sourceField = (value, maxBytes) => typeof value === "string" &&
  Buffer.byteLength(value) <= maxBytes && !unsafeCharacters.test(value);
const sourcePath = (value) => sourceField(value, 512) && !/[\\:%<>`]|^~/u.test(value) &&
  value.split("/").every((part) => part.trim() && part !== "." && part !== "..");
const sourceProject = (value) => typeof value === "string" &&
  /^[a-z0-9]+(?![\s\S])/.test(value) && value !== "global";

function registerSources(evidence, refs, capturedProjects, version) {
  if (!Object.hasOwn(evidence, "sources")) return;
  const registry = evidence.sources;
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) invalid();
  const members = capturedProjects === undefined ? null : new Set(capturedProjects);
  const allowedTools = version === 2 ? publicationSourceTools : legacySourceTools;
  for (const [ref, record] of Object.entries(registry)) {
    if (!sourceRef(ref) || refs.has(ref) || !record || typeof record !== "object") invalid();
    const hasProject = Object.hasOwn(record, "project");
    const hasPath = Object.hasOwn(record, "path");
    exact(record, ["tool", "excerpt", ...(hasProject ? ["project"] : []), ...(hasPath ? ["path"] : [])]);
    if (!allowedTools.has(record.tool) || !sourceField(record.excerpt, 4096) ||
        (hasProject ? !sourceProject(record.project) ||
          (members !== null && !members.has(record.project)) : record.tool !== "wick_dashboard_prior_edition") ||
        (hasPath && !sourcePath(record.path))) invalid();
    refs.add(ref);
  }
}

const copyStyles = {
  emphasis: ["normal", "strong"],
  scale: ["small", "normal", "large"],
  palette: ["foreground", "muted", "accent"],
};
const copyStyleKeys = Object.keys(copyStyles);

function copy(item, keys) {
  exact(item, keys, copyStyleKeys);
  text(item.text);
  for (const key of copyStyleKeys) {
    if (Object.hasOwn(item, key) && !copyStyles[key].includes(item[key])) invalid();
  }
}

function validatePublication(document, evidence, refs) {
  const series = new Map(evidence.series.map((record) => [record.id, record]));
  inspectDashboardComposition(document, (item) => {
    switch (item.type) {
      case "group":
        exact(item, ["type", "layout", "gap", "children"], ["weights"]);
        if (!["row", "column"].includes(item.layout) || !["small", "medium", "large"].includes(item.gap)) invalid();
        if (Object.hasOwn(item, "weights")) {
          if (item.layout !== "row" || !Array.isArray(item.children) || !Array.isArray(item.weights) ||
              item.weights.length !== item.children.length || item.weights.length > 128) invalid();
          for (const weight of item.weights) {
            if (!Number.isInteger(weight) || weight < 1 || weight > 12) invalid();
          }
        }
        break;
      case "heading":
        copy(item, ["type", "text"]);
        break;
      case "text":
        copy(item, ["type", "role", "text", "refs"]);
        if (!["fact", "interpretation", "imagination"].includes(item.role)) invalid();
        refs(item.refs, { required: item.role !== "imagination" });
        break;
      case "metric": {
        exact(item, ["type", "series", "point", "refs"]);
        const values = series.get(item.series)?.values;
        if (typeof item.series !== "string" || !Number.isSafeInteger(item.point) || item.point < 0 ||
            !Array.isArray(values) || item.point >= values.length || !Number.isFinite(values[item.point]?.value)) invalid();
        refs(item.refs, { required: true });
        break;
      }
      case "figure":
        text(item.caption);
        text(item.alt);
        refs(item.refs, { required: true });
        break;
    }
  });
}

// Only the host can supply reference targets, measured labels and values, or
// publication metadata. V2 geometry is illustrative, not measured.
export function validateDashboardDocument(document, evidence, {
  requireRefs = false, allowUnresolvedSources = false, capturedProjects,
} = {}) {
  const version = document?.version;
  if (version !== 2) {
    exact(document, ["version", "brief", "blocks"]);
    if (version !== 1 || !Array.isArray(document.blocks) ||
        Buffer.byteLength(JSON.stringify(document)) > 64 * 1024) invalid();
  }
  const issues = new Set(evidence.issues.map(({ id }) => id));
  const sources = new Set([...evidence.projects.map(({ project }) => project), ...issues]);
  registerSources(evidence, sources, capturedProjects, version);
  function refs(values, { required = requireRefs, issuesOnly = false } = {}) {
    const allowed = issuesOnly ? issues : sources;
    // Only the runner lacks the run's live registry. Publication still
    // requires every reference to resolve, and dependencies are issue-only.
    if (!Array.isArray(values) || (required && !values.length) ||
        !values.every((ref) => typeof ref === "string" &&
          (allowed.has(ref) || (!issuesOnly && allowUnresolvedSources === true && sourceRef(ref))))) invalid();
  }
  if (version === 2) {
    validatePublication(document, evidence, refs);
    return document;
  }

  const series = new Set(evidence.series.map(({ id }) => id));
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
