import { localAuthority } from "./creation-cli.js";
import { exec, layout, window } from "herdr";
import { findNode } from "./sidebar.js";

const projectSlug = value => typeof value === "string" && /^[a-z0-9]+$/.test(value) && value !== "global";
const issueId = value => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(value);
export const singleLine = value => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
const argument = value => typeof value === "string" && !value.includes("\0");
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

export function observationAuthority(options, platform) {
  if (Object.prototype.hasOwnProperty.call(options ?? {}, "observationService")) {
    const service = options.observationService;
    if (!["linux", "windows"].includes(platform) || !service || typeof service !== "object" ||
        !argument(service.command) || !service.command.trim() || !Array.isArray(service.args) ||
        !service.args.every(argument) || !projectSlug(service.project) ||
        !httpsEndpoint(service.url)) return null;
    return { observationService: { command: service.command, args: [...service.args],
      url: service.url, project: service.project } };
  }
  if (platform !== "linux" || !localAuthority(options?.creationCli, options?.creationStore, "observation")) return null;
  return { creationCli: options.creationCli, ...(options.creationStore === undefined ? {} : { creationStore: options.creationStore }) };
}

export function layoutObservationAuthority() {
  const content = findNode(layout(), "spaces")?.content;
  if (content?.mod !== "waystation-creations" || content.props?.part !== "spaces") return null;
  return observationAuthority(content.props, window()?.platform);
}

export function sameObservationAuthority(a, b) {
  if (!a || !b) return a === b;
  const x = a.observationService, y = b.observationService;
  if (x || y) return Boolean(x && y && x.command === y.command && x.url === y.url &&
    x.project === y.project && x.args.length === y.args.length && x.args.every((arg, i) => arg === y.args[i]));
  return a.creationCli === b.creationCli && a.creationStore === b.creationStore;
}

export class ObservationConflict extends Error {}
export class ObservationUnknown extends Error {}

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

export function observationCli(config, current = () => true) {
  const service = config.observationService;
  const authority = service
    ? (args, timeout) => exec(service.command, [...service.args, "observation", "--service-url", service.url,
      "--service-project", service.project, ...args], { on: null, timeout })
    : localAuthority(config.creationCli, config.creationStore, "observation");
  if (!authority) return null;
  const ask = async (args, summary = true, write = false) => {
    if (!current()) throw new Error("Observation authority changed.");
    let result;
    try { result = await authority(summary ? ["--format", "summary", ...args] : args, 10_000); }
    catch (error) { if (write) throw new ObservationUnknown(); throw error; }
    if (!write && !current()) throw new Error("Observation authority changed.");
    if (write && (!result || !Number.isInteger(result.code))) throw new ObservationUnknown();
    if (result?.code !== 0) {
      if (write && /observation write outcome unknown/i.test(result?.stderr ?? "")) throw new ObservationUnknown();
      if (/^(?:waystation: )?(?:Revision conflict(?::|$)|Invalid observation issue;)/m.test(result?.stderr ?? "")) {
        throw new ObservationConflict();
      }
      throw new Error("Observation command failed.");
    }
    try { return JSON.parse(result.stdout); }
    catch (error) { if (write) throw new ObservationUnknown(); throw error; }
  };

  return {
    async overview() {
      const { observations, total } = await ask(["overview"], false);
      if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(observations) ||
          observations.length !== Math.min(total, 8)) throw new Error("Invalid observation overview.");
      const rows = observations.map(value => {
        const target = observationTarget(value ?? {});
        if (!target || (service && target.project !== service.project)) throw new Error("Invalid observation target.");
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
      return service ? projects.filter(project => project === service.project) : projects;
    },
    async list(project) {
      if (!projectSlug(project) || (service && project !== service.project)) throw new Error("Invalid project.");
      const { observations } = await ask(["list", "--project", project]);
      if (!Array.isArray(observations)) throw new Error("Invalid observation list.");
      const rows = observations.map(value => record(value, project));
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Duplicate observations.");
      return rows;
    },
    async get(project, id) {
      if (!observationTarget({ project, id }) || (service && project !== service.project)) throw new Error("Invalid target.");
      return record(await ask(["get", "--project", project, "--id", id]), project, "observation", id);
    },
    async create(project, text) {
      if (!projectSlug(project) || (service && project !== service.project)) throw new Error("Invalid project.");
      const result = await ask(["create", "--project", project, "--text", text], true, true);
      try {
        const row = record(result, project);
        if (row.name !== text) throw new Error();
        return row;
      } catch { throw new ObservationUnknown(); }
    },
    async patch(project, current, text, status) {
      if (!observationTarget({ project, id: current?.id }) || (service && project !== service.project)) throw new Error("Invalid target.");
      const args = ["patch", "--project", project, "--id", current.id, "--revision", current.revision];
      if (text !== undefined && text !== current.name) args.push("--text", text);
      if (status) args.push("--status", status);
      const result = await ask(args, true, true);
      try {
        const row = record(result, project, status ?? "observation", current.id);
        if (row.name !== (text ?? current.name)) throw new Error();
        return row;
      } catch { throw new ObservationUnknown(); }
    },
  };
}
