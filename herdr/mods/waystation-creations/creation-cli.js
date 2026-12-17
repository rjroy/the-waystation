import { exec, hc, layout, machines, shared, window } from "herdr";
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

// RFC 3492 decoding for a DNS-length A-label. Some URL runtimes pass invalid
// ASCII A-labels through unchanged; validate IDNA by round-tripping Unicode.
// Keep this in sync with the Wick reader (Herdr isolates mod imports).
function decodeALabel(label) {
  const encoded = label.slice(4);
  const delimiter = encoded.lastIndexOf("-");
  const points = Array.from(encoded.slice(0, Math.max(0, delimiter)), char => char.charCodeAt(0));
  let index = 0, code = 128, bias = 72;
  for (let pos = delimiter + 1; pos < encoded.length;) {
    const prior = index;
    let weight = 1;
    for (let k = 36;; k += 36) {
      const char = encoded.charCodeAt(pos++);
      const digit = char >= 97 && char <= 122 ? char - 97 : char >= 48 && char <= 57 ? char - 22 : -1;
      if (digit < 0) return null;
      index += digit * weight;
      if (!Number.isSafeInteger(index)) return null;
      const threshold = Math.max(1, Math.min(26, k - bias));
      if (digit < threshold) break;
      weight *= 36 - threshold;
      if (!Number.isSafeInteger(weight)) return null;
    }
    const length = points.length + 1;
    code += Math.floor(index / length);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
    let delta = Math.floor((index - prior) / (prior === 0 ? 700 : 2));
    delta += Math.floor(delta / length);
    let offset = 0;
    while (delta > 455) { delta = Math.floor(delta / 35); offset += 36; }
    bias = offset + Math.floor(36 * delta / (delta + 38));
    index %= length;
    points.splice(index++, 0, code);
  }
  return points.length ? String.fromCodePoint(...points) : null;
}

export function httpsOrigin(value, allowEmptyPort = false) {
  if (typeof value !== "string") return null;
  const match = /^https:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d*))?\/?(?![\s\S])/i.exec(value);
  if (!match || (match[2] === "" && !allowEmptyPort) || (match[2] && +match[2] === 0)) return null;
  try {
    const { hostname, origin } = new URL(value);
    const host = match[1].toLowerCase();
    if (host.startsWith("[")) return hostname.startsWith("[") ? origin : null;
    const labels = host.split(".");
    if (host !== hostname || host.length > 253 ||
        !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    if (labels.some(label => label.startsWith("xn--"))) {
      const unicode = labels.map(label => label.startsWith("xn--") ? decodeALabel(label) : label);
      if (unicode.includes(null) || new URL(`https://${unicode.join(".")}`).hostname !== host) return null;
    }
    return origin;
  } catch {
    return null;
  }
}

export function layoutAdapter(root = layout()) {
  if (!supportedPlatform(window()?.platform)) return null;
  const content = findNode(root, "spaces")?.content;
  if (content?.mod !== "waystation-creations" || content.props?.part !== "spaces") return null;
  const service = content.props.waystationService;
  if (!service || typeof service !== "object" || Array.isArray(service) ||
      !argument(service.command) || !service.command.trim() || !Array.isArray(service.args) ||
      !service.args.every(argument) ||
      (service.project !== undefined && !projectSlug(service.project))) return null;
  const { command, args, url, project } = service;
  return { command, args: [...args], url, ...(project === undefined ? {} : { project }) };
}

// Shared is a live mirror, not the source of truth at startup. The main view
// reads the profile file before starting any service-backed children.
export const SERVICE_PREFERENCE = "waystation.local-service.v1";
export const SERVICE_PREFERENCE_LIMIT = 512;
export function decodeServicePreference(raw) {
  if (raw == null) return null;
  if (typeof raw !== "string" || raw.length > SERVICE_PREFERENCE_LIMIT) return false;
  try {
    const [url, revision] = JSON.parse(raw);
    if (httpsOrigin(url) && (revision === null || (typeof revision === "string" && /^[0-9a-f-]{36}$/.test(revision))) &&
        JSON.stringify([url, revision]) === raw) return { url, revision };
  } catch {}
  return false;
}

export function layoutService(root = layout()) {
  const adapter = layoutAdapter(root);
  if (!adapter) return null;
  const preference = decodeServicePreference(shared(SERVICE_PREFERENCE));
  if (preference === false) return null;
  const url = preference?.url ?? adapter.url;
  return httpsOrigin(url, !preference)
    ? { ...adapter, url, ...(preference?.revision ? { revision: preference.revision } : {}) } : null;
}

export function sameService(a, b) {
  if (!a || !b) return a === b;
  return a.command === b.command && a.url === b.url && a.project === b.project && a.revision === b.revision &&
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
