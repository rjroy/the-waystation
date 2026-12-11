import { localAuthority } from "./creation-cli.js";

const projectSlug = value => typeof value === "string" && /^[a-z0-9]+$/.test(value) && value !== "global";
const issueId = value => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(value);
export const singleLine = value => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);

export class ObservationConflict extends Error {}

export function observationTarget({ project, id }) {
  return projectSlug(project) && issueId(id) ? { project, id } : null;
}

function record(value, project, status = "observation", id = undefined) {
  if (!issueId(value?.id) || (id !== undefined && value.id !== id) || value.project !== project ||
      value.status !== status || typeof value.name !== "string" || !value.name.trim() ||
      typeof value.revision !== "string" || !value.revision || value.revision.includes("\0")) {
    throw new Error("Invalid observation response.");
  }
  const { name, revision } = value;
  return { id: value.id, name, revision };
}

export function observationCli(command, store) {
  const authority = localAuthority(command, store, "observation");
  if (!authority) return null;
  const ask = async (args, summary = true) => {
    const result = await authority(summary ? ["--format", "summary", ...args] : args, 10_000);
    if (result?.code !== 0) {
      if (/^(?:waystation: )?(?:Revision conflict(?::|$)|Invalid observation issue;)/m.test(result?.stderr ?? "")) {
        throw new ObservationConflict();
      }
      throw new Error("Observation command failed.");
    }
    return JSON.parse(result.stdout);
  };

  return {
    async overview() {
      const { observations, total } = await ask(["overview"], false);
      if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(observations) ||
          observations.length !== Math.min(total, 8)) throw new Error("Invalid observation overview.");
      const rows = observations.map(value => {
        const target = observationTarget(value ?? {});
        if (!target) throw new Error("Invalid observation target.");
        return { ...record(value, target.project), project: target.project };
      });
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Duplicate observations.");
      return { rows, total };
    },
    async projects() {
      const { projects } = await ask(["projects"]);
      if (!Array.isArray(projects) || !projects.every(projectSlug) || new Set(projects).size !== projects.length) {
        throw new Error("Invalid registered project list.");
      }
      return projects;
    },
    async list(project) {
      const { observations } = await ask(["list", "--project", project]);
      if (!Array.isArray(observations)) throw new Error("Invalid observation list.");
      const rows = observations.map(value => record(value, project));
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Duplicate observations.");
      return rows;
    },
    async get(project, id) {
      return record(await ask(["get", "--project", project, "--id", id]), project, "observation", id);
    },
    async create(project, text) {
      const row = record(await ask(["create", "--project", project, "--text", text]), project);
      if (row.name !== text) throw new Error("Saved observation text did not match.");
      return row;
    },
    async patch(project, current, text, status) {
      const args = ["patch", "--project", project, "--id", current.id, "--revision", current.revision];
      if (text !== undefined && text !== current.name) args.push("--text", text);
      if (status) args.push("--status", status);
      const row = record(await ask(args), project, status ?? "observation", current.id);
      if (row.name !== (text ?? current.name)) throw new Error("Saved observation text did not match.");
      return row;
    },
  };
}
