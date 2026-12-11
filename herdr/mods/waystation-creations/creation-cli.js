import { exec, hc, machines } from "herdr";

const safeId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const drivePath = /^[A-Za-z]:[\\/]/;
const pathText = value => typeof value === "string" && value.length <= 4096 && !/[\0\r\n]/.test(value);
const localPath = value => pathText(value) && value.startsWith("/");
export const absoluteFolder = value => localPath(value) || (pathText(value) && drivePath.test(value));
export const folderOn = (value, machine) => machine === null ? localPath(value) : absoluteFolder(value);

function parse(result) {
  if (result?.code !== 0 || typeof result.stdout !== "string" || result.stdout.length > 1024 * 1024) {
    throw new Error("Could not read command response.");
  }
  return JSON.parse(result.stdout);
}

function checkout(value) {
  const { project, systemId, folder } = value ?? {};
  if (typeof project !== "string" || !/^[a-z0-9]+$/.test(project) || project === "global" ||
      !safeId(systemId) || !absoluteFolder(folder)) throw new Error("Invalid checkout.");
  return { project, systemId, folder };
}

export const checkoutKey = ({ project, systemId }) => `${project}/${systemId}`;

export function localAuthority(command, store, area) {
  if ((command !== "waystation" && !localPath(command)) || (store !== undefined && !localPath(store))) return null;
  const prefix = store === undefined ? [area] : [area, "--store", store];
  return (args, timeout) => exec(command, [...prefix, ...args], { on: null, timeout });
}

export function creationCli(command, store) {
  const authority = localAuthority(command, store, "creation");
  if (!authority) return null;
  const ask = async (args, timeout) => parse(await authority(args, timeout));
  return {
    async list(timeout = 5_000) {
      const data = await ask(["list"], timeout);
      if (!Array.isArray(data?.checkouts)) throw new Error("Invalid checkout list.");
      const rows = new Map();
      for (const value of data.checkouts) {
        const row = checkout(value);
        const key = checkoutKey(row);
        if (rows.has(key)) throw new Error("Duplicate checkout.");
        rows.set(key, row);
      }
      return rows;
    },
    async link(folder, route) {
      const args = ["link", "--folder", folder];
      if (route.machine !== null) args.push("--machine", route.machine);
      args.push("--system-id", route.systemId);
      const row = checkout(await ask(args, 45_000));
      if (row.systemId !== route.systemId) throw new Error("Incorrect checkout machine.");
      return row;
    },
    async resolve(linked, timeout = 45_000) {
      const data = await ask(["resolve", linked.project, linked.systemId], timeout);
      const row = checkout(data);
      if (checkoutKey(row) !== checkoutKey(linked) || row.folder !== linked.folder ||
          (data.machine !== null && !safeId(data.machine)) || !folderOn(row.folder, data.machine)) {
        throw new Error("Checkout changed.");
      }
      return { ...row, machine: data.machine };
    },
  };
}

export async function coreRoutes() {
  const [status, list] = await Promise.all([hc(["server", "status", "--json"]), hc(["machine", "ls", "--json"])]);
  const localId = parse(status)?.core?.id;
  const remotes = parse(list)?.machines;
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
  if (systemId === routes.localId) return remotes.length ? null : { systemId, machine: null, connected: true };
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

// Compare only spellings of the same starting folder. Do not resolve dot segments,
// symlinks or parent folders. Windows directory case can be significant.
export function folderMatch(folder, root) {
  if (folder === root) return "exact";
  const trim = value => value.replace(/\/+$/, "");
  if (localPath(root) && localPath(folder)) {
    // A leading double slash can have special meaning on a POSIX machine.
    const posix = value => trim(value) || (value === "//" ? "//" : "/");
    return posix(folder) === posix(root) ? "exact" : "none";
  }
  if (!absoluteFolder(root) || !absoluteFolder(folder) || !drivePath.test(root) || !drivePath.test(folder)) return "none";
  const windows = value => trim(value[0].toUpperCase() + value.slice(1).replace(/\\/g, "/"));
  const left = windows(folder), right = windows(root);
  if (left === right) return "exact";
  return left.toLowerCase() === right.toLowerCase() ? "uncertain" : "none";
}
