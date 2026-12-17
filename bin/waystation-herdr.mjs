#!/usr/bin/env node
import { homedir } from "node:os";
import { creationRequest } from "../src/creation-client.mjs";
import { closeDashboardGraphics, dashboardGraphics, sweepDashboardGraphics } from "../src/dashboard-assets.mjs";
import { validDashboardInput } from "../src/dashboard-client.mjs";
import { validMagazineInput } from "../src/magazine-document.mjs";
import { requireServiceConfig, serviceDashboard, serviceMagazine, serviceObservation, serviceSettings, serviceWick } from "../src/service-client.mjs";

const fields = new Map([
  ["creation.list", []],
  ["creation.identify", ["folder", "machine", "systemId"]],
  ["creation.remember", ["folder", "machine", "systemId"]],
  ["creation.resolve", ["project", "systemId"]],
  ["projects.list", []],
  ["observation.overview", []],
  ["observation.list", ["project"]],
  ["observation.get", ["project", "id"]],
  ["observation.create", ["project", "text"]],
  ["observation.patch", ["project", "id", "revision"]],
  ["settings.get", []],
  ["settings.update", ["wickModel"]],
  ["wick.latest", ["project"]],
  ["wick.issue", ["project", "id"]],
]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value) => typeof value === "string" && !!value.trim();
const failure = (code, message) => ({ ok: false, error: { code, message } });

function parseRequest(args) {
  if (args.length !== 1) throw new Error("Expected one JSON request argument.");
  let request;
  try { request = JSON.parse(args[0]); }
  catch { throw new Error("Expected a valid JSON request."); }
  if (!isObject(request) ||
      Object.keys(request).some((key) => !["url", "project", "operation", "params"].includes(key))) {
    throw new Error("Invalid request fields.");
  }
  const { operation, params } = request;
  if (typeof operation === "string" && operation.startsWith("magazine.")) {
    const action = operation.slice("magazine.".length);
    if (!validMagazineInput(["graphics", "releaseGraphics"].includes(action) ? "page" : action, params)) {
      throw new Error("Invalid magazine operation or parameters.");
    }
    return request;
  }
  if (typeof operation === "string" && operation.startsWith("dashboard.")) {
    const action = operation.slice("dashboard.".length);
    const valid = action === "sweepGraphics"
      ? isObject(params) && Object.keys(params).every((key) => key === "startup" && params[key] === true)
      : validDashboardInput(["graphics", "releaseGraphics"].includes(action) ? "edition" : action, params);
    if (!valid) {
      throw new Error("Invalid dashboard operation or parameters.");
    }
    return request;
  }
  const required = fields.get(operation);
  if (!required) throw new Error("Unsupported operation.");
  const patch = operation === "observation.patch";
  const optional = patch ? ["text", "status"] : operation === "creation.resolve" ? ["folder"] : [];
  const allowed = [...required, ...optional];
  if (!isObject(params) || required.some((key) => !Object.hasOwn(params, key)) ||
      Object.entries(params).some(([key, value]) =>
        !allowed.includes(key) || !(nonempty(value) || (key === "machine" && value === null))) ||
      (patch && ((!Object.hasOwn(params, "text") && !Object.hasOwn(params, "status")) ||
        (Object.hasOwn(params, "status") && !["open", "closed"].includes(params.status))))) {
    throw new Error("Invalid operation parameters.");
  }
  return request;
}

function serviceEnvironment({ url, project, operation, params }) {
  if (!nonempty(url) || (project !== undefined && !nonempty(project))) {
    throw new Error("An explicit HTTPS origin and, if provided, a project slug are required.");
  }
  // Do not inherit Waystation mode, transport, or project from the launching process.
  const env = { WAYSTATION_URL: url, WAYSTATION_PROJECT:
    project ?? (operation.startsWith("observation.") ? params.project : undefined) };
  requireServiceConfig(env);
  return env;
}

function herdrProfile() {
  const { HERDR_APP_HOME: override, XDG_CONFIG_HOME: configHome, HOME: home } = process.env;
  // Don't normalize away traversal or silently fall back from a bad override.
  if (override !== undefined) return override;
  if (process.platform === "win32") {
    const base = homedir();
    return `${base}${/[\\/]$/.test(base) ? "" : "\\"}.config\\herdr-app`;
  }
  const base = configHome || home;
  const relative = configHome ? "herdr-app" : ".config/herdr-app";
  return base?.startsWith("/") ? `${base}${base.endsWith("/") ? "" : "/"}${relative}` : undefined;
}

async function dispatch(operation, params, env) {
  if (operation === "projects.list") {
    const inventory = await serviceObservation("projects", params, env);
    const configuredProject = env.WAYSTATION_PROJECT;
    // The service client has verified that this canonical project belongs to
    // the configured selector. Carry that binding across the adapter boundary.
    return configuredProject && inventory.projects[0] !== configuredProject
      ? { ...inventory, configuredProject } : inventory;
  }
  const [resource, action] = operation.split(".");
  if (resource === "creation") return creationRequest(action, params, env, { includeRoot: true });
  if (resource === "observation") return serviceObservation(action, params, env);
  if (["dashboard", "magazine"].includes(resource) && ["graphics", "releaseGraphics", "sweepGraphics"].includes(action)) {
    const root = herdrProfile();
    if (action === "graphics") return dashboardGraphics(params, env, root);
    if (action === "releaseGraphics") return closeDashboardGraphics(params, env, root);
    return sweepDashboardGraphics(params, root);
  }
  if (resource === "magazine") {
    const result = await serviceMagazine(action, params, env);
    if (action === "page") {
      const { illustrationBytes, ...page } = result;
      return page;
    }
    const configuredProject = env.WAYSTATION_PROJECT;
    return configuredProject && configuredProject !== result.scope.project
      ? { ...result, configuredProject } : result;
  }
  if (resource === "dashboard") return serviceDashboard(action, params, env);
  if (resource === "settings") return serviceSettings(action, params, env);
  return serviceWick(action, params, env);
}

async function reply(args) {
  let request;
  try { request = parseRequest(args); }
  catch (error) { return failure("invalid_request", error.message); }
  let env;
  try { env = serviceEnvironment(request); }
  catch (error) { return failure("invalid_configuration", error.message); }
  try {
    const result = await dispatch(request.operation, request.params, env);
    // The service client verified these aliases against the authority. Carry
    // the requested reference alongside a changed reply for the Herdr consumer.
    const { id, project } = request.params;
    const resolvedProject = result.project ?? (request.operation === "observation.list" ? result.observations[0]?.project : undefined);
    return { ok: true, result,
      ...(id && result.id !== id ? { requestedIssueId: id } : {}),
      ...(project && resolvedProject && resolvedProject !== project ? { requestedProject: project } : {}),
    };
  } catch (error) {
    if (request.operation === "creation.identify" &&
        ["checkout_changed", "repository_ambiguous"].includes(error?.code)) {
      return failure("checkout_changed", "The checkout project or its Herdr machine no longer matches.");
    }
    switch (error?.code) {
      case "ECONNREFUSED":
        return failure("service_unreachable", "The Waystation service refused the connection.");
      case "service_busy":
        return failure(error.code, request.operation === "settings.update"
          ? "The Waystation service is busy and did not start the settings save."
          : "The Waystation service is busy and did not start the checkout write.");
      case "write_disabled":
        return failure("writes_disabled", "Writes are disabled on the Waystation service.");
      case "invalid_request":
        if (request.operation === "settings.update") {
          return failure(error.code, "Enter a model as provider/model[#variant], up to 256 characters.");
        }
        return failure("service_error", `The Waystation service could not complete ${request.operation}.`);
      case "project_unregistered":
      case "project_unavailable":
        return failure("unregistered", "No registered project is available for this request.");
      case "scope_unverified":
        return failure(error.code, "The observation write was not sent because its project scope could not be verified.");
      case "body_too_large":
        return failure("request_too_large", "The request exceeds the Waystation service size limit.");
      case "observation_unavailable":
        return failure(error.code, "The observation is no longer available.");
      case "edition_unavailable":
        return request.operation === "dashboard.graphics" || request.operation.startsWith("magazine.")
          ? failure(error.code, "The Wick edition is no longer available.")
          : failure("service_error", `The Waystation service could not complete ${request.operation}.`);
      case "graphics_unavailable":
        return failure(error.code, "Wick graphics could not use the local Herdr asset cache.");
      case "verification_failed":
        return failure(error.code, "Could not verify the checkout and its Herdr machine.");
      case "revision_conflict":
        return failure(error.code, "The observation changed. Review the latest version before saving.");
      case "write_outcome_unknown": {
        if (request.operation === "dashboard.refresh") {
          return failure(error.code, "The dashboard refresh may have started. Check its outcome before trying again.");
        }
        const resource = request.operation === "creation.remember" ? "checkout" :
          request.operation === "settings.update" ? "settings" : "observation";
        return failure(error.code, `The ${resource} write may have succeeded. Check the service before trying again.`);
      }
      default:
        return failure("service_error", `The Waystation service could not complete ${request.operation}.`);
    }
  }
}

process.stdout.write(`${JSON.stringify(await reply(process.argv.slice(2)))}\n`);
