import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { canonicalGitHubRepository, isCanonicalGitHubRepository } from "./github-repository.mjs";
import { requireServiceConfig, serviceCreation } from "./service-client.mjs";

const safeId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const slug = (value) => typeof value === "string" && /^[a-z0-9]+$/.test(value) && value !== "global";
const pathKind = (value) => typeof value !== "string" || value.length > 4096 || /[\0\r\n]/.test(value)
  ? null : /^[A-Za-z]:[\\/]/.test(value) ? "windows" : value.startsWith("/") ? "posix" : null;

class CheckoutChanged extends Error {}

// Use only absolute entries from the machine's configured PATH. Resolve the
// executable explicitly so Windows cannot search the caller's cwd first.
function probeCommand(program, sourceEnv) {
  const windows = process.platform === "win32";
  const env = { ...sourceEnv };
  const pathVariable = Object.keys(env).find((key) => windows ? key.toUpperCase() === "PATH" : key === "PATH");
  const directories = (env[pathVariable] ?? "").split(path.delimiter)
    .map((entry) => windows ? entry.replace(/^"([^"]+)"$/, "$1") : entry)
    .filter((entry) => path.isAbsolute(entry) &&
      (!windows || path.parse(entry).root.length > 1));
  for (const key of Object.keys(env)) {
    if (windows ? key.toUpperCase() === "PATH" : key === "PATH") delete env[key];
  }
  env.PATH = directories.join(path.delimiter);
  const cwd = windows ? path.dirname(process.execPath) : "/";
  for (const dir of directories) {
    const executable = path.join(dir, windows ? `${program}.exe` : program);
    try {
      if (!statSync(executable).isFile()) continue;
      accessSync(executable, constants.X_OK);
      return { executable, cwd, env };
    } catch {
      // Try the next configured directory.
    }
  }
  throw new Error(`Cannot find ${program} on the machine's absolute PATH`);
}

function hcJson(args) {
  const { executable, cwd, env } = probeCommand("hc", process.env);
  const result = spawnSync(executable, args, {
    cwd, env,
    encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
  if (!result.error && !result.signal && result.status === 0) {
    try { return JSON.parse(result.stdout); } catch { /* Report without exposing subprocess output. */ }
  }
  throw new Error("Herdr command failed or returned invalid JSON; check machine connectivity");
}

function routes() {
  const local = hcJson(["server", "status", "--json"])?.core?.id;
  const remotes = hcJson(["machine", "ls", "--json"])?.machines;
  if (!safeId(local) || !Array.isArray(remotes)) throw new Error("Herdr machine identities are unavailable");
  return { local, remotes };
}

function routeFor({ local, remotes }, systemId) {
  const matches = remotes.filter((item) => item?.id === systemId);
  if (systemId === local && matches.length === 0) return null;
  const [remote] = matches;
  if (systemId === local || matches.length !== 1 || !safeId(remote.name) ||
      remote.state !== "connected" || remote.temporary !== false ||
      remotes.filter((item) => item?.name === remote.name).length !== 1) {
    throw new Error("Herdr machine is unavailable, temporary, or ambiguous");
  }
  return remote.name;
}

function selectRoute({ machine, systemId }) {
  const catalog = routes();
  const selected = machine === null ? catalog.local : catalog.remotes.find((item) => item?.name === machine)?.id;
  if (safeId(selected) && systemId !== undefined && selected !== systemId) {
    throw new CheckoutChanged("Herdr machine identity does not match the selected route");
  }
  if (!safeId(selected) || routeFor(catalog, selected) !== machine) {
    throw new Error("Herdr machine identity does not match the selected route");
  }
  return { machine, systemId: selected, local: catalog.local };
}

function verifyRoute({ machine, systemId, local }) {
  const catalog = routes();
  const reached = machine === null ? catalog.local : catalog.remotes.find((item) => item?.name === machine)?.id;
  if (catalog.local !== local || (safeId(reached) && reached !== systemId)) {
    throw new CheckoutChanged("Herdr machine route changed during checkout verification");
  }
  if (routeFor(catalog, systemId) !== machine) {
    throw new CheckoutChanged("Herdr machine route changed during checkout verification");
  }
}

// The source is fixed; the observed folder is passed as argv, never as code.
// Inspect on the target to get the canonical Git identity and worktree root.
const probe = `
const { spawnSync } = require("node:child_process");
const { accessSync, constants, statSync } = require("node:fs");
const path = require("node:path");
const { TextDecoder } = require("node:util");
const isCanonicalGitHubRepository = ${isCanonicalGitHubRepository.toString()};
const canonicalGitHubRepository = ${canonicalGitHubRepository.toString()};
const pathKind = ${pathKind.toString()};
const probeCommand = ${probeCommand.toString()};
try {
  const folder = process.argv[1];
  const platform = process.platform === "win32" ? "windows" : "posix";
  if (pathKind(folder) !== platform) throw new Error("invalid folder");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  env.GIT_TERMINAL_PROMPT = "0";
  function run(program, args) {
    const command = probeCommand(program, env);
    const result = spawnSync(command.executable, args, {
      cwd: command.cwd, env: command.env, timeout: 2500, maxBuffer: 65536, windowsHide: true,
    });
    if (result.error || result.signal || result.status !== 0) throw new Error("inspection failed");
    return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  }
  function id() {
    const value = JSON.parse(run("hc", ["server", "status", "--json"]))?.core?.id;
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error("identity unavailable");
    return value;
  }
  function line(value) {
    const match = /^([^\\r\\n\\0]+)\\r?\\n$/.exec(value);
    if (!match) throw new Error("invalid git output");
    return match[1];
  }
  const systemId = id();
  const root = line(run("git", ["-C", folder, "rev-parse", "--show-toplevel"]));
  if (pathKind(root) !== platform) throw new Error("invalid checkout root");
  const origin = canonicalGitHubRepository(line(run("git", ["-C", folder, "remote", "get-url", "--all", "origin"])));
  if (id() !== systemId) throw new Error("changed identity");
  process.stdout.write(JSON.stringify({ systemId, root, origin }) + "\\n");
} catch { process.exitCode = 1; }
`;

function inspect(folder, { machine, systemId }) {
  let output;
  const args = ["-e", probe, "--", folder];
  if (machine === null) {
    if (pathKind(folder) !== (process.platform === "win32" ? "windows" : "posix")) {
      throw new Error("Checkout folder is not absolute on the local machine");
    }
    const result = spawnSync(process.execPath, args, {
      cwd: process.platform === "win32" ? path.dirname(process.execPath) : "/",
      encoding: "utf8", timeout: 12000, maxBuffer: 65536, windowsHide: true,
    });
    if (result.error || result.signal || result.status !== 0) {
      throw new Error("Checkout inspection failed; check the local folder and Herdr core");
    }
    output = result.stdout;
  } else {
    // Herdr launches Node before the probe can choose a directory itself.
    // Use a system directory, never a location supplied by the checkout.
    const cwd = pathKind(folder) === "windows" ? "C:\\Windows\\System32" : "/";
    const result = hcJson(["exec", "--json", "--on", machine, "--cwd", cwd, "--timeout", "12", "--", "node", ...args]);
    if (result?.code !== 0 || result.timed_out !== false || result.truncated !== false ||
        typeof result.stdout !== "string") {
      throw new Error("Remote checkout inspection failed; check the target folder and Herdr core");
    }
    const bytes = Buffer.from(result.stdout, "base64");
    if (bytes.toString("base64") !== result.stdout) throw new Error("Invalid remote checkout response");
    try { output = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new Error("Invalid remote checkout response"); }
  }
  let value;
  try { value = JSON.parse(output); } catch { throw new Error("Invalid checkout inspection response"); }
  if (safeId(value?.systemId) && value.systemId !== systemId) {
    throw new CheckoutChanged("Reached Herdr core does not match the expected identity");
  }
  if (value?.systemId !== systemId) throw new Error("Reached Herdr core does not match the expected identity");
  if (pathKind(value.root) !== pathKind(folder)) throw new Error("Checkout root is invalid");
  // The probe emits null only after a successful origin read and core check.
  // A failed/timed-out probe never supplies this evidence.
  if (value.origin === null) throw new CheckoutChanged("Checkout origin is not a supported GitHub repository");
  if (!isCanonicalGitHubRepository(value.origin)) {
    throw new Error("Checkout root or GitHub origin is invalid");
  }
  return { repository: value.origin, root: value.root };
}

const parameters = new Map([
  ["list", []],
  ["identify", ["folder", "machine", "systemId"]],
  ["remember", ["folder", "machine", "systemId"]],
  ["resolve", ["project", "systemId", "folder"]],
]);

function validate(operation, params) {
  const allowed = parameters.get(operation);
  if (!allowed || !params || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some((key) => !allowed.includes(key))) {
    throw new Error("Invalid Creation operation or parameters");
  }
  const { project, systemId, folder, machine = null } = params;
  if (operation === "list") return;
  if (operation === "resolve") {
    if (!slug(project) || !safeId(systemId) ||
        (folder !== undefined && pathKind(folder) === null)) throw new Error("Invalid Creation checkout or project scope");
  } else if (!pathKind(folder) || (machine !== null && !safeId(machine)) ||
      (systemId !== undefined && !safeId(systemId))) {
    throw new Error("Invalid Creation folder, machine, or core identity");
  }
}

function verifyTarget(folder, machine, systemId, reportChanged) {
  try {
    const route = selectRoute({ machine, systemId });
    const checkout = inspect(folder, route);
    verifyRoute(route);
    return { route, ...checkout };
  } catch (cause) {
    const code = reportChanged && cause instanceof CheckoutChanged ? "checkout_changed" : "verification_failed";
    throw Object.assign(new Error(cause.message, { cause }), { code });
  }
}

export async function creationRequest(operation, params, env = process.env, { includeRoot = false } = {}) {
  requireServiceConfig(env);
  const scope = env.WAYSTATION_PROJECT;
  validate(operation, params);
  const scoped = scope === undefined ? {} : { project: scope };
  if (operation === "list") return serviceCreation(operation, scoped, env);
  if (operation === "resolve") {
    const { systemId } = params;
    const { project, folder, repository, projectName } = await serviceCreation(operation, params, env);
    const catalog = routes();
    const machine = routeFor(catalog, systemId);
    const route = { machine, systemId, local: catalog.local };
    if (inspect(folder, route).repository !== repository) throw new Error("Checkout GitHub origin changed");
    verifyRoute(route);
    return { project, systemId, folder, machine, ...(projectName === undefined ? {} : { projectName }) };
  }

  const { folder, machine = null, systemId } = params;
  const identifyWithRoot = includeRoot && operation === "identify";
  const { route, repository, root } = verifyTarget(folder, machine, systemId, identifyWithRoot);
  const reply = await serviceCreation(operation, operation === "remember"
    ? { ...scoped, repository, systemId: route.systemId, folder }
    : { ...scoped, repository }, env);
  try { verifyRoute(route); }
  catch (error) {
    if (identifyWithRoot && error instanceof CheckoutChanged) {
      throw Object.assign(error, { code: "checkout_changed" });
    }
    if (operation !== "remember") throw error;
    throw Object.assign(new Error("Herdr route changed after the Creation write; re-read the inventory before retrying"), {
      code: "write_outcome_unknown",
    });
  }
  return identifyWithRoot ? { ...reply, root } : reply;
}

export const creationUsage = "Usage: waystation creation list | " +
  "creation identify|remember --folder <absolute-folder> [--machine <alias>] [--system-id <id>] | " +
  "creation resolve <project> <system-id> [--folder <absolute-folder>]";

export function runCreation([operation, ...args], env = process.env) {
  const params = {};
  const flags = new Map();
  if (operation === "resolve" && args.length >= 2) {
    [params.project, params.systemId, ...args] = args;
    flags.set("--folder", "folder");
  } else if (operation === "identify" || operation === "remember") {
    flags.set("--folder", "folder");
    flags.set("--machine", "machine");
    flags.set("--system-id", "systemId");
  } else if (operation !== "list") {
    throw new Error(creationUsage);
  }
  for (let i = 0; i < args.length; i += 2) {
    const key = flags.get(args[i]);
    const value = args[i + 1];
    if (!key || Object.hasOwn(params, key) || !value || value.startsWith("--")) throw new Error(creationUsage);
    params[key] = value;
  }
  if (flags.has("--machine") && !params.folder) throw new Error(creationUsage);
  return creationRequest(operation, params, env);
}
