import { issueId, registeredProjects, scopedProject, serviceRequest } from "./creation-cli.js";

export function wickClient(service, current) {
  const ask = serviceRequest(service, current);
  return {
    // A registered project can have a saved answer without a Creations checkout.
    projects: () => registeredProjects(service, ask),
    async latest(project) {
      if (!scopedProject(service, project)) throw new Error("Invalid Wick project.");
      const result = await ask("wick.latest", { project });
      if (result?.project !== project) throw new Error("Invalid Wick answer scope.");
      if (result.answer === null) return null;
      const { text, issueIds } = result.answer ?? {};
      const latestIssueCreatedAt = result.latestIssueCreatedAt ?? null;
      // Stable IDs keep their original prefix when an issue moves projects.
      if (typeof text !== "string" || !text.trim() || !Array.isArray(issueIds) || !issueIds.every(issueId)) {
        throw new Error("Invalid Wick answer.");
      }
      return { text, issueIds: [...new Set(issueIds)], latestIssueCreatedAt };
    },
    async issue(project, id) {
      if (!scopedProject(service, project) || !issueId(id)) throw new Error("Invalid Wick target.");
      const issue = await ask("wick.issue", { project, id });
      if (issue?.id !== id || typeof issue.name !== "string" || typeof issue.status !== "string" ||
          typeof issue.blocked !== "boolean" || typeof issue.description !== "string" ||
          typeof issue.notes !== "string" || !(issue.priority === null || /^P[1-4]$/.test(issue.priority))) {
        throw new Error("Invalid Wick issue detail.");
      }
      return issue;
    },
  };
}
