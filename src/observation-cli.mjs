import { isAbsolute } from "node:path";
import { readObservationOverviewLocked, runIssueOperationLocked } from "./issue-store.mjs";
import { resolveStore } from "./store-config.mjs";
import { withStoreLock } from "./store-init.mjs";
import { projectRecords, storePath } from "./work-query.mjs";

function invalid(message) {
  throw new Error(`Invalid observation ${message}`);
}

function text(value) {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) {
    invalid("text; expected a nonblank single line without control characters");
  }
  return value;
}

export function runObservation(args) {
  let explicitStore;
  if (args[0] === "--store") {
    explicitStore = args[1];
    if (typeof explicitStore !== "string" || !isAbsolute(explicitStore)) invalid("store; expected an absolute path");
    args = args.slice(2);
  }
  let summary = false;
  if (args[0] === "--format") {
    if (args[1] !== "summary") invalid("format; expected summary");
    summary = true;
    args = args.slice(2);
  }
  const [operation, ...options] = args;
  const required = {
    projects: [],
    overview: [],
    list: ["--project"],
    get: ["--project", "--id"],
    create: ["--project", "--text"],
    patch: ["--project", "--id", "--revision"],
  };
  if (!Object.hasOwn(required, operation) || options.length % 2 !== 0) invalid("command or options");
  const allowed = new Set([...required[operation], ...(operation === "patch" ? ["--text", "--status"] : [])]);
  const flags = new Map();
  for (let i = 0; i < options.length; i += 2) {
    const [flag, value] = options.slice(i, i + 2);
    if (!allowed.has(flag) || flags.has(flag)) invalid("option");
    flags.set(flag, value);
  }
  if (required[operation].some((flag) => !flags.has(flag))) invalid("missing option");
  if (operation === "patch" && !flags.has("--text") && !flags.has("--status")) {
    invalid("patch; specify --text or --status");
  }
  if (flags.has("--text")) text(flags.get("--text"));
  if (flags.has("--status") && !["open", "closed"].includes(flags.get("--status"))) invalid("status");

  const store = storePath(explicitStore ?? resolveStore());
  const result = withStoreLock(store, () => {
    if (operation === "overview") return readObservationOverviewLocked(store);
    const projects = projectRecords(store).map(({ slug }) => slug).sort();
    if (operation === "projects") return { projects };
    const project = flags.get("--project");
    if (!projects.includes(project)) invalid("project; expected an exact registered slug");
    if (operation === "list") {
      const { issues } = runIssueOperationLocked(store, "find", { project });
      return { observations: issues.filter((issue) => issue.status === "observation") };
    }
    if (operation === "create") {
      return runIssueOperationLocked(store, "create", {
        project, type: "task", name: flags.get("--text"), status: "observation",
      });
    }
    const id = flags.get("--id");
    const issue = runIssueOperationLocked(store, "get", { id });
    if (issue.project !== project || issue.status !== "observation") invalid("issue; expected an observation in the selected project");
    if (operation === "get") return issue;
    const changes = {
      ...(flags.has("--text") ? { name: flags.get("--text") } : {}),
      ...(flags.has("--status") ? { status: flags.get("--status") } : {}),
    };
    return runIssueOperationLocked(store, "patch", { id, revision: flags.get("--revision"), changes });
  });
  if (!summary || operation === "projects" || operation === "overview") return result;
  const projectRow = ({ id, project, name, status, revision }) => ({ id, project, name, status, revision });
  return operation === "list"
    ? { observations: result.observations.map(projectRow) }
    : projectRow(result);
}
