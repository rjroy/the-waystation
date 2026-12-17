const maxEvidenceBytes = 64 * 1024;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value, required, optional = []) => object(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const nonempty = (value) => typeof value === "string" && !!value.trim();
const issueId = (value) => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(value);
const amount = (value) => Number.isSafeInteger(value) && value >= 0;
const unique = (items) => new Set(items).size === items.length;

function counts(value) {
  return fields(value, ["open", "in-progress", "closed", "blocked"]) && Object.values(value).every(amount);
}

function coverage(value) {
  const keys = ["totalProjects", "totalIssues", "includedProjects", "includedIssues"];
  return fields(value, [...keys, "partial"]) && keys.every((key) => amount(value[key])) &&
    typeof value.partial === "boolean";
}

function evidenceIssue(record, members, issueIds) {
  return fields(record, ["id", "project"], ["name", "status", "priority", "created_at", "blocked_by"]) &&
    issueId(record.id) && members.has(record.project) &&
    (!Object.hasOwn(record, "name") || nonempty(record.name)) &&
    (!Object.hasOwn(record, "status") || ["open", "in-progress", "closed"].includes(record.status)) &&
    (!Object.hasOwn(record, "priority") || [null, "P1", "P2", "P3", "P4"].includes(record.priority)) &&
    (!Object.hasOwn(record, "created_at") || record.created_at === null || typeof record.created_at === "string") &&
    (!Object.hasOwn(record, "blocked_by") ||
      (Array.isArray(record.blocked_by) && record.blocked_by.every((id) => issueIds.has(id))));
}

export function dashboardEvidenceInScope(evidence, capturedScope) {
  if (!fields(evidence, ["projects", "issues", "series"], ["totals", "coverage", "sources"]) ||
      !Array.isArray(evidence.projects) || !Array.isArray(evidence.issues) ||
      !Array.isArray(evidence.series) ||
      Buffer.byteLength(JSON.stringify(evidence)) > maxEvidenceBytes ||
      (Object.hasOwn(evidence, "totals") && !counts(evidence.totals)) ||
      (Object.hasOwn(evidence, "coverage") && !coverage(evidence.coverage))) return false;
  const members = new Set(capturedScope.projects);
  const issueIds = new Set(evidence.issues.map((record) => record?.id));
  return evidence.projects.every((record) => fields(record, ["project"], ["name", "counts"]) &&
    members.has(record.project) && (!Object.hasOwn(record, "name") || nonempty(record.name)) &&
    (!Object.hasOwn(record, "counts") || counts(record.counts))) &&
    unique(evidence.projects.map((record) => record.project)) &&
    issueIds.size === evidence.issues.length &&
    evidence.issues.every((record) => evidenceIssue(record, members, issueIds)) &&
    evidence.series.every((series) =>
      fields(series, ["id", "unit", "values"]) && nonempty(series.id) && nonempty(series.unit) &&
      Array.isArray(series.values) && series.values.every((point) =>
        fields(point, ["label", "value"]) && nonempty(point.label) && Number.isFinite(point.value))) &&
    unique(evidence.series.map((series) => series.id));
}
