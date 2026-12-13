import { exec, hc, layout, machines, window } from "herdr";
import { findNode } from "./sidebar.js";

const safeId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const drivePath = /^[A-Za-z]:[\\/]/;
const pathText = value => typeof value === "string" && value.length <= 4096 && !/[\0\r\n]/.test(value);
const localPath = value => pathText(value) && value.startsWith("/");
export const absoluteFolder = value => localPath(value) || (pathText(value) && drivePath.test(value));
export const folderOn = (value, machine) => machine !== null ? absoluteFolder(value) :
  window()?.platform === "windows" ? pathText(value) && drivePath.test(value) : localPath(value);

const validOutput = (result, limit) => typeof result?.stdout === "string" && result.stdout.length <= limit;

function parseCore(result) {
  if (result?.code !== 0 || !validOutput(result, 1024 * 1024)) {
    throw new Error("Could not read command response.");
  }
  return JSON.parse(result.stdout);
}

function checkout(value) {
  const { project, systemId, folder } = value ?? {};
  if (!projectSlug(project) || !safeId(systemId) || !absoluteFolder(folder)) throw new Error("Invalid checkout.");
  return { project, systemId, folder };
}

const storedFolderKey = folder => localPath(folder) ? folder : folderKey(folder);
export const checkoutKey = ({ project, systemId, folder }) => JSON.stringify([project, systemId, storedFolderKey(folder)]);

export const supportedPlatform = platform => platform === "linux" || platform === "windows";
export const projectSlug = value => typeof value === "string" && /^[a-z0-9]+$/.test(value) && value !== "global";
export const issueId = value => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(value);
const argument = value => typeof value === "string" && !value.includes("\0");

export function displayProjectName(value) {
  return typeof value === "string" && value.trim() && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)
    ? value.trim() : undefined;
}

export function projectName(projectNames, project) {
  if (projectNames && typeof projectNames === "object" && !Array.isArray(projectNames) &&
      Object.hasOwn(projectNames, project)) return displayProjectName(projectNames[project]);
}

function ipv6(host) {
  if (!/^[0-9a-f:.]+$/i.test(host) || (host.match(/::/g) ?? []).length > 1) return false;
  const compressed = host.includes("::");
  const parts = compressed ? host.split("::") : [host];
  const groups = parts.flatMap(part => part ? part.split(":") : []);
  let count = 0;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group.includes(".")) {
      const octets = group.split(".");
      if (i !== groups.length - 1 || !host.endsWith(group) || octets.length !== 4 || !octets.every(octet =>
        /^(?:0|[1-9][0-9]{0,2})$/.test(octet) && +octet <= 255)) return false;
      count += 2;
    } else {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return false;
      count++;
    }
  }
  return compressed ? count < 8 : count === 8;
}

function httpsEndpoint(value) {
  if (typeof value !== "string") return false;
  const match = /^https:\/\/(\[[0-9a-f:.]+\]|[a-zA-Z0-9.-]+)(?::([0-9]*))?\/?$/i.exec(value);
  if (!match || (match[2] && +match[2] > 65535)) return false;
  const host = match[1];
  if (host.startsWith("[")) return ipv6(host.slice(1, -1));
  if (host.length > 253 || !host.split(".").every(label =>
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))) return false;
  const labels = host.split(".");
  if (/^[0-9.]+$/.test(host)) return labels.length === 4 &&
    labels.every(part => +part <= 255 && (part === "0" || !part.startsWith("0")));
  return !/^(?:[0-9]+|0x[0-9a-f]*)$/i.test(labels[labels.length - 1]);
}

function serviceConfig(service) {
  if (!service || typeof service !== "object" || Array.isArray(service) ||
      !argument(service.command) || !service.command.trim() || !Array.isArray(service.args) ||
      !service.args.every(argument) || !httpsEndpoint(service.url) ||
      (service.project !== undefined && !projectSlug(service.project))) return null;
  const { command, args, url, project } = service;
  return { command, args: [...args], url, ...(project === undefined ? {} : { project }) };
}

export function layoutService(root = layout()) {
  if (!supportedPlatform(window()?.platform)) return null;
  const content = findNode(root, "spaces")?.content;
  if (content?.mod !== "waystation-creations" || content.props?.part !== "spaces") return null;
  return serviceConfig(content.props.waystationService);
}

export function sameService(a, b) {
  if (!a || !b) return a === b;
  return a.command === b.command && a.url === b.url && a.project === b.project &&
    Array.isArray(b.args) && a.args.length === b.args.length && a.args.every((arg, i) => arg === b.args[i]);
}

export const scopedProject = (service, project) => projectSlug(project) &&
  (service.project === undefined || service.project === project);

const selectorBinding = Symbol("verified selector binding");
export const matchesServiceIssue = (result, id) => result?.id === id || result?.[selectorBinding]?.id === id;
export const matchesServiceProject = (result, actual, project) => projectSlug(actual) &&
  (actual === project || (result?.[selectorBinding]?.canonicalProject === actual && result[selectorBinding].project === project));

export class ServiceRejection extends Error {
  constructor(operation, code) {
    super(`Waystation rejected ${operation}.`);
    this.operation = operation;
    this.code = code;
  }
}
export class ServiceUnconfirmed extends Error {
  constructor(operation, message) {
    super(message);
    this.operation = operation;
  }
}

export function serviceRequest(service, current) {
  const { command, args, url, project } = service;
  return async (operation, params = {}, { timeout = 10_000, write = false } = {}) => {
    if (!current()) throw new Error("Waystation service changed.");
    const request = { url, ...(project === undefined ? {} : { project }), operation, params };
    let output, reply;
    try {
      output = await exec(command, [...args, JSON.stringify(request)], { on: null, timeout });
      // Match Herdr's output cap. The adapter may combine multiple service pages.
      if (validOutput(output, 8 * 1024 * 1024)) reply = JSON.parse(output.stdout);
    } catch {
      // A missing reply cannot confirm whether an already dispatched write ran.
    }
    if (!write && !current()) throw new Error("Waystation service changed.");
    if (reply?.ok === false && typeof reply.error?.code === "string" && reply.error.code &&
        typeof reply.error.message === "string" && reply.error.message) {
      throw new ServiceRejection(operation, reply.error.code);
    }
    if (output?.code === 0 && reply?.ok === true && Object.hasOwn(reply, "result")) {
      const { result, requestedProject, requestedIssueId } = reply;
      const canonicalProject = result?.project ?? (operation === "observation.list" ? result?.observations?.[0]?.project : undefined);
      if ((requestedProject !== undefined && (requestedProject !== params.project || !projectSlug(requestedProject) ||
            !projectSlug(canonicalProject) || requestedProject === canonicalProject)) ||
          (requestedIssueId !== undefined && (requestedIssueId !== params.id || !issueId(requestedIssueId) ||
            !issueId(result?.id) || requestedIssueId === result.id))) {
        throw new ServiceUnconfirmed(operation, `Invalid selector binding for ${operation}.`);
      }
      if (requestedProject !== undefined || requestedIssueId !== undefined) Object.defineProperty(result, selectorBinding, {
        value: { project: requestedProject, canonicalProject, id: requestedIssueId },
      });
      return result;
    }
    throw new ServiceUnconfirmed(operation, `No valid reply for ${operation}.`);
  };
}

export async function projectInventory(service, ask) {
  const { projects, configuredProject, projectNames } = await ask("projects.list") ?? {};
  if (!Array.isArray(projects) || !projects.every(projectSlug) || new Set(projects).size !== projects.length) {
    throw new ServiceUnconfirmed("projects.list", "Invalid registered project list.");
  }
  if (service.project === undefined) return { projects, projectNames };
  // Legacy inventories may list other projects. They only prove an exact pin;
  // a renamed pin requires a single result and the adapter's verified binding.
  if (projects.includes(service.project)) return { projects: [service.project], projectNames };
  if (projects.length !== 1 || configuredProject !== service.project) {
    throw new ServiceUnconfirmed("projects.list", "Invalid scoped project list.");
  }
  Object.defineProperty(projects, selectorBinding, { value: { project: configuredProject, canonicalProject: projects[0] } });
  return { projects, projectNames };
}

export async function registeredProjects(service, ask) {
  return (await projectInventory(service, ask)).projects;
}

export function registeredProject(projects, project) {
  if (projects?.includes(project)) return project;
  const binding = projects?.[selectorBinding];
  return binding && binding.project === project ? binding.canonicalProject : undefined;
}

export const allowsScopedProject = async (service, ask, project) => projectSlug(project) &&
  (scopedProject(service, project) || (await registeredProjects(service, ask)).includes(project));

export function creationClient(service, current) {
  const ask = serviceRequest(service, current);
  const allowsProject = project => allowsScopedProject(service, ask, project);
  const target = (folder, { machine, systemId }) => {
    if (!safeId(systemId) || (machine !== null && !safeId(machine)) || !folderOn(folder, machine)) {
      throw new Error("Invalid checkout target.");
    }
    return { folder, machine, systemId };
  };
  const listWithNames = async () => {
    const data = await ask("creation.list", {}, { timeout: 5_000 });
    if (!Array.isArray(data?.checkouts)) throw new Error("Invalid checkout list.");
    const rows = new Map();
    const exact = new Set();
    let registered;
    for (const value of data.checkouts) {
      const row = checkout(value);
      if (!scopedProject(service, row.project)) {
        registered ??= await registeredProjects(service, ask);
        if (!registered.includes(row.project)) throw new Error("Invalid checkout scope.");
      }
      const literal = JSON.stringify([row.project, row.systemId, row.folder]);
      if (exact.has(literal)) throw new Error("Duplicate checkout.");
      exact.add(literal);
      const key = checkoutKey(row);
      if (!rows.has(key)) rows.set(key, row);
    }
    return { rows, projectNames: data.projectNames };
  };
  const rememberWithName = async (folder, route) => {
    const data = await ask("creation.remember", target(folder, route), { timeout: 45_000, write: true });
    const row = checkout(data);
    if (!current() || !await allowsProject(row.project) || row.systemId !== route.systemId ||
        !folderOn(row.folder, route.machine) || storedFolderKey(row.folder) !== storedFolderKey(folder)) {
      throw new Error("Incorrect remembered directory.");
    }
    return { row, projectName: displayProjectName(data.projectName) };
  };
  const resolveWithName = async linked => {
    const { project, systemId, folder } = linked;
    if (!safeId(systemId) || !absoluteFolder(folder) ||
        (!scopedProject(service, project) && !await allowsProject(project))) {
      throw new Error("Invalid checkout target.");
    }
    const data = await ask("creation.resolve", { project, systemId, folder }, { timeout: 45_000 });
    const row = checkout(data);
    if (!matchesServiceProject(data, row.project, project) ||
        checkoutKey(row) !== checkoutKey({ ...linked, project: row.project }) ||
        (data.machine !== null && !safeId(data.machine)) || !folderOn(row.folder, data.machine)) {
      throw new Error("Checkout changed.");
    }
    return {
      row: { ...linked, project: row.project, machine: data.machine },
      projectName: displayProjectName(data.projectName),
    };
  };
  const identifyCheckout = async (folder, route, timeout = 2_000) => {
    const { project, root } = await ask("creation.identify", target(folder, route), { timeout });
    if (!await allowsProject(project)) throw new Error("Invalid checkout identity.");
    return { project, root: folderOn(root, route.machine) && drivePath.test(root) === drivePath.test(folder) ? root : null };
  };
  return {
    list: async () => (await listWithNames()).rows,
    listWithNames,
    remember: async (folder, route) => (await rememberWithName(folder, route)).row,
    rememberWithName,
    resolve: async linked => (await resolveWithName(linked)).row,
    resolveWithName,
    identify: async (folder, route, timeout) => (await identifyCheckout(folder, route, timeout)).project,
    identifyCheckout,
  };
}

// Native Herdr route hints are not checkout proof. The adapter verifies the
// permanent identity and repository before remember, resolve or identify succeeds.
export async function coreRoutes() {
  const [status, list] = await Promise.all([hc(["server", "status", "--json"]), hc(["machine", "ls", "--json"])]);
  const localId = parseCore(status)?.core?.id;
  const remotes = parseCore(list)?.machines;
  if (!safeId(localId) || !Array.isArray(remotes) || remotes.some(item => typeof item?.name !== "string")) {
    throw new Error("Invalid machine routes.");
  }
  return {
    localId,
    remotes: remotes.map(item => ({
      systemId: item.id, machine: item.name, connected: item.state === "connected", temporary: item.temporary,
    })),
  };
}

export function routeFor(routes, systemId) {
  if (!routes || !safeId(systemId)) return null;
  const remotes = routes.remotes.filter(route => route.systemId === systemId);
  if (systemId === routes.localId) {
    return remotes.length ? null : { systemId, machine: null, connected: routes.localConnected !== false };
  }
  const [route] = remotes;
  if (remotes.length !== 1 || !safeId(route.machine) || route.temporary !== false ||
      routes.remotes.filter(item => item.machine === route.machine).length !== 1) return null;
  return route;
}

export function routeForAlias(routes, machine) {
  const id = machine === null ? routes.localId : routes.remotes.find(route => route.machine === machine)?.systemId;
  return routeFor(routes, id);
}

export function ready(route) {
  return Boolean(route?.connected && machines().some(slot => slot.name === route.machine && slot.layout === "ready"));
}

// Ignore separator spellings and Windows drive-letter case, not directory case,
// dot segments or symlinks. Keep the original path for adapter requests.
export function folderKey(folder) {
  if (!absoluteFolder(folder)) return null;
  if (localPath(folder)) return folder.replace(/\/+$/, "") || (folder === "//" ? "//" : "/");
  return (folder[0].toUpperCase() + folder.slice(1).replace(/[\\/]+/g, "/")).replace(/\/$/, "");
}

export function folderMatch(folder, root) {
  const left = folderKey(folder), right = folderKey(root);
  if (left === null || right === null) return "none";
  if (left === right) return "exact";
  return !localPath(folder) && !localPath(root) && left.toLowerCase() === right.toLowerCase() ? "uncertain" : "none";
}
