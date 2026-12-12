import { issueId, projectSlug, registeredProjects, scopedProject, serviceRequest, ServiceRejection,
  ServiceUnconfirmed } from "./creation-cli.js";

export const singleLine = value => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);

export class ObservationConflict extends Error {}
export class ObservationUnknown extends Error {}
export class ObservationRefusal extends Error {}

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

export function observationClient(service, current) {
  const ask = serviceRequest(service, current);
  const requireProject = project => {
    if (!scopedProject(service, project)) throw new Error("Invalid observation project.");
  };
  const requireTarget = (project, id) => {
    requireProject(project);
    if (!issueId(id)) throw new Error("Invalid observation target.");
  };
  const write = async (operation, params, status, expectedName) => {
    let result;
    try {
      result = await ask(operation, params, { write: true });
    } catch (error) {
      if (error instanceof ServiceRejection) {
        switch (error.code) {
          case "revision_conflict": throw new ObservationConflict();
          case "observation_unavailable":
            throw new ObservationConflict("This observation is no longer available in this Creation.");
          case "writes_disabled": throw new ObservationRefusal("Observation writes are disabled. Your note is still here.");
          case "unregistered": throw new ObservationRefusal("This Creation is no longer registered. Your note is still here.");
        }
      }
      // A generic adapter service error does not distinguish a refusal from a
      // connection failure after dispatch. Neither permits a blind retry.
      if (error instanceof ServiceUnconfirmed || (error instanceof ServiceRejection &&
          ["write_outcome_unknown", "service_error"].includes(error.code))) {
        throw new ObservationUnknown();
      }
      throw error;
    }
    try {
      const row = record(result, params.project, status, params.id);
      if (row.name !== expectedName) throw new Error("Unexpected observation text.");
      return row;
    } catch {
      throw new ObservationUnknown();
    }
  };

  return {
    async overview() {
      const { observations, total } = await ask("observation.overview");
      if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(observations) ||
          observations.length !== Math.min(total, 8)) throw new Error("Invalid observation overview.");
      const rows = observations.map(value => {
        const target = observationTarget(value ?? {});
        if (!target || !scopedProject(service, target.project)) throw new Error("Invalid observation target.");
        return { ...record(value, target.project), project: target.project };
      });
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Duplicate observations.");
      return { rows, total };
    },
    projects: () => registeredProjects(service, ask),
    async list(project) {
      requireProject(project);
      const { observations } = await ask("observation.list", { project });
      if (!Array.isArray(observations)) throw new Error("Invalid observation list.");
      const rows = observations.map(value => record(value, project));
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Duplicate observations.");
      return rows;
    },
    async get(project, id) {
      requireTarget(project, id);
      try {
        return record(await ask("observation.get", { project, id }), project, "observation", id);
      } catch (error) {
        if (error instanceof ServiceRejection && error.code === "observation_unavailable") {
          throw new ObservationConflict();
        }
        throw error;
      }
    },
    async create(project, text) {
      requireProject(project);
      return write("observation.create", { project, text }, "observation", text);
    },
    async patch(project, current, text, status) {
      requireTarget(project, current?.id);
      return write("observation.patch", { project, id: current.id, revision: current.revision,
        ...(text !== undefined && text !== current.name ? { text } : {}),
        ...(status ? { status } : {}),
      }, status ?? "observation", text ?? current.name);
    },
  };
}
