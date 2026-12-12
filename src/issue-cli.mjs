import { debuglog } from "node:util";
import { repositoryForLocation } from "./github-repository.mjs";
import { issueListPriorities, issueListStatuses } from "./issue-list.mjs";
import { requireServiceConfig, serviceIssueList } from "./service-client.mjs";

export const issueListUsage = "Usage: waystation issue list [--project <slug>] " +
  "[--status open|in-progress|closed] [--priority P1|P2|P3|P4] [--all] [--json]";

const helpFlags = ["help", "--help", "-h"];
const log = debuglog("waystation");

function parseOptions(args) {
  const values = new Map([
    ["--project", (value) => /^[a-z0-9]+(?![\s\S])/.test(value) && value !== "global"],
    ["--status", (value) => issueListStatuses.includes(value)],
    ["--priority", (value) => issueListPriorities.includes(value)],
  ]);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const key = flag.slice(2);
    if (Object.hasOwn(options, key)) throw new Error(`Duplicate option ${flag}\n${issueListUsage}`);
    if (flag === "--all" || flag === "--json") {
      options[key] = true;
    } else if (values.has(flag)) {
      const value = args[++i];
      if (!value || !values.get(flag)(value)) throw new Error(`Invalid value for ${flag}\n${issueListUsage}`);
      options[key] = value;
    } else {
      throw new Error(`Unknown issue list option: ${flag}\n${issueListUsage}`);
    }
  }
  return options;
}

export async function runIssueCommand([operation, ...args]) {
  if ((helpFlags.includes(operation) && !args.length) ||
      (operation === "list" && args.length === 1 && helpFlags.includes(args[0]))) return issueListUsage;
  if (operation !== "list") throw new Error(issueListUsage);
  const { project: explicit, json, ...filters } = parseOptions(args);
  requireServiceConfig();
  const configured = process.env.WAYSTATION_PROJECT !== undefined;
  const repository = !explicit && !configured ? repositoryForLocation(process.cwd()) : undefined;
  const result = await serviceIssueList({ project: explicit, repository, ...filters });
  log("listed issues mode=service project=%s selection=%s status=%s priority=%s count=%d",
    result.project,
    explicit ? "explicit" : configured ? "configured" : "checkout", filters.status ?? (filters.all ? "all" : "active"),
    filters.priority ?? "all", result.issues.length);
  if (json) return JSON.stringify(result);
  if (!result.issues.length) return `No matching issues for ${result.project}.`;
  return result.issues.map(({ id, priority, status, name }) =>
    `${id}\t${priority ?? "-"}\t${status}\t${name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ")}`
  ).join("\n");
}
