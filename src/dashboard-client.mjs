import { validateDashboardDocument } from "./dashboard-document.mjs";
import { uuidPattern } from "./knowledge-transaction.mjs";

const maxEvidenceBytes = 64 * 1024;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value, required, optional = []) => object(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const uuid = (value) => typeof value === "string" && uuidPattern.test(value);
const timestamp = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const nonempty = (value) => typeof value === "string" && !!value.trim();
const slug = (value) => typeof value === "string" && /^[a-z0-9]+$/.test(value) && value !== "global";
const issueId = (value) => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(value);
const amount = (value) => Number.isSafeInteger(value) && value >= 0;

function calendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validDashboardInput(operation, input) {
  switch (operation) {
    case "latest":
      return fields(input, [], ["requestId"]) && (!Object.hasOwn(input, "requestId") || uuid(input.requestId));
    case "refresh":
      return fields(input, ["trigger", "requestId"]) && ["open", "manual"].includes(input.trigger) && uuid(input.requestId);
    case "wait":
      return fields(input, ["runId"]) && uuid(input.runId);
    case "history":
      return fields(input, [], ["date"]) && (!Object.hasOwn(input, "date") || calendarDate(input.date));
    // The local adapter resolves graphics by making an authorized edition
    // lookup. Graphics itself is not a remote dashboard endpoint.
    case "graphics":
    case "edition":
      return fields(input, ["editionId"]) && uuid(input.editionId);
    default:
      return false;
  }
}

const unique = (items) => new Set(items).size === items.length;
const run = (value) => fields(value, ["id", "deadline"]) && uuid(value.id) && timestamp(value.deadline);

function scope(value) {
  return fields(value, ["project", "projects"]) && Array.isArray(value.projects) &&
    value.projects.every(slug) && unique(value.projects) &&
    (value.project === null || (value.projects.length === 1 && value.projects[0] === value.project));
}

function sameScope(left, right) {
  const projects = new Set(left.projects);
  return left.project === right.project && projects.size === right.projects.length &&
    right.projects.every((project) => projects.has(project));
}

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

const publicationVersions = Object.entries({ schemaVersion: 2, rendererVersion: 2, promptVersion: 3 });

function bundle(value, matchesScope) {
  if (!object(value) || !uuid(value.id) || !scope(value.scope) || !matchesScope(value.scope) ||
      !timestamp(value.capturedAt) || !timestamp(value.publishedAt) || value.publishedAt < value.capturedAt ||
      !dashboardEvidenceInScope(value.evidence, value.scope)) return false;
  if (value.document?.version === 2 && publicationVersions.some(
    ([key, version]) => Object.hasOwn(value, key) && value[key] !== version,
  )) return false;
  try {
    validateDashboardDocument(value.document, value.evidence, { capturedProjects: value.scope.projects });
    return true;
  } catch {
    return false;
  }
}

const editionMetadata = {
  runId: uuid,
  previousEditionId: (value) => value === null || uuid(value),
  selector: (value) => value === null || slug(value),
  timeZone: (value) => typeof value === "string" && /^[a-z0-9_+:/-]{1,128}$/i.test(value),
  trigger: (value) => ["open", "manual"].includes(value),
  schemaVersion: amount,
  rendererVersion: amount,
  promptVersion: amount,
  model: (value) => typeof value === "string" && value.length <= 256 &&
    /^[a-z0-9_.-]+\/[a-z0-9_.:/-]+(?:#[a-z0-9_.-]+)?$/i.test(value),
  durationMs: amount,
};
const usageKeys = ["input", "output", "reasoning", "total", "inputTokens", "outputTokens", "totalTokens"];

function projectUsage(usage) {
  const counters = (source, keys) => Object.fromEntries(keys
    .filter((key) => object(source) && Object.hasOwn(source, key) && amount(source[key]))
    .map((key) => [key, source[key]]));
  const projected = counters(usage, usageKeys);
  const tokens = counters(usage.tokens, usageKeys);
  const cache = counters(usage.tokens?.cache, ["read", "write"]);
  if (Object.keys(cache).length) tokens.cache = cache;
  if (Object.keys(tokens).length) projected.tokens = tokens;
  if (Number.isFinite(usage.cost) && usage.cost >= 0) projected.cost = usage.cost;
  return Object.keys(projected).length ? projected : null;
}

// Scope checks cover the known edition schema, not future service fields.
// Project the validated bundle before exposing it across the adapter boundary.
export function projectDashboardEdition(edition) {
  const { id, scope, capturedAt, publishedAt, document, evidence, usage } = edition;
  const projected = { id, scope, capturedAt, publishedAt, document, evidence };
  for (const [key, valid] of Object.entries(editionMetadata)) {
    if (Object.hasOwn(edition, key) && valid(edition[key])) projected[key] = edition[key];
  }
  if (usage === null) projected.usage = null;
  if (object(usage)) projected.usage = projectUsage(usage);
  return projected;
}

function outcome(value, waiting = false) {
  if (!object(value)) return false;
  switch (value.status) {
    case "pending":
      return waiting ? fields(value, ["status"]) : fields(value, ["status", "run"]) && run(value.run);
    case "published":
      return fields(value, ["status", "editionId"]) && uuid(value.editionId);
    case "unknown":
    case "failed":
    case "stale":
      return fields(value, ["status"]);
    default:
      return false;
  }
}

function refresh(value) {
  if (!fields(value, ["scope", "status", "run", "latestEditionId"], ["retryAt"]) ||
      !(value.latestEditionId === null || uuid(value.latestEditionId)) ||
      (Object.hasOwn(value, "retryAt") &&
       (!["deferred", "busy"].includes(value.status) || !timestamp(value.retryAt)))) return false;
  if (value.status === "started" || value.status === "joined") return run(value.run);
  if (value.status === "empty") {
    return !value.scope.projects.length && value.run === null && value.latestEditionId === null;
  }
  return ["fresh", "deferred", "busy"].includes(value.status) && value.run === null;
}

export function validDashboardResult(operation, input, result, project, canonicalize) {
  if (!object(result) || !scope(result.scope) ||
      result.scope.project !== (project === undefined ? null : canonicalize(project)) ||
      !result.scope.projects.every((member) => canonicalize(member) === member)) return false;

  switch (operation) {
    case "latest":
      return fields(result, ["scope", "edition", "run", "outcome"], ["available"]) &&
        (!Object.hasOwn(result, "available") || typeof result.available === "boolean") &&
        (result.edition === null || bundle(result.edition, (captured) => sameScope(captured, result.scope))) &&
        (result.run === null || run(result.run)) &&
        (result.outcome === null || (input.requestId !== undefined && outcome(result.outcome)));
    case "refresh":
      return refresh(result);
    case "wait": {
      const { scope: _scope, ...status } = result;
      return outcome(status, true);
    }
    case "history":
      return fields(result, ["scope", "editions"]) && Array.isArray(result.editions) &&
        result.editions.every((entry) =>
          fields(entry, ["id", "publishedAt"]) && uuid(entry.id) && timestamp(entry.publishedAt)) &&
        unique(result.editions.map((entry) => entry.id));
    case "edition":
      return fields(result, ["scope", "edition"]) && result.edition?.id === input.editionId &&
        // Portfolio membership can change between capture and replay; pinned
        // replay must prove that the captured slug still belongs to its lineage.
        bundle(result.edition, (captured) => project === undefined ? captured.project === null :
          captured.project !== null && canonicalize(captured.project) === result.scope.project);
    default:
      return false;
  }
}
