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

// Published Magazine pages persist these source tool IDs.
const publicationSourceTools = new Set([
  "wick_dashboard_tree", "wick_dashboard_read", "wick_dashboard_search", "wick_dashboard_git_status",
  "wick_dashboard_git_diff", "wick_dashboard_git_log", "wick_dashboard_issue", "wick_dashboard_observations",
  "wick_dashboard_knowledge", "wick_dashboard_search_closed",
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
    exact(record, ["tool", "excerpt", "project"], ["path"]);
    if (!publicationSourceTools.has(record.tool) || !sourceField(record.excerpt, 4096) ||
        !sourceProject(record.project) || (members !== null && !members.has(record.project)) ||
        (Object.hasOwn(record, "path") && !sourcePath(record.path))) invalid();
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
// publication metadata. Geometry is illustrative, not measured.
export function validateDashboardDocument(document, evidence, {
  allowUnresolvedSources = false, capturedProjects,
} = {}) {
  const sources = new Set([...evidence.projects.map(({ project }) => project), ...evidence.issues.map(({ id }) => id)]);
  registerSources(evidence, sources, capturedProjects);
  function refs(values, { required }) {
    // Only the runner lacks the run's live registry. Publication still
    // requires every reference to resolve.
    if (!Array.isArray(values) || (required && !values.length) ||
        !values.every((ref) => typeof ref === "string" &&
          (sources.has(ref) || (allowUnresolvedSources === true && sourceRef(ref))))) invalid();
  }
  validatePublication(document, evidence, refs);
  return document;
}
