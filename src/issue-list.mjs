export const issueListStatuses = ["open", "in-progress", "closed"];
export const issueListPriorities = ["P1", "P2", "P3", "P4"];

export function matchesIssueList(issue, { status, priority, all }) {
  const statuses = status ? [status] : all ? issueListStatuses : ["open", "in-progress"];
  return statuses.includes(issue.status) && (priority === undefined || issue.priority === priority);
}
