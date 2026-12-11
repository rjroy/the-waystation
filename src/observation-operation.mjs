import { IssueNotFoundError, runIssueOperationLocked } from "./issue-store.mjs";
import { projectRecords } from "./work-query.mjs";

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
  if (!projectRecords(store).some(({ slug }) => slug === request.project)) {
    return { status: 404, body: { error: "project_unregistered" } };
  }
  const project = request.project;
  if (operation === "list" || operation === "overview") {
    const { issues } = runIssueOperationLocked(store, "find", { project });
    const observations = issues.filter((issue) => issue.status === "observation");
    if (operation === "list") return listPage(observations, request.after);
    const rows = observations.slice().sort((a, b) => a.id.localeCompare(b.id)).slice(0, 8).map((issue) => {
      const { id, name, status, revision } = issue;
      const characters = Array.from(name);
      return { id, project, name: characters.length > 256 ? `${characters.slice(0, 255).join("")}…` : name, status, revision };
    });
    return { status: 200, body: { observations: rows, total: observations.length } };
  }
  if (operation === "create") {
    return { status: 200, body: runIssueOperationLocked(store, "create", {
      project, type: "task", name: request.text, status: "observation",
    }) };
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
    return jsonBytes(issue) > maxListBytes ? detailTooLarge() : { status: 200, body: issue };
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
  return { status: 200, body: runIssueOperationLocked(store, "patch", { id: request.id, revision: request.revision, changes }) };
}
