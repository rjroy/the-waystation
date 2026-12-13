import { IssueNotFoundError, readObservationOverviewLocked, runIssueOperationLocked } from "./issue-store.mjs";
import { projectRecords } from "./work-query.mjs";
import { projectNameFields, requestedProjectAliases, resolveIssueId, resolveProjectId } from "./project-records.mjs";

const maxListBytes = 1024 * 1024 - 1;
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const detailTooLarge = () => ({ status: 413, body: { error: "observation_detail_too_large" } });

function listPage(observations, after) {
  const sorted = observations.filter(({ id }) => after === undefined || id > after)
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const rows = [];
  let bytes = jsonBytes({ observations: [] });
  for (let index = 0; index < sorted.length; index++) {
    const issue = sorted[index];
    const { id, project, status, revision } = issue;
    let name = issue.name;
    let row = { id, project, name, status, revision };
    // Reserve space for a cursor when more rows follow this one.
    const cursorBytes = index + 1 < sorted.length ? jsonBytes({ next: id }) - 2 + 1 : 0;
    let rowBytes = Buffer.byteLength(name, "utf8") > maxListBytes ? Infinity : jsonBytes(row);
    if (jsonBytes({ observations: [] }) + rowBytes + cursorBytes > maxListBytes) {
      // Legacy local records can exceed the transport limit. Keep their IDs and
      // revision usable; the stored name remains unchanged.
      let preview = "";
      let count = 0;
      for (const character of name) {
        if (count++ === 255) break;
        preview += character;
      }
      name = `${preview}…`;
      row = { id, project, name, status, revision };
      rowBytes = jsonBytes(row);
    }
    if (bytes + (rows.length ? 1 : 0) + rowBytes + cursorBytes > maxListBytes) {
      if (!rows.length) return { status: 503, body: { error: "observation_row_too_large" } };
      return { status: 200, body: { observations: rows, next: rows.at(-1).id } };
    }
    rows.push(row);
    bytes += (rows.length > 1 ? 1 : 0) + rowBytes;
  }
  return { status: 200, body: { observations: rows } };
}

// The caller holds the store lock for scope validation and the entire operation.
export function observationOperationLocked(store, operation, request) {
  const projects = projectRecords(store);
  const project = resolveProjectId(projects, request.project);
  const aliases = requestedProjectAliases(projects, request.project, request.expectedProject, request.id, request.after);
  if (request.project === undefined && operation !== "projects" && operation !== "overview") {
    return { status: 400, body: { error: "invalid_request" } };
  }
  if (request.project !== undefined && project === undefined) {
    return { status: 404, body: { error: "project_unregistered" } };
  }
  if (request.expectedProject !== undefined && project !== resolveProjectId(projects, request.expectedProject)) {
    return { status: 404, body: { error: "project_unavailable" } };
  }
  if (operation === "projects") {
    const ids = project === undefined ? projects.map(({ slug }) => slug).sort() : [project];
    return { status: 200, body: { projects: ids, ...projectNameFields(projects, ids) }, aliases };
  }
  if (operation === "overview") {
    const overview = readObservationOverviewLocked(store, project);
    return { status: 200, body: {
      ...overview, ...projectNameFields(projects, overview.observations.map((row) => row.project)),
    }, aliases };
  }
  if (operation === "list") {
    const { issues } = runIssueOperationLocked(store, "find", { project });
    return { ...listPage(issues.filter((issue) => issue.status === "observation"), resolveIssueId(projects, request.after)), aliases };
  }
  if (operation === "create") {
    return { status: 200, body: runIssueOperationLocked(store, "create", {
      project, type: "task", name: request.text, status: "observation",
    }), aliases };
  }
  let issue;
  try { issue = runIssueOperationLocked(store, "get", { id: request.id }); }
  catch (error) {
    if (error instanceof IssueNotFoundError) return { status: 404, body: { error: "observation_unavailable" } };
    throw error;
  }
  if (issue.project !== project || issue.status !== "observation") {
    return { status: 404, body: { error: "observation_unavailable" } };
  }
  if (operation === "get") {
    return jsonBytes(issue) > maxListBytes ? detailTooLarge() : { status: 200, body: issue, aliases };
  }
  if (issue.revision !== request.revision) return { status: 409, body: { error: "revision_conflict" } };
  const changes = {
    ...(Object.hasOwn(request, "text") ? { name: request.text } : {}),
    ...(Object.hasOwn(request, "status") ? { status: request.status } : {}),
  };
  // Patch clears the claim, retains a fixed-width revision, and may make ready
  // true. Using false conservatively accounts for the longer JSON boolean.
  const predicted = { ...issue, ...changes, claim: null, ready: false };
  if (jsonBytes(predicted) > maxListBytes) return detailTooLarge();
  return { status: 200, body: runIssueOperationLocked(store, "patch", { id: request.id, revision: request.revision, changes }), aliases };
}
