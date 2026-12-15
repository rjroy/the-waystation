import { debuglog } from "node:util";
import { readOperation, readOptions } from "./cli-args.mjs";
import { repositoryForLocation } from "./github-repository.mjs";
import { issueListPriorities, issueListStatuses } from "./issue-list.mjs";
import { projectSlug, requireServiceConfig, serviceIssueList } from "./service-client.mjs";
const log = debuglog("waystation");

export async function runIssueCommand(args) {
  const [, flags] = readOperation(args, "issue", ["list"]);
  const options = readOptions(flags, {
    "--project": [projectSlug, "a lowercase project slug other than global"],
    "--status": [(value) => issueListStatuses.includes(value), issueListStatuses.join(", ")],
    "--priority": [(value) => issueListPriorities.includes(value), issueListPriorities.join(", ")],
    "--all": true,
    "--json": true,
  });
  const { project: explicit, json, ...filters } =
    Object.fromEntries([...options].map(([flag, value]) => [flag.slice(2), value]));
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
