import { exec, layout } from "herdr";
import { layoutObservationAuthority, observationCli, sameObservationAuthority } from "./observation-cli.js";
import { findNode } from "./sidebar.js";

export const wickProject = value => typeof value === "string" && /^[a-z0-9]+$/.test(value) && value !== "global";
const issueId = value => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(value);

export function layoutWickAuthority() {
  // The same local opt-in that exposes inventory must authorize this client.
  // An explicit remote Observations authority does not authorize a local Wick read.
  const authority = layoutObservationAuthority();
  const socket = findNode(layout(), "spaces")?.content?.props?.wickSocket;
  if (!authority?.creationCli || typeof socket !== "string" || !socket.startsWith("/") || socket.includes("\0")) return null;
  return { ...authority, socket };
}

export function sameWickAuthority(a, b) {
  return a?.socket === b?.socket && sameObservationAuthority(a, b);
}

export function wickCli(authority, current) {
  // A registered project can have a Wick answer without a Creations checkout mapping.
  const { projects } = observationCli(authority, current);
  const check = () => {
    if (!current()) throw new Error("Wick authority changed.");
  };
  async function ask(operation, project, id) {
    check();
    if (!wickProject(project) || (id !== undefined && !issueId(id))) {
      throw new Error("Invalid Wick target.");
    }
    const args = ["service", "wick", operation, "--project", project, "--service-socket", authority.socket];
    if (id !== undefined) args.push("--id", id);
    const result = await exec(authority.creationCli, args, { on: null, timeout: 10_000 });
    check();
    if (result?.code !== 0 || typeof result.stdout !== "string" || result.stdout.length > 1024 * 1024) {
      throw new Error("Wick read failed.");
    }
    return JSON.parse(result.stdout);
  }

  return {
    projects,
    async latest(project) {
      const result = await ask("latest", project);
      if (result?.project !== project) throw new Error("Invalid Wick answer scope.");
      if (result.answer === null) return null;
      const { text, issueIds } = result.answer ?? {};
      // Stable IDs keep their original prefix when an issue moves projects.
      if (typeof text !== "string" || !text.trim() || !Array.isArray(issueIds) || !issueIds.every(issueId)) {
        throw new Error("Invalid Wick answer.");
      }
      return { text, issueIds: [...new Set(issueIds)] };
    },
    async issue(project, id) {
      const issue = await ask("issue", project, id);
      if (issue?.id !== id || typeof issue.name !== "string" || typeof issue.status !== "string" ||
          typeof issue.blocked !== "boolean" || typeof issue.description !== "string" ||
          typeof issue.notes !== "string" || !(issue.priority === null || /^P[1-4]$/.test(issue.priority))) {
        throw new Error("Invalid Wick issue detail.");
      }
      return issue;
    },
  };
}
