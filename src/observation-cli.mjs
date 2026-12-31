import { literalValue, readOperation, readOptions, UsageError } from "./cli-args.mjs";
import {
  parseServiceOrigin, projectSlug, requireServiceConfig, revision, serviceEnvironment, serviceObservation,
} from "./service-client.mjs";
import { issueIdPattern } from "./store-init.mjs";

function parseObservationArgs(args) {
  const slug = [projectSlug, "a lowercase project slug other than global"];
  const prefix = "Invalid observation command or options: ";
  const common = {
    "--format": [(value) => value === "summary", "summary"],
    "--service-url": null,
    "--service-project": slug,
  };
  let offset = 0;
  while (Object.hasOwn(common, args[offset])) offset += 2;
  const options = readOptions(args.slice(0, offset), common, [], prefix);
  const serviceUrl = options.get("--service-url");
  const serviceProject = options.get("--service-project");
  if ((serviceUrl === undefined) !== (serviceProject === undefined)) {
    throw new UsageError(`${prefix}--service-url and --service-project are required together`);
  }
  const operations = {
    projects: [],
    overview: [],
    list: ["--project"],
    get: ["--project", "--id"],
    create: ["--project", "--text"],
    patch: ["--project", "--id", "--revision"],
  };
  const [operation, operationOptions] = readOperation(args.slice(offset), "observation", Object.keys(operations), prefix);
  const values = {
    "--project": slug,
    "--id": [(value) => issueIdPattern.test(value), "an observation ID such as alpha-001 or alpha-001.2"],
    "--revision": [revision, "64 lowercase hexadecimal digits"],
    "--text": literalValue,
    "--status": [(value) => ["open", "closed"].includes(value), "open or closed"],
  };
  const required = operations[operation];
  const allowed = operation === "patch" ? [...required, "--text", "--status"] : required;
  const flags = readOptions(operationOptions, Object.fromEntries(allowed.map((flag) => [flag, values[flag]])), required, prefix);
  const text = flags.get("--text");
  if (text !== undefined && (!text.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(text))) {
    throw new UsageError(`${prefix}Invalid value for --text; expected a nonblank single line without control characters`);
  }
  if (operation === "patch" && !flags.has("--text") && !flags.has("--status")) {
    throw new UsageError(`${prefix}patch requires --text, --status, or both`);
  }
  if (serviceUrl !== undefined) {
    try { parseServiceOrigin(serviceUrl, "--service-url"); }
    catch (cause) { throw new UsageError(`${prefix}${cause.message}`, { cause }); }
  }
  const input = Object.fromEntries([...flags].map(([flag, value]) => [flag.slice(2), value]));
  return { operation, input, summary: options.has("--format"), serviceUrl, serviceProject };
}

export async function runObservation(args) {
  const { operation, input, summary, serviceUrl, serviceProject } = parseObservationArgs(args);
  let env = process.env;
  if (serviceUrl !== undefined) {
    if (env.WAYSTATION_SOCKET !== undefined || env.WAYSTATION_MODE === "local" ||
        (env.WAYSTATION_URL !== undefined && env.WAYSTATION_URL !== serviceUrl) ||
        (env.WAYSTATION_PROJECT !== undefined && env.WAYSTATION_PROJECT !== serviceProject)) {
      throw new Error("Observation --service-url or --service-project conflicts with the service environment");
    }
    env = serviceEnvironment({ serviceUrl, project: serviceProject }, env);
  }

  requireServiceConfig(env);
  const { project } = input;
  let result;
  try {
    result = await serviceObservation(operation, input, env);
  } catch (error) {
    if (error?.code === "project_unavailable" && project !== undefined &&
        env.WAYSTATION_PROJECT && env.WAYSTATION_PROJECT !== project) {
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
