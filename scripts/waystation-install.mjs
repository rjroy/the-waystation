import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ArtifactError, inventoryApplication, inventoryArtifact, stageArtifact } from "./waystation-artifact.mjs";

export const appBins = {
  waystation: "./bin/waystation.mjs",
  "waystation-service": "./bin/waystation-service.mjs",
  "waystation-migrate": "./bin/waystation-migrate.mjs",
  "waystation-herdr": "./bin/waystation-herdr.mjs",
};
const appExports = { ".": "./src/server.mjs", "./tui": "./src/tui.tsx" };
const layout = "layouts/waystation.json";
export { layout as layoutPath };
const wickIcon = "icons/book-open.svg";
const legacyWickIcon = "mods/waystation-creations/icons/wick-dashboard.svg";
const modAssets = {
  "waystation-activity": ["activity.js", "cached-icons.js", "icons/inbox.svg", "icons/play.svg"],
  "waystation-chrome": [
    "approved-a5.svg", "fonts/IMFellEnglishSC-Regular.ttf", "fonts/OFL-IMFellEnglishSC.txt",
    "fonts/OFL-SourceSans3.txt", "fonts/SourceSans3-Bold.ttf", "fonts/SourceSans3-Medium.ttf",
    "fonts/SourceSans3-Regular.ttf", "fonts/SourceSans3-SemiBold.ttf",
  ],
  "waystation-creations": [
    "LICENSE", "PROVENANCE.md", "agents.js", "cached-icons.js", "creation-cli.js", "linked-projects.js", "menus.js",
    "observation-cli.js", "observation-sidebar.js", "observations.js", "project-icon.js", "sidebar.js", "spaces.js",
    "wick-cli.js", "wick-sidebar.js", "icons/cube.svg", "icons/binoculars.svg", "icons/compass-star.svg",
    wickIcon,
  ],
  // Magazine still uses this mod ID in stored Herdr layouts.
  "wick-dashboard": [],
};
const modNames = Object.keys(modAssets);
export const managedMods = Object.freeze(modNames.flatMap((mod) =>
  ["mod.json", "main.js", ...modAssets[mod]].map((file) => `mods/${mod}/${file}`)));
const herdrFiles = [...managedMods, layout];
export const wickReaderPaths = ["mods/wick-reader/main.js", "mods/wick-reader/mod.json"];
export const wickScheduleOff = Object.freeze({
  scheduled: false,
  enableCommand: "node scripts/waystation-install.mjs schedule --config <host.json> --receipt <file> " +
    "--approve <digest> --consent daily-publication",
  warning: "Consent authorizes daily generation and publication, including an immediate catch-up if a run was missed.",
});
const managedEnvironment = ["WAYSTATION_STORE", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS"];
const magazineEnvironment = "WAYSTATION_MAGAZINE_SOCKET";
const unitToken = /^[A-Za-z0-9_./+,:@=-]+$/;
const unitDirectives = new Set([
  "EnvironmentFile", "ExecStart", "Type", "Restart", "RestartSec", "Description",
  "RuntimeDirectory", "RuntimeDirectoryMode", "RuntimeDirectoryPreserve", "UMask", "NoNewPrivileges", "LimitCORE",
]);
const activationDependencies = new Set([
  "Wants", "Requires", "RequiresOverridable", "BindsTo", "BindTo", "Upholds", "OnFailure", "OnSuccess",
]);
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const pathControls = /[\x00-\x1f\x7f]/;
const waystationPackageSpec = /(?:^|[/:])the-waystation(?:$|[/@#?]|\.git(?:$|[#?]))/i;

export class PlanError extends Error {
  constructor(code, path, message) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

function fail(code, path, message) {
  throw new PlanError(code, path, message);
}

export function cleanAbsolute(path) {
  return typeof path === "string" && isAbsolute(path) && !path.endsWith("/") &&
    pathIsLiteral(path) && normalize(path) === path;
}

function pathIsLiteral(path) {
  return path.length > 0 && !pathControls.test(path);
}

export function serviceUpgradeLock(unitSource) {
  return join(dirname(unitSource), `.${basename(unitSource)}.upgrade.lock`);
}

function inputs(args) {
  const usage = "Usage: waystation-install.mjs plan --artifact <dir> --config <host.json>; " +
    "stage --artifact <dir> --destination <versioned-dir>; " +
    "apply --artifact <dir> --config <host.json> --receipt <file> --approve <digest>; " +
    "verify|rollback --config <host.json> --receipt <file> --approve <digest>; " +
    wickScheduleOff.enableCommand + ". " + wickScheduleOff.warning;
  const [command] = args;
  const flags = {
    plan: ["--artifact", "--config"],
    stage: ["--artifact", "--destination"],
    apply: ["--artifact", "--config", "--receipt", "--approve"],
    verify: ["--config", "--receipt", "--approve"],
    rollback: ["--config", "--receipt", "--approve"],
    schedule: ["--config", "--receipt", "--approve", "--consent"],
  };
  if (!Object.hasOwn(flags, command) || args.length !== 1 + flags[command].length * 2) fail("usage", null, usage);
  const options = new Map();
  for (let index = 1; index < args.length; index += 2) {
    const [flag, value] = args.slice(index, index + 2);
    if (!flags[command].includes(flag) || options.has(flag) ||
        !pathIsLiteral(value) || value.startsWith("--")) {
      fail("usage", null, usage);
    }
    if (flag === "--approve" || flag === "--consent") {
      if (flag === "--approve" ? !/^[a-f0-9]{64}$/.test(value) : value !== "daily-publication") fail("usage", null, usage);
      options.set(flag, value);
      continue;
    }
    if (command === "stage" && value.split("/").includes("..")) {
      fail("stage_path_invalid", value, "Stage paths must not contain a parent (..) component.");
    }
    if (command !== "plan" && value.split("/").includes("..")) {
      fail("usage", null, "Upgrade paths must not contain a parent (..) component.");
    }
    const path = resolve(value);
    if (!cleanAbsolute(path)) fail("usage", null, usage);
    options.set(flag, path);
  }
  return { command, artifact: options.get("--artifact"), config: options.get("--config"),
    destination: options.get("--destination"), receipt: options.get("--receipt"), approve: options.get("--approve"),
    consent: options.get("--consent") };
}

export function inspectPath(path, type, { code, missing, optional = false, requireDirectUnit = false }) {
  let current = "/";
  for (const part of path.slice(1).split("/")) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error.code !== "ENOENT") fail(code, current, "Cannot inspect path.");
      if (optional) return null;
      fail(missing ?? code, path, "Required path is missing.");
    }
    if (stat.isSymbolicLink()) {
      if (type === "symlink" && current === path) return stat;
      if (requireDirectUnit && current === path) {
        fail("unit_source_unsupported", path, "Linked service units need an explicitly approved unit source.");
      }
      fail(code, current, "Symbolic links are not followed.");
    }
    if (current === path) {
      const matches = (type === "directory" && stat.isDirectory()) ||
        (type === "socket" && stat.isSocket()) || (type === "file" && stat.isFile());
      if (!matches) fail(code, path, `Expected a ${type}.`);
      return stat;
    }
    if (!stat.isDirectory()) fail(code, current, "Expected a directory ancestor.");
  }
}

export function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function fileState(path, code, { binary = false, optional = false } = {}) {
  const entry = inspectPath(path, "file", { code, optional });
  if (!entry) return null;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      const { mode, uid, gid } = stat;
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino ||
          (binary && (stat.nlink !== 1 || uid !== process.geteuid() || (mode & 0o7022) !== 0))) {
        fail(code, path, "Expected a stable regular file with permitted ownership and mode.");
      }
      const bytes = readFileSync(fd);
      if (binary) {
        const after = fstatSync(fd);
        if (after.size !== bytes.length || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
          fail(code, path, "Managed file changed during inspection.");
        }
        return { bytes: bytes.toString("base64"), mode: mode & 0o777, uid, gid };
      }
      const text = bytes.toString("utf8");
      if (!Buffer.from(text).equals(bytes)) fail(code, path, "Expected a UTF-8 file.");
      return { text, mode: mode & 0o7777, uid, gid };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof PlanError) throw error;
    fail(code, path, "Cannot read file.");
  }
}

function readText(path, code) {
  return fileState(path, code).text;
}

export function linkState(path, code) {
  const { uid, gid } = inspectPath(path, "symlink", { code });
  let raw;
  try {
    raw = readlinkSync(path, { encoding: "buffer" });
  } catch {
    fail(code, path, "Cannot read the symbolic link.");
  }
  const target = raw.toString("utf8");
  if (!Buffer.from(target).equals(raw)) fail(code, path, "Expected a UTF-8 symbolic link target.");
  return { target, uid, gid };
}

function parseJson(text, path, code) {
  try {
    return JSON.parse(text);
  } catch {
    fail(code, path, "Expected valid JSON.");
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validClientService(value) {
  if (!isObject(value) || typeof value.url !== "string" ||
      /[\s\x00-\x1f\x7f]/.test(value.url) || !/^https:\/\/[^/?#\\@]+\/?$/i.test(value.url)) return false;
  if (!URL.canParse(value.url)) return false;
  const url = new URL(value.url);
  return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password &&
    url.pathname === "/" && !url.search && !url.hash &&
    (value.project === undefined || (typeof value.project === "string" && value.project !== "" &&
      !/[^a-z0-9]/.test(value.project) && value.project !== "global"));
}

export function hostSettings(config) {
  const code = "config_invalid";
  const state = fileState(config, code);
  const host = parseJson(state.text, config, code);
  const fields = ["appDir", "openCodeConfig", "herdrHome", "service", "activation", "waystationService"];
  const serviceFields = ["unit", "environmentFile", "unitSource", "runtimeDir", "store", "socket", "magazineSocket", "ingress",
    ...(host?.appDir === null ? ["node"] : [])];
  if (!isObject(host) || Object.keys(host).some((key) => !fields.includes(key)) ||
      !isObject(host.service) || Object.keys(host.service).some((key) => !serviceFields.includes(key))) {
    fail(code, config, "Expected appDir, openCodeConfig, herdrHome and service settings.");
  }
  const { appDir, openCodeConfig, herdrHome, service } = host;
  const fresh = appDir === null;
  const linked = Object.hasOwn(service, "unitSource");
  if ((linked && Object.hasOwn(service, "environmentFile")) || (!linked && Object.hasOwn(service, "runtimeDir"))) {
    fail(code, config, "Configure either unitSource with runtimeDir or environmentFile.");
  }
  const paths = [...(fresh ? [service.node] : [appDir]), openCodeConfig, herdrHome, service.unit, service.store, service.socket,
    ...(linked ? [service.unitSource, service.runtimeDir] : [service.environmentFile])];
  if (!paths.every(cleanAbsolute)) {
    fail(code, config, "Deployment targets must be clean, absolute paths.");
  }
  if (Object.hasOwn(service, "magazineSocket")) {
    const { socket, magazineSocket } = service;
    if (!linked || !cleanAbsolute(magazineSocket) || !unitToken.test(magazineSocket) ||
        Buffer.byteLength(magazineSocket) > 107 || dirname(magazineSocket) !== dirname(socket) ||
        [socket, `${socket}.lock`, serviceUpgradeLock(service.unitSource)].includes(magazineSocket)) {
      fail(code, config, "service.magazineSocket requires a linked unit and a distinct absolute socket beside service.socket.");
    }
  }
  if (service.ingress !== "local" && service.ingress !== "tailscale") {
    fail(code, config, "service.ingress must be local or tailscale.");
  }
  const { waystationService } = host;
  if (Object.hasOwn(host, "waystationService") && (!validClientService(waystationService) ||
      Object.keys(waystationService).some((key) => key !== "url" && key !== "project"))) {
    fail(code, config, "waystationService must specify an HTTPS origin without credentials, path, query or fragment, and an optional project slug.");
  }
  if (Object.hasOwn(host, "activation")) {
    const { activation } = host;
    if (!isObject(activation) || Object.keys(activation).some((key) => !["cli", "backupCli", "herdr", "wickDaily"].includes(key)) ||
        !cleanAbsolute(activation.cli) || (activation.herdr !== undefined && typeof activation.herdr !== "boolean") ||
        (activation.wickDaily !== undefined && typeof activation.wickDaily !== "boolean") ||
        (activation.backupCli !== undefined && (!cleanAbsolute(activation.backupCli) || activation.backupCli === activation.cli))) {
      fail(code, config, "Expected an absolute cli path, optional distinct backupCli path and optional boolean herdr and wickDaily.");
    }
    if (activation.wickDaily && !activation.herdr) {
      fail("activation_unsupported", config, "Wick Daily installation requires the managed Herdr reader profile.");
    }
    if (activation.herdr && !linked) {
      fail("activation_unsupported", config, "Herdr cutover requires an explicitly linked user service.");
    }
    if (activation.herdr && !waystationService) {
      fail("activation_unsupported", config, "Herdr activation requires an explicit waystationService HTTPS origin.");
    }
  }
  if (fresh && (!host.activation || !linked || service.ingress !== "local")) {
    fail("activation_unsupported", config, "Fresh activation requires explicit activation, a linked unit and local ingress.");
  }
  return { host, state };
}

function appManifest(app, code, withDigest = false) {
  const path = join(app, "package.json");
  const { text } = fileState(path, code);
  const pkg = parseJson(text, path, code);
  const version = typeof pkg?.version === "string" && versionPattern.exec(pkg.version);
  if (pkg?.name !== "the-waystation" || !version || version[4]?.split(".").some((part) => /^0\d+$/.test(part))) {
    fail(code, path, "Expected a versioned the-waystation package.");
  }
  return withDigest ? { pkg, manifestDigest: createHash("sha256").update(text).digest("hex") } : pkg;
}

function inspectArtifact(directory, complete = false) {
  const code = "artifact_incompatible";
  inspectPath(directory, "directory", { code, missing: "artifact_missing" });
  const app = join(directory, "app");
  const { pkg, manifestDigest } = appManifest(app, code, true);
  if (pkg.type !== "module") fail(code, join(app, "package.json"), "Expected an ES module application.");
  for (const [field, entries] of [["bin", appBins], ["exports", appExports]]) {
    for (const [key, relative] of Object.entries(entries)) {
      if (pkg[field]?.[key] !== relative) {
        fail(code, join(app, "package.json"), `Expected ${field} entry ${key} to point to ${relative}.`);
      }
      inspectPath(join(app, relative), "file", { code });
    }
  }
  const herdr = join(directory, "herdr");
  inspectPath(join(herdr, layout), "file", { code });
  for (const name of modNames) {
    for (const file of ["mod.json", "main.js"]) {
      inspectPath(join(herdr, "mods", name, file), "file", { code });
    }
  }
  if (complete) inspectCompleteArtifact(app, herdr, pkg);
  return { directory, version: pkg.version, manifest: pkg, manifestDigest };
}

function inspectCompleteArtifact(app, herdr, pkg) {
  const code = "artifact_incompatible";
  const manifest = join(app, "package.json");
  if (pkg.files !== undefined) {
    if (!Array.isArray(pkg.files)) fail(code, manifest, "Expected a list of packaged application files.");
    for (const file of pkg.files) {
      if (typeof file !== "string" || !pathIsLiteral(file) || normalize(file) !== file ||
          isAbsolute(file) || file === "." || file === ".." || file.startsWith("../") || /[*?[\]{}]/.test(file)) {
        fail(code, manifest, "Expected literal paths in the packaged application files list.");
      }
      inspectPath(join(app, file), "file", { code });
    }
  }
  if (pkg.dependencies !== undefined) {
    if (!isObject(pkg.dependencies)) fail(code, manifest, "Expected a production dependency map.");
    for (const name of Object.keys(pkg.dependencies)) {
      if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) {
        fail(code, manifest, "Expected named production dependencies in the expanded application.");
      }
      inspectPath(join(app, "node_modules", name, "package.json"), "file", { code });
    }
  }
  for (const file of herdrFiles) inspectPath(join(herdr, file), "file", { code });
}

export function inspectMagazineSocket(path, { requireAbsent = false } = {}) {
  const code = "target_drift";
  const parent = inspectPath(dirname(path), "directory", { code, optional: true });
  if (parent && (parent.uid !== process.getuid() || (parent.mode & 0o077) !== 0)) {
    fail(code, dirname(path), "Magazine socket parent must be private and owned by the deployment user.");
  }
  const state = inspectPath(path, "socket", { code, optional: true });
  if (state && (requireAbsent || state.uid !== process.getuid() || (state.mode & 0o7777) !== 0o600)) {
    fail(code, path, requireAbsent ? "The unconfigured magazine socket path must be absent."
      : "Expected a user-owned mode 0600 magazine socket.");
  }
}

function inspectTargets(targets, directory, config, activation) {
  const { appDir, openCodeConfig, herdrLayout, herdrMods, serviceUnit,
    serviceUnitSource, serviceEnvironmentFile, store, socket, magazineSocket } = targets;
  const code = "target_drift";
  const paths = [directory, config, appDir, openCodeConfig, herdrLayout, ...herdrMods,
    serviceUnit, serviceUnitSource ?? serviceEnvironmentFile, store, socket];
  if (magazineSocket !== undefined) paths.push(magazineSocket);
  if (activation) paths.push(activation.cli);
  if (activation?.backupCli) paths.push(activation.backupCli);
  for (let index = 0; index < paths.length; index++) {
    const path = paths[index];
    if (paths.slice(0, index).some((other) =>
      path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`))) {
      fail(code, path, "Deployment targets and inputs must not overlap.");
    }
  }
  const current = inspectPath(appDir, "directory", { code, optional: activation === undefined })
    ? appManifest(appDir, code) : undefined;
  for (const path of herdrMods) inspectPath(path, "directory", { code, optional: true });
  for (const path of [openCodeConfig, herdrLayout]) inspectPath(path, "file", { code, optional: true });
  inspectPath(store, "directory", { code });
  inspectPath(socket, "socket", { code, optional: true });
  const parent = inspectPath(dirname(socket), "directory", { code, optional: true });
  if (parent && (parent.uid !== process.getuid() || (parent.mode & 0o077) !== 0)) {
    fail(code, dirname(socket), "Service socket parent must be private and owned by the deployment user.");
  }
  return current;
}

function approvedUnitPath(unit, source) {
  const code = "target_drift";
  if (source === undefined) {
    inspectPath(unit, "file", { code, requireDirectUnit: true });
    return unit;
  }
  inspectPath(unit, "symlink", { code });
  let destination;
  try {
    destination = readlinkSync(unit);
  } catch {
    fail(code, unit, "Cannot read the service unit link.");
  }
  // Compare the link text without resolving another path. Read the approved file directly.
  if (destination !== source) fail(code, unit, "Expected an absolute link to the configured unit source.");
  inspectPath(source, "file", { code });
  return source;
}

function unsupportedUnit(path) {
  fail("unit_source_unsupported", path, "Expected a supported literal Waystation service definition.");
}

// Read only the relevant service directives. This is not a systemd interpreter.
function serviceDirectives(path, text, wickDaily = false) {
  let section;
  const service = new Map();
  let offset = 0;
  for (const raw of text.split("\n")) {
    const start = offset + raw.length - raw.trimStart().length;
    offset += raw.length + 1;
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.endsWith("\\")) unsupportedUnit(path);
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1);
    } else if (wickDaily && section === "Unit") {
      // Only literal dependency lists are supported here. A disabled timer
      // (or the editor itself) can still be pulled in by restarting the daemon.
      const index = line.indexOf("=");
      if (index < 0 || !activationDependencies.has(line.slice(0, index).trim())) continue;
      for (const name of line.slice(index + 1).trim().split(/[ \t]+/)) {
        if (!name) continue;
        if (!/^[A-Za-z0-9_.:@-]+$/.test(name)) unsupportedUnit(path);
        if (name === "wick-daily.timer" || name === "wick-daily.service") {
          fail("unit_source_unsupported", path, "The Waystation daemon must not activate Wick Daily.");
        }
      }
    } else if (section === "Service") {
      const index = line.indexOf("=");
      const key = line.slice(0, index).trim();
      if (index < 0 || !unitDirectives.has(key) || service.has(key)) unsupportedUnit(path);
      const value = line.slice(index + 1).trimStart();
      service.set(key, { value, offset: start + line.length - value.length });
    }
  }
  return service;
}

function isNodeCommand(node, entry, serviceEntry) {
  return cleanAbsolute(node) && ["node", "nodejs"].includes(basename(node)) && entry === serviceEntry;
}

function readEnvironmentFile(file) {
  const code = "target_drift";
  inspectPath(file, "file", { code });
  const settings = new Map();
  for (const raw of readText(file, code).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const match = /^([A-Za-z_][A-Za-z_0-9]*)\s*=\s*([^"'\\]*)$/.exec(line);
    if (!match) fail(code, file, "Expected single-line literal service environment assignments.");
    const [, key, value] = match;
    if (!managedEnvironment.includes(key)) continue;
    if (settings.has(key)) fail(code, file, "Managed service settings must not be repeated.");
    settings.set(key, value);
  }
  return settings;
}

function readInlineEnvironment(path, args, runtimeDir, serviceEntry, manageMagazine) {
  const [env, flag, ...command] = args;
  const node = command.at(-2);
  const entry = command.at(-1);
  if (env !== "/usr/bin/env" || flag !== "-i" || !isNodeCommand(node, entry, serviceEntry) ||
      !unitToken.test(node) || !unitToken.test(entry)) {
    unsupportedUnit(path);
  }
  const settings = new Map();
  const seen = new Set();
  for (const arg of command.slice(0, -2)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(arg);
    if (!match || seen.has(match[1])) unsupportedUnit(path);
    const [, key, value] = match;
    seen.add(key);
    const magazine = manageMagazine && key === magazineEnvironment;
    const runtimeSocket = (key === "WAYSTATION_SOCKET" || magazine) && value.startsWith("%t/");
    const token = runtimeSocket ? value.slice(2) : value;
    if (token !== "" && !unitToken.test(token)) unsupportedUnit(path);
    const recorded = runtimeSocket ? `${runtimeDir}${token}` : token;
    if (key === "WAYSTATION_SOCKET" && !cleanAbsolute(recorded)) unsupportedUnit(path);
    if (managedEnvironment.includes(key) || magazine) settings.set(key, recorded);
  }
  return settings;
}

function linkedUnitImage(unit, state, entry, { runtimeDir, magazineSocket }, wickDaily) {
  const directives = serviceDirectives(unit, state.text, wickDaily);
  const exec = directives.get("ExecStart");
  const tokens = exec ? [...exec.value.matchAll(/[^ \t]+/g)] : [];
  const args = tokens.map(([token]) => token);
  if (directives.has("EnvironmentFile")) unsupportedUnit(unit);
  const settings = readInlineEnvironment(unit, args, runtimeDir, entry, magazineSocket !== undefined);
  const lastAssignment = tokens.at(-3);
  return {
    path: unit, unit, state, settings, entry, node: args.at(-2),
    entryOffset: exec.offset + tokens.at(-1).index,
    inlineEnd: exec.offset + lastAssignment.index + lastAssignment[0].length,
  };
}

function recordedEnvironment(targets, service, wickDaily) {
  const { serviceUnit, serviceUnitSource, serviceEnvironmentFile, appDir } = targets;
  const unit = approvedUnitPath(serviceUnit, serviceUnitSource);
  const state = fileState(unit, "unit_source_unsupported");
  const entry = join(appDir, appBins["waystation-service"]);
  if (serviceUnitSource !== undefined) {
    return linkedUnitImage(unit, state, entry, service, wickDaily);
  }
  const directives = serviceDirectives(unit, state.text);
  const args = directives.get("ExecStart")?.value.split(/[ \t]+/) ?? [];
  const [node, script] = args;
  const file = directives.get("EnvironmentFile")?.value;
  if (args.length !== 2 || !isNodeCommand(node, script, entry) || file !== serviceEnvironmentFile ||
      /[\\%$"']/.test(`${node}${script}${file}`)) {
    unsupportedUnit(unit);
  }
  return { path: file, unit, state, settings: readEnvironmentFile(file) };
}

function inspectIngress(service, { path, settings }) {
  if (settings.get("WAYSTATION_STORE") !== service.store || settings.get("WAYSTATION_SOCKET") !== service.socket) {
    fail("target_drift", path, "Recorded store or socket does not match the deployment settings.");
  }
  if (settings.has(magazineEnvironment) && settings.get(magazineEnvironment) !== service.magazineSocket) {
    fail("target_drift", path, "Recorded magazine socket does not match the deployment settings.");
  }
  const existing = settings.get("WAYSTATION_INGRESS");
  if (existing !== service.ingress) fail("ingress_drift", path, "Recorded ingress does not match the requested ingress.");
  return { existing, action: "preserve" };
}

function jsoncProperties(node, name) {
  return node.children.filter((property) => property.children[0].value === name)
    .map((property) => property.children[1]);
}

function foreignWaystationSpec(spec, config, appDirs) {
  const locator = spec.trim();
  let local = locator;
  if (locator.startsWith("file:")) {
    try {
      local = fileURLToPath(new URL(locator, pathToFileURL(config)));
    } catch {
      fail("target_drift", config, "Cannot identify an OpenCode plugin package.");
    }
  }
  if (waystationPackageSpec.test(local)) return true;
  if (!isAbsolute(local) && !local.startsWith("./") && !local.startsWith("../")) return false;
  const path = resolve(dirname(config), local);
  return appDirs.some((app) => path === app || path.startsWith(`${app}/`));
}

export function desktopPluginOptions({ url, project }) {
  return { serviceUrl: url, ...(project === undefined ? {} : { project }) };
}

export function appendJsonc(jsonc, text, container, value) {
  const close = container.offset + container.length - 1;
  const last = container.children.at(-1);
  const lastEnd = last ? last.offset + last.length : close;
  const scanner = jsonc.createScanner(text, true);
  scanner.setPosition(lastEnd);
  const comma = last && scanner.scan() !== jsonc.SyntaxKind.CommaToken ? "," : "";
  const lineStart = text.lastIndexOf("\n", close - 1) + 1;
  const indent = text.slice(lineStart, close);
  // Add only new bytes, including when a comment or trailing comma precedes the close.
  const addition = lineStart > container.offset && /^[ \t]*$/.test(indent)
    ? `  ${value}${text[lineStart - 2] === "\r" ? "\r\n" : "\n"}${indent}` : value;
  return text.slice(0, lastEnd) + comma + text.slice(lastEnd, close) + addition + text.slice(close);
}

function updateDesktopOptions(jsonc, text, values, path) {
  const managed = ["store", "serviceSocket", "serviceUrl", "project"];
  for (const key of managed) {
    const root = jsonc.parseTree(text, [], { allowTrailingComma: true });
    const matches = root.children.filter((property) => property.children[0].value === key);
    const [property] = matches;
    if (matches.length > 1) fail("target_drift", path, "Managed OpenCode options must not be repeated.");
    if (Object.hasOwn(values, key)) {
      const value = JSON.stringify(values[key]);
      if (property) {
        const [, node] = property.children;
        text = replaceSpan(text, node.offset, node.length, value);
      } else {
        text = appendJsonc(jsonc, text, root, `${JSON.stringify(key)}: ${value}`);
      }
    } else if (property) {
      const scanner = jsonc.createScanner(text, true);
      scanner.setPosition(property.offset + property.length);
      if (scanner.scan() !== jsonc.SyntaxKind.CommaToken) {
        const previous = root.children[root.children.indexOf(property) - 1];
        if (previous) {
          scanner.setPosition(previous.offset + previous.length);
          scanner.scan(); // The separator immediately before this final property.
        }
      }
      const comma = scanner.getToken() === jsonc.SyntaxKind.CommaToken ? scanner.getTokenOffset() : null;
      // Remove the comma separately so comments or whitespace between it and the option survive.
      if (comma !== null && comma > property.offset) text = replaceSpan(text, comma, 1, "");
      text = replaceSpan(text, property.offset, property.length, "");
      if (comma !== null && comma < property.offset) text = replaceSpan(text, comma, 1, "");
    }
  }
  return text;
}

async function openCodePluginChange(path, state, currentApp, nextApp, service) {
  const code = "target_drift";
  if (!state && !service) return null;
  if (!state) fail(code, path, "An existing managed OpenCode configuration is required for client upgrade.");
  const bom = state.text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = state.text.slice(bom.length);
  const { default: jsonc } = await import("jsonc-parser");
  const errors = [];
  const root = jsonc.parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || root?.type !== "object") fail(code, path, "Expected an OpenCode JSONC object.");
  const [plugins, duplicate] = jsoncProperties(root, "plugins");
  if (!plugins && !service) return null;
  if (duplicate || plugins?.type !== "array") fail(code, path, "Expected one OpenCode plugins array.");

  let managed;
  for (const entry of plugins.children) {
    const [pkg, duplicatePackage] = entry.type === "object" ? jsoncProperties(entry, "package")
      : entry.type === "array" && entry.children.length === 2 && entry.children[1].type === "object"
        ? [entry.children[0]] : [entry];
    if (duplicatePackage || pkg?.type !== "string") fail(code, path, "Cannot identify an OpenCode plugin package.");
    if (pkg.value === "-waystation" && service) fail(code, path, "OpenCode explicitly disables the Waystation plugin.");
    if (pkg.value === currentApp) {
      if (managed) fail(code, path, "Multiple OpenCode plugin entries point to the current Waystation app.");
      managed = { entry, pkg };
    } else if (foreignWaystationSpec(pkg.value, path, [currentApp, nextApp])) {
      fail(code, path, "A foreign Waystation plugin is configured in OpenCode.");
    }
  }
  if (!service) {
    if (managed) fail("activation_unsupported", path, "Upgrading a managed OpenCode client requires an explicit waystationService HTTPS origin.");
    return null;
  }
  if (!managed) fail(code, path, "No OpenCode plugin entry points to the current Waystation app.");

  const { entry, pkg } = managed;
  const values = desktopPluginOptions(service);
  let next;
  if (entry.type === "string") {
    next = replaceSpan(text, entry.offset, entry.length, JSON.stringify({ package: nextApp, options: values }));
  } else {
    const [options, repeated] = entry.type === "array" ? [entry.children[1]] : jsoncProperties(entry, "options");
    if (repeated || (options && options.type !== "object")) {
      fail(code, path, "Expected at most one managed OpenCode options object.");
    }
    const end = entry.offset + entry.length;
    let rewritten = text.slice(entry.offset, end);
    if (options) {
      const offset = options.offset - entry.offset;
      const migrated = updateDesktopOptions(jsonc, rewritten.slice(offset, offset + options.length), values, path);
      // The package token may occur on either side of options.
      const edits = [[offset, options.length, migrated], [pkg.offset - entry.offset, pkg.length, JSON.stringify(nextApp)]];
      for (const edit of edits.sort((a, b) => b[0] - a[0])) rewritten = replaceSpan(rewritten, ...edit);
      next = replaceSpan(text, entry.offset, entry.length, rewritten);
    } else {
      next = appendJsonc(jsonc, text, entry, `"options": ${JSON.stringify(values)}`);
      next = replaceSpan(next, pkg.offset, pkg.length, JSON.stringify(nextApp));
    }
  }
  return { path, kind: "file", before: state, after: { ...state, text: bom + next } };
}

function inspectExecutableCli(path, code) {
  const { mode } = inspectPath(path, "file", { code });
  if ((mode & 0o111) !== 0) {
    try {
      accessSync(path, constants.X_OK);
      return;
    } catch {
      // A mode with execute bits need not grant access to the deployment user.
    }
  }
  fail(code, path, "The Waystation CLI entry must be executable.");
}

function inspectMagazineCli(directory, manifest) {
  const code = "artifact_incompatible";
  const entry = "./bin/waystation-magazine.mjs";
  const app = join(directory, "app");
  if (manifest.bin?.["waystation-magazine"] !== entry) {
    fail(code, join(app, "package.json"), `Expected bin entry waystation-magazine to point to ${entry}.`);
  }
  inspectExecutableCli(join(app, entry), code);
}

function inspectManagedCli(path, currentApp, nextApp) {
  const code = "target_drift";
  const state = linkState(path, code);
  const currentBin = join(currentApp, appBins.waystation);
  if (state.target !== currentBin && state.target !== relative(dirname(path), currentBin)) {
    fail(code, path, "Managed CLI link must point to the current Waystation CLI.");
  }
  inspectExecutableCli(currentBin, code);
  const nextTarget = join(nextApp, appBins.waystation);
  inspectExecutableCli(nextTarget, "artifact_incompatible");
  return { path, state, nextTarget };
}

const backupBin = "./bin/waystation-backup.mjs";

function backupLinkState(path) {
  const code = "target_drift";
  const state = linkState(path, code);
  if (state.uid !== process.geteuid() || !pathIsLiteral(state.target)) {
    fail(code, path, "Expected an owner-controlled backup CLI link with a literal target.");
  }
  return state;
}

function backupRealpath(path, link) {
  try { return realpathSync.native(path); } catch {
    fail("target_drift", link, "Cannot resolve the previous backup CLI target.");
  }
}

export function permittedPreviousBackup(directory, host, config, artifact) {
  const { activation, service, openCodeConfig, herdrHome, appDir } = host;
  const protectedPaths = [config, artifact, activation.cli, activation.backupCli, openCodeConfig, herdrHome,
    service.unit, service.unitSource ?? service.environmentFile, service.runtimeDir, service.store, service.socket,
    service.magazineSocket,
    ...(directory === appDir ? [] : [appDir])];
  return cleanAbsolute(directory) && !protectedPaths.some((path) => path &&
    (directory === path || directory.startsWith(`${path}/`) || path.startsWith(`${directory}/`)));
}

export function retainedBackup(path, state, permitDirectory) {
  const code = "target_drift";
  const rawPath = isAbsolute(state.target) ? state.target : `${dirname(path)}/${state.target}`;
  const nominated = resolve(rawPath);
  const packagePath = dirname(dirname(nominated));
  if (nominated !== join(packagePath, backupBin)) fail(code, path, "Expected a Waystation backup executable target.");
  inspectPath(dirname(packagePath), "directory", { code });
  const directory = backupRealpath(packagePath, path);
  let alias = null;
  if (directory !== packagePath) {
    if (basename(packagePath) !== "the-waystation" || basename(dirname(packagePath)) !== "node_modules") {
      fail(code, path, "Expected a direct Waystation package or an npm package directory link.");
    }
    const state = backupLinkState(packagePath);
    if (resolve(dirname(packagePath), state.target) !== directory) {
      fail(code, path, "Expected the npm package link to point directly to the retained application.");
    }
    alias = { path: packagePath, ...state };
  }
  const entry = join(directory, backupBin);
  if (!permitDirectory(directory) || backupRealpath(rawPath, path) !== entry) {
    fail(code, path, "The previous backup CLI does not resolve to an approved application.");
  }
  const pkg = appManifest(directory, code);
  if (pkg.type !== "module" || ![backupBin, backupBin.slice(2)].includes(pkg.bin?.["waystation-backup"])) {
    fail(code, join(directory, "package.json"), "Expected a packaged Waystation backup executable.");
  }
  inspectExecutableCli(entry, code);
  return { ...retainedApplication(directory), alias };
}

export function retainedApplication(appDir) {
  const code = "target_drift";
  inspectPath(appDir, "directory", { code });
  inspectExecutableCli(join(appDir, appBins.waystation), code);
  inspectPath(join(appDir, appBins["waystation-service"]), "file", { code });
  try {
    return { directory: appDir, digest: inventoryApplication(appDir).digest };
  } catch (error) {
    if (!(error instanceof ArtifactError)) throw error;
    fail(code, error.path, "Cannot verify the retained Waystation application.");
  }
}

function completeCandidate(artifact, manifest, manifestDigest) {
  const next = { appDir: join(artifact.directory, "app"), version: artifact.version };
  inspectCompleteArtifact(next.appDir, join(artifact.directory, "herdr"), manifest);
  const { digest: candidateDigest, entries } = inventoryArtifact(artifact.directory, { exactRoot: true });
  if (entries.get("app/package.json")?.value !== manifestDigest) {
    fail("artifact_incompatible", join(next.appDir, "package.json"), "Application manifest changed during inspection.");
  }
  return { next, candidateDigest, entries };
}

async function inspectActivation(artifact, manifest, manifestDigest, host, config, currentVersion) {
  const { appDir, openCodeConfig, activation, waystationService } = host;
  const current = { appDir, version: currentVersion };
  const { next, candidateDigest, entries } = completeCandidate(artifact, manifest, manifestDigest);
  const openCode = await openCodePluginChange(openCodeConfig, fileState(openCodeConfig, "target_drift", { optional: true }),
    current.appDir, next.appDir, waystationService);
  let backupCli;
  let previousBackup;
  if (activation.backupCli && inspectPath(activation.backupCli, "symlink", { code: "target_drift", optional: true })) {
    const path = activation.backupCli;
    const state = backupLinkState(path);
    previousBackup = retainedBackup(path, state, (directory) => permittedPreviousBackup(directory, host, config, artifact.directory));
    backupCli = { path, state };
  }
  return {
    preview: { current, next, components: ["service", "cli", ...(openCode ? ["opencode"] : [])] },
    candidateDigest,
    entries,
    cli: inspectManagedCli(activation.cli, current.appDir, next.appDir),
    backupCli,
    previousBackup,
    previousApp: retainedApplication(current.appDir),
    openCode,
  };
}

function replaceSpan(text, offset, length, value) {
  return text.slice(0, offset) + value + text.slice(offset + length);
}

function upgradeChanges(record, openCode, cli, nextApp, backupCli, magazineSocket) {
  const nextService = join(nextApp, appBins["waystation-service"]);
  if (!unitToken.test(nextService)) {
    fail("unit_source_unsupported", record.unit, "The next service entry must be a literal unit argument.");
  }
  let text = replaceSpan(record.state.text, record.entryOffset, record.entry.length, nextService);
  if (magazineSocket !== undefined && !record.settings.has(magazineEnvironment)) {
    text = replaceSpan(text, record.inlineEnd, 0, ` ${magazineEnvironment}=${magazineSocket}`);
  }
  return [
    { path: record.unit, kind: "file", before: record.state, after: { ...record.state, text } },
    ...(openCode ? [openCode] : []),
    { path: cli.path, kind: "link", before: cli.state, after: { ...cli.state, target: cli.nextTarget } },
    ...(backupCli ? [{ path: backupCli.path, kind: "link", before: backupCli.state, after: null }] : []),
  ];
}

// Re-derive the only permitted edits from the receipt preimages and freshly
// authorized paths, without reading files at any path named by those preimages.
export async function receiptMatchesUpgrade(host, artifactDirectory, changes, readiness, previousBackup) {
  const { appDir, service, openCodeConfig, activation, waystationService } = host;
  const nextApp = join(artifactDirectory, "app");
  const record = linkedUnitImage(service.unitSource, changes[0].before,
    join(appDir, appBins["waystation-service"]), service, activation.wickDaily);
  inspectIngress(service, record);
  const openCode = waystationService
    ? await openCodePluginChange(openCodeConfig, changes[1].before, appDir, nextApp, waystationService) : null;
  const cli = { path: activation.cli, state: changes.at(previousBackup ? -2 : -1).before,
    nextTarget: join(nextApp, appBins.waystation) };
  const backupCli = previousBackup ? { path: activation.backupCli, state: changes.at(-1).before } : undefined;
  return fingerprint(changes) === fingerprint(upgradeChanges(record, openCode, cli, nextApp, backupCli, service.magazineSocket)) &&
    fingerprint(readiness ?? null) === fingerprint(upgradeReadiness(service, record, appDir, nextApp));
}

function herdrParents(home, changes) {
  const parents = new Set();
  for (const { path } of changes) {
    for (let parent = dirname(path); parent === home || parent.startsWith(`${home}/`); parent = dirname(parent)) {
      parents.add(parent);
    }
  }
  return [...parents].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
}

function serviceReadiness(service, record, nextApp, magazineSocket) {
  return {
    unit: service.unit, unitSource: service.unitSource, node: record.node,
    entrypoint: join(nextApp, appBins["waystation-service"]), socket: service.socket,
    ...(magazineSocket === undefined ? {} : { magazineSocket }),
  };
}

function upgradeReadiness(service, record, currentApp, nextApp) {
  return {
    before: serviceReadiness(service, record, currentApp, record.settings.get(magazineEnvironment)),
    after: serviceReadiness(service, record, nextApp, service.magazineSocket),
  };
}

export function receiptMatchesHerdr(host, herdr) {
  if (!host.activation.herdr) return herdr === undefined;
  if (herdr?.home !== host.herdrHome || !Array.isArray(herdr.changes) || !Array.isArray(herdr.parents)) return false;
  const paths = [...managedMods, ...(host.activation.wickDaily ? wickReaderPaths : []), layout]
    .map((file) => join(host.herdrHome, file));
  const legacyIconPath = join(host.herdrHome, legacyWickIcon);
  const iconIndex = herdrFiles.indexOf(`mods/waystation-creations/${wickIcon}`);
  let previous = -1;
  for (const change of herdr.changes) {
    // Older receipts can still restore the former icon, in the same inventory slot.
    const index = change?.path === legacyIconPath ? iconIndex : paths.indexOf(change?.path);
    if (index <= previous || change.kind !== "file" || change.before === undefined || !change.after) return false;
    previous = index;
  }
  const allowedParents = herdrParents(host.herdrHome, herdr.changes);
  if (fingerprint(allowedParents.filter((path) => herdr.parents.includes(path))) !== fingerprint(herdr.parents)) return false;
  return true;
}

async function prepareClients(artifact, host, intent, node, config, preview) {
  if (!host.activation.herdr) return {};
  const { planHerdr } = await import("./waystation-herdr.mjs");
  const home = host.herdrHome;
  const waystationService = {
    command: node, args: [join(artifact.directory, "app", appBins["waystation-herdr"])], ...host.waystationService,
  };
  const { changes } = planHerdr({ artifact: artifact.directory, herdrHome: home, waystationService });
  for (const { path, after } of changes) {
    const relativePath = relative(home, path);
    if (!herdrFiles.includes(relativePath)) fail("target_drift", path, "Herdr change is outside the managed profile.");
    const bytes = relativePath === layout
      ? Buffer.from(fileState(join(artifact.directory, "herdr", relativePath), "artifact_incompatible").text)
      : Buffer.from(after.bytes, "base64");
    if (createHash("sha256").update(bytes).digest("hex") !== intent.entries.get(`herdr/${relativePath}`)?.value) {
      fail("artifact_incompatible", artifact.directory, "Herdr payload changed during inspection.");
    }
  }
  let wickDaily;
  if (host.activation.wickDaily) {
    const { planWickDaily } = await import("./waystation-wick-daily.mjs");
    const planned = planWickDaily({ host, config, directory: artifact.directory, entries: intent.entries,
      previousBackup: intent.previousBackup });
    wickDaily = planned.wickDaily;
    // The layout must remain the last file published.
    const layoutIndex = changes.findIndex(({ path }) => path === join(home, layout));
    changes.splice(layoutIndex < 0 ? changes.length : layoutIndex, 0, ...planned.readerChanges);
    const [servicePath, timerPath] = wickDaily.changes.map(({ path }) => path);
    preview.components.push("wick-daily");
    preview.wickDaily = { servicePath, timerPath, readerPaths: planned.readerChanges.map(({ path }) => path), ...wickScheduleOff };
  }
  const parents = herdrParents(home, changes)
    .filter((path) => !inspectPath(path, "directory", { code: "target_drift", optional: true }));
  const herdr = { home, changes, parents };
  addHerdrPreview(preview, herdr);
  return { herdr, ...(wickDaily ? { wickDaily } : {}) };
}

export function activationApproval({ kind, config, configHash, registration, unit, artifact, previousApp, changes, readiness, herdr,
  previousBackup, wickDaily }) {
  const purpose = kind === "fresh" ? "waystation-fresh-approval-v1"
    : previousBackup === undefined ? "waystation-upgrade-approval-v4" : "waystation-upgrade-approval-v5";
  return fingerprint([purpose, config, configHash, registration, unit,
    artifact, previousApp, changes, readiness, herdr ?? null, ...(previousBackup === undefined ? [] : [previousBackup]),
    ...(wickDaily === undefined ? [] : ["wick-daily-install-v1", wickDaily])]);
}

function addBackupPreview(preview, backupCli, previousBackup) {
  if (!backupCli) return;
  const { path, state } = backupCli;
  preview.components.push("backup-cli");
  preview.backupCli = { path, before: {
    target: state.target, resolved: join(previousBackup.directory, backupBin),
  }, after: null };
}

function addHerdrPreview(preview, herdr) {
  if (!herdr) return;
  preview.components.push("herdr");
  preview.herdrActions = herdr.changes.map(({ path, before, after }) => ({
    path, action: before === null ? "install" : before.bytes === after.bytes ? "unchanged" : "replace",
    before: before === null ? null : fingerprint(before), after: fingerprint(after),
  }));
}

async function freshPlan({ artifact, manifest, manifestDigest, config, host, state, targets }) {
  const { planFreshCore } = await import("./waystation-fresh.mjs");
  const candidate = completeCandidate(artifact, manifest, manifestDigest);
  const { changes, readiness } = planFreshCore({ host, config, directory: artifact.directory });
  if (host.service.magazineSocket !== undefined) inspectMagazineCli(artifact.directory, manifest);
  const components = ["service", "cli", ...(host.waystationService ? ["opencode"] : [])];
  const activation = { mode: "fresh", current: null, next: candidate.next, components };
  const clients = await prepareClients(artifact, host, candidate, readiness.node, config, activation);
  const transaction = {
    kind: "fresh", config, configHash: fingerprint(state), registration: null, unit: host.service.unit,
    artifact: { ...artifact, digest: candidate.candidateDigest }, previousApp: null, changes,
    readiness: { before: null, after: readiness }, ...clients,
  };
  const digest = activationApproval(transaction);
  return {
    preview: { artifact, targets, ingress: { existing: null, action: "create", next: "local" },
      activation: { ...activation, digest } },
    transaction: { ...transaction, digest },
  };
}

export async function inspectPlan(directory, config) {
  if (![directory, config].every(cleanAbsolute)) fail("config_invalid", null, "Expected clean, absolute input paths.");
  const { manifest, manifestDigest, ...artifact } = inspectArtifact(directory);
  const { host, state } = hostSettings(config);
  const { appDir, openCodeConfig, herdrHome, service, activation } = host;
  const targets = {
    appDir,
    openCodeConfig,
    herdrLayout: join(herdrHome, layout),
    herdrMods: modNames.map((name) => join(herdrHome, "mods", name)),
    serviceUnit: service.unit,
    ...(service.unitSource === undefined
      ? { serviceEnvironmentFile: service.environmentFile } : { serviceUnitSource: service.unitSource }),
    store: service.store,
    socket: service.socket,
    ...(service.magazineSocket === undefined ? {} : { magazineSocket: service.magazineSocket }),
  };
  if (appDir === null) return freshPlan({ artifact, manifest, manifestDigest, config, host, state, targets });
  const current = inspectTargets(targets, directory, config, activation);
  const record = recordedEnvironment(targets, service, activation?.wickDaily);
  const preview = { artifact, targets, ingress: inspectIngress(service, record) };
  if (service.magazineSocket !== undefined) {
    inspectMagazineSocket(service.magazineSocket, { requireAbsent: !record.settings.has(magazineEnvironment) });
    inspectMagazineCli(directory, manifest);
  }
  if (activation === undefined) return { preview };
  const intent = await inspectActivation(artifact, manifest, manifestDigest, host, config, current.version);
  addBackupPreview(intent.preview, intent.backupCli, intent.previousBackup);
  const clients = await prepareClients(artifact, host, intent, record.node, config, intent.preview);
  const configHash = fingerprint(state);
  const registration = service.unitSource === undefined ? null : linkState(service.unit, "target_drift");
  if (registration && registration.target !== service.unitSource) {
    fail("target_drift", service.unit, "Registered service unit no longer matches the approved source.");
  }
  preview.activation = intent.preview;
  if (!registration) return { preview };

  const changes = upgradeChanges(record, intent.openCode, intent.cli, intent.preview.next.appDir, intent.backupCli,
    service.magazineSocket);
  const transaction = {
    config, configHash, registration, unit: service.unit,
    artifact: { ...artifact, digest: intent.candidateDigest }, previousApp: intent.previousApp, changes,
    readiness: upgradeReadiness(service, record, intent.preview.current.appDir, intent.preview.next.appDir),
    ...(intent.previousBackup ? { previousBackup: intent.previousBackup } : {}),
    ...clients,
  };
  const digest = activationApproval(transaction);
  return { preview: { ...preview, activation: { ...preview.activation, digest } }, transaction: { ...transaction, digest } };
}

export async function runInstaller(args, { createRuntime } = {}) {
  const { command, artifact, config, destination, receipt, approve, consent } = inputs(args);
  if (command === "plan") return (await inspectPlan(artifact, config)).preview;
  if (command === "stage") {
    const parent = dirname(destination);
    const stat = inspectPath(parent, "directory", { code: "stage_destination_invalid" });
    if (stat.uid !== process.geteuid() || (stat.mode & 0o022) !== 0) {
      fail("stage_destination_invalid", parent, "The destination parent must be owned by and writable only by the publishing user.");
    }
    return stageArtifact(artifact, destination, (path) => inspectArtifact(path, true));
  }
  const { applyUpgrade, verifyUpgrade, rollbackUpgrade, scheduleWickDaily } = await import("./waystation-lifecycle.mjs");
  if (createRuntime === undefined) {
    const { host } = hostSettings(config);
    if (host.appDir === null && host.service.runtimeDir !== `/run/user/${process.getuid()}`) {
      fail("runtime_unit_unsupported", config, "Fresh install requires the local user manager's runtime directory.");
    }
  }
  const factory = createRuntime ?? (await import("./waystation-runtime.mjs")).createUserServiceRuntime;
  const runtime = factory();
  if (command === "apply") return applyUpgrade({ artifact, config, receipt, approve }, runtime);
  if (command === "verify") return verifyUpgrade({ config, receipt, approve }, runtime);
  if (command === "schedule") return scheduleWickDaily({ config, receipt, approve, consent }, runtime);
  return rollbackUpgrade({ config, receipt, approve }, runtime);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // The planner loads the optional Herdr module, which imports our validation
  // helpers. Let evaluation finish before awaiting command dispatch.
  runInstaller(process.argv.slice(2)).then((result) => console.log(JSON.stringify(result))).catch((error) => {
    const diagnostic = error instanceof PlanError || error instanceof ArtifactError
      ? { code: error.code, path: error.path, message: error.message }
      : { code: "preflight_failed", path: null, message: "Unexpected preflight failure." };
    console.log(JSON.stringify({ errors: [diagnostic] }));
    process.exitCode = 1;
  });
}
