const invalid = () => { throw new Error("Invalid dashboard document"); };

function exact(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) invalid();
}

const markup = /[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069<>`]|\]\s*\(|\*\*|^\s*#\s/u;
const link = /\/\/|\b(?:javascript|mailto|file|data):\S|\bwww\./iu;
const command = /\$\(|^\s*\$\s|(?:^|[;|&]\s*|\brun\s+)(?:sudo|bash|sh|curl|wget|rm|exec|powershell)\s/iu;

function text(value) {
  if (typeof value !== "string" || !value.trim() || markup.test(value) || link.test(value) ||
      command.test(value.trim())) invalid();
}

// This is the entire model-writable language. Only the host can supply the
// targets of references, chart labels and values, or publication metadata.
export function validateDashboardDocument(document, evidence, { requireRefs = false } = {}) {
  exact(document, ["version", "brief", "blocks"]);
  if (document.version !== 1 || !Array.isArray(document.blocks) ||
      Buffer.byteLength(JSON.stringify(document)) > 64 * 1024) invalid();
  const issues = new Set(evidence.issues.map(({ id }) => id));
  const sources = new Set([...evidence.projects.map(({ project }) => project), ...issues]);
  const series = new Set(evidence.series.map(({ id }) => id));
  function refs(values, allowed = sources, required = requireRefs) {
    if (!Array.isArray(values) || (required && !values.length) ||
        !values.every((ref) => typeof ref === "string" && allowed.has(ref))) invalid();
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
        refs(item.refs, sources, requireRefs && item.type !== "question");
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
        refs(item.refs, issues, true);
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
