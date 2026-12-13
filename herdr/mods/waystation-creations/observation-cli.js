import { allowsScopedProject, issueId, matchesServiceIssue, matchesServiceProject, projectInventory, projectSlug,
  registeredProjects, scopedProject, serviceRequest, ServiceRejection,
  ServiceUnconfirmed } from "./creation-cli.js";

export const singleLine = value => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);

export class ObservationConflict extends Error {}
export class ObservationUnknown extends Error {}
export class ObservationRefusal extends Error {}

function observationFailureCategory(error) {
  if (error instanceof ServiceRejection) {
    switch (error.code) {
      case "service_error": return "service-error";
      case "checkout_changed": return "checkout-changed";
      case "unregistered": return "unregistered";
      case "verification_failed": return "verification-failed";
      case "service_unreachable": return "service-unreachable";
      default: return "service-rejection";
    }
  }
  return error instanceof ServiceUnconfirmed ? "unconfirmed-reply" : "read-error";
}

export function observationFailure(error, fallbackOperation) {
  const requested = error instanceof ServiceRejection || error instanceof ServiceUnconfirmed ? error.operation : null;
  const operation = ["projects.list", "observation.overview", "observation.list", "creation.identify"].includes(requested)
    ? requested : fallbackOperation;
  return { operation, category: observationFailureCategory(error) };
}

// Pass only fixed labels, never request values, response data, or error text.
export function observationDiagnostic(action, operation, category, started, level = "warn") {
  console[level](`Waystation Observations: action=${action} operation=${operation} category=${category} elapsedMs=${Math.max(0, Date.now() - started)}`);
}

export function observationTarget({ project, id }) {
  return projectSlug(project) && issueId(id) ? { project, id } : null;
}

function record(value, project, status = "observation", id = undefined, response = value) {
  if (!issueId(value?.id) || (id !== undefined && !matchesServiceIssue(value, id)) ||
      !matchesServiceProject(response, value.project, project) ||
      value.status !== status || typeof value.name !== "string" || !value.name.trim() ||
      typeof value.revision !== "string" || !value.revision || value.revision.includes("\0")) {
    throw new Error("Invalid observation response.");
  }
  const { name, revision } = value;
  return { id: value.id, name, revision };
}

export function observationClient(service, current) {
  const ask = serviceRequest(service, current);
  const requireProject = async project => {
    if (!await allowsScopedProject(service, ask, project)) throw new Error("Invalid observation project.");
  };
  const requireId = id => {
    if (!issueId(id)) throw new Error("Invalid observation target.");
  };
  const write = async (operation, params, status, expectedName) => {
    if (!scopedProject(service, params.project)) await requireProject(params.project);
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
          case "scope_unverified": throw new ObservationRefusal("Could not verify this Creation. Your note is still here.");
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

  const overviewWithNames = async () => {
    const { observations, total, projectNames } = await ask("observation.overview");
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(observations) ||
        observations.length !== Math.min(total, 8)) throw new Error("Invalid observation overview.");
    const registered = observations.some(row => !scopedProject(service, row?.project)) ? await registeredProjects(service, ask) : [];
    const rows = observations.map(value => {
      const target = observationTarget(value ?? {});
      if (!target || (!scopedProject(service, target.project) && !registered.includes(target.project))) {
        throw new Error("Invalid observation target.");
      }
      return { ...record(value, target.project), project: target.project };
    });
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Duplicate observations.");
    return { rows, total, projectNames };
  };
  return {
    async overview() {
      const { rows, total } = await overviewWithNames();
      return { rows, total };
    },
    overviewWithNames,
    projects: () => registeredProjects(service, ask),
    projectInventory: () => projectInventory(service, ask),
    async list(project) {
      if (!scopedProject(service, project)) await requireProject(project);
      const response = await ask("observation.list", { project });
      const { observations } = response;
      if (!Array.isArray(observations)) throw new Error("Invalid observation list.");
      const rows = observations.map(value => record(value, project, "observation", undefined, response));
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Duplicate observations.");
      return rows;
    },
    async get(project, id) {
      requireId(id);
      if (!scopedProject(service, project)) await requireProject(project);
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
      return write("observation.create", { project, text }, "observation", text);
    },
    async patch(project, current, text, status) {
      requireId(current?.id);
      return write("observation.patch", { project, id: current.id, revision: current.revision,
        ...(text !== undefined && text !== current.name ? { text } : {}),
        ...(status ? { status } : {}),
      }, status ?? "observation", text ?? current.name);
    },
  };
}
