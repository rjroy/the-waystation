import { requireServiceConfig, serviceEnvironment, serviceObservation } from "./service-client.mjs";

function invalid(message) {
  throw new Error(`Invalid observation ${message}`);
}

function text(value) {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) {
    invalid("text; expected a nonblank single line without control characters");
  }
  return value;
}

export async function runObservation(args) {
  let summary = false;
  const options = new Map();
  while (["--format", "--service-url", "--service-project"].includes(args[0])) {
    const [flag, value] = args;
    if (options.has(flag) || typeof value !== "string" || value.startsWith("--")) invalid("option");
    options.set(flag, value);
    args = args.slice(2);
  }
  if (options.has("--format")) {
    if (options.get("--format") !== "summary") invalid("format; expected summary");
    summary = true;
  }
  const hasUrl = options.has("--service-url");
  const hasProject = options.has("--service-project");
  if (hasUrl !== hasProject) invalid("service options; --service-url and --service-project are required together");
  let env = process.env;
  if (hasUrl) {
    const serviceUrl = options.get("--service-url");
    const project = options.get("--service-project");
    if (env.WAYSTATION_SOCKET !== undefined || env.WAYSTATION_MODE === "local" ||
        (env.WAYSTATION_URL !== undefined && env.WAYSTATION_URL !== serviceUrl) ||
        (env.WAYSTATION_PROJECT !== undefined && env.WAYSTATION_PROJECT !== project)) {
      invalid("service options conflict with the environment");
    }
    env = serviceEnvironment({ serviceUrl, project }, env);
  }
  const [operation, ...operationOptions] = args;
  const required = {
    projects: [],
    overview: [],
    list: ["--project"],
    get: ["--project", "--id"],
    create: ["--project", "--text"],
    patch: ["--project", "--id", "--revision"],
  };
  if (!Object.hasOwn(required, operation) || operationOptions.length % 2 !== 0) invalid("command or options");
  const allowed = new Set([...required[operation], ...(operation === "patch" ? ["--text", "--status"] : [])]);
  const flags = new Map();
  for (let i = 0; i < operationOptions.length; i += 2) {
    const [flag, value] = operationOptions.slice(i, i + 2);
    if (!allowed.has(flag) || flags.has(flag)) invalid("option");
    flags.set(flag, value);
  }
  if (required[operation].some((flag) => !flags.has(flag))) invalid("missing option");
  if (operation === "patch" && !flags.has("--text") && !flags.has("--status")) {
    invalid("patch; specify --text or --status");
  }
  if (flags.has("--text")) text(flags.get("--text"));
  if (flags.has("--status") && !["open", "closed"].includes(flags.get("--status"))) invalid("status");

  requireServiceConfig(env);
  const project = flags.get("--project");
  let result;
  try {
    result = await serviceObservation(operation, {
      ...(project === undefined ? {} : { project }),
      ...(flags.has("--id") ? { id: flags.get("--id") } : {}),
      ...(flags.has("--revision") ? { revision: flags.get("--revision") } : {}),
      ...(flags.has("--text") ? { text: flags.get("--text") } : {}),
      ...(flags.has("--status") ? { status: flags.get("--status") } : {}),
    }, env);
  } catch (error) {
    if (error?.code === "project_unavailable" && project !== undefined && env.WAYSTATION_PROJECT !== project) {
      throw new Error("The requested observation project does not match WAYSTATION_PROJECT.", { cause: error });
    }
    throw error;
  }
  if (!summary || operation === "projects" || operation === "overview") return result;
  const projectRow = ({ id, project, name, status, revision }) => ({ id, project, name, status, revision });
  return operation === "list"
    ? { observations: result.observations.map(projectRow) }
    : projectRow(result);
}
