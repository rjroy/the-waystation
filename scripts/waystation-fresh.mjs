import { accessSync, constants, lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import jsonc from "jsonc-parser";
import { appendJsonc, cleanAbsolute, desktopPluginOptions, fileState, inspectPath, PlanError } from "./waystation-install.mjs";

const drift = "target_drift";
const unitName = "waystation-service.service";
const unitToken = /^[A-Za-z0-9_./+,:@=-]+$/;
const runtimeChild = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const packageName = /(?:^|[/:=])the-waystation(?:$|[/@#?]|\.git(?:$|[#?]))/i;

function fail(code, path, message) {
  throw new PlanError(code, path, message);
}

function within(path, parent) {
  return path === parent || path.startsWith(`${parent}/`);
}

function freshPaths({ host, config, directory }) {
  const { appDir, openCodeConfig, herdrHome, activation, service, waystationService } = host;
  if (appDir !== null || !activation || service?.ingress !== "local" ||
      Object.hasOwn(service, "environmentFile")) {
    fail("activation_unsupported", config, "Fresh activation requires an explicit absent application and local linked service.");
  }
  const { cli, backupCli } = activation;
  const { unit, unitSource, node, runtimeDir, store, socket, magazineSocket } = service;
  const scopes = [config, directory, openCodeConfig, cli, unit, unitSource, store, runtimeDir, herdrHome, node,
    ...(backupCli ? [backupCli] : [])];
  if (!scopes.every(cleanAbsolute)) {
    fail("config_invalid", config, "Fresh activation requires clean, explicit absolute paths.");
  }
  if (basename(unit) !== unitName || !["node", "nodejs"].includes(basename(node))) {
    fail("activation_unsupported", config, `Expected a ${unitName} registration and an explicit Node executable.`);
  }
  const app = join(directory, "app");
  const entrypoint = join(app, "bin", "waystation-service.mjs");
  const cliTarget = join(app, "bin", "waystation.mjs");
  const wantsParent = join(dirname(unit), "default.target.wants");
  const wants = join(wantsParent, unitName);
  const socketParent = dirname(socket);
  const runtimeName = basename(socketParent);
  if (![node, entrypoint, store, socket].every((path) => unitToken.test(path)) || node.includes("=") ||
      dirname(socketParent) !== runtimeDir || !runtimeChild.test(runtimeName) || Buffer.byteLength(socket) > 107) {
    fail("activation_unsupported", socket, "Expected literal service paths and a socket in a single private runtime child.");
  }
  if (within(unitSource, dirname(unit))) {
    fail("activation_unsupported", unitSource, "A linked unit source must be outside the unit registration directory.");
  }
  scopes.push(wantsParent);
  for (const [index, path] of scopes.entries()) {
    if (scopes.slice(0, index).some((other) => within(path, other) || within(other, path))) {
      fail(drift, path, "Fresh deployment targets and inputs must not overlap.");
    }
  }
  return {
    app, openCodeConfig, cli, cliTarget, unit, unitSource, wants, runtimeDir, runtimeName, store, socketParent,
    backupCli,
    waystationService,
    readiness: { unit, unitSource, node, entrypoint, socket,
      ...(magazineSocket === undefined ? {} : { magazineSocket }) },
  };
}

function ownerDirectory(path, { privateOnly = false, optional = false } = {}) {
  const state = inspectPath(path, "directory", { code: drift, optional });
  if (!state) return null;
  const uid = process.geteuid();
  const disallowed = privateOnly ? 0o7077 : 0o0022;
  if (state.uid !== uid || (state.mode & 0o700) !== 0o700 || (state.mode & disallowed) !== 0) {
    fail(drift, path, privateOnly ? "Expected an owner-private directory." : "Expected an owner-controlled directory.");
  }
  for (let parent = dirname(path); parent !== "/"; parent = dirname(parent)) {
    let ancestor;
    try {
      ancestor = lstatSync(parent);
    } catch {
      fail(drift, parent, "Cannot inspect a directory ancestor.");
    }
    // A trusted sticky directory (such as /tmp) prevents others from replacing our next component.
    if (!ancestor.isDirectory() || (ancestor.uid !== uid && ancestor.uid !== 0) ||
        ((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)) {
      fail(drift, parent, "A directory ancestor is not protected from replacement by other users.");
    }
  }
  return state;
}

function absent(path) {
  // Inspect the link itself so an existing dangling symlink is not mistaken for absence.
  if (inspectPath(path, "file", { code: drift, optional: true })) {
    fail(drift, path, "Fresh activation requires this target to be absent.");
  }
}

function executable(path, code) {
  const { mode } = inspectPath(path, "file", { code });
  if ((mode & 0o111) !== 0) {
    try {
      accessSync(path, constants.X_OK);
      return;
    } catch {
      // Execute bits alone do not guarantee executable access for this user.
    }
  }
  fail(code, path, "Expected an executable regular file.");
}

function properties(node, key) {
  return node.children.filter((property) => property.children[0].value === key);
}

function pluginConflict(spec, config, app, inspectLocal) {
  const locator = spec.trim();
  if (locator === "-waystation") return true;
  let local;
  try {
    local = locator.startsWith("file:") ? fileURLToPath(new URL(locator, pathToFileURL(config))) : locator;
    if (packageName.test(local) || (local.includes("%") && packageName.test(decodeURIComponent(local)))) return true;
  } catch {
    fail(drift, config, "Cannot identify an OpenCode plugin package.");
  }
  if (!isAbsolute(local) && !local.startsWith("./") && !local.startsWith("../")) return false;
  const path = resolve(dirname(config), local);
  return within(path, app) || inspectLocal?.(path, config);
}

function localWaystationManifest(path, config) {
  if (path !== "/" && !cleanAbsolute(path)) fail(drift, config, "Expected a literal local OpenCode plugin path.");
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    fail(drift, config, "Cannot inspect a local OpenCode plugin path.");
  }
  if (entry.isSymbolicLink()) fail(drift, config, "Cannot identify a symbolic-link OpenCode plugin.");
  if (!entry.isDirectory()) return false;
  // Only inspect the package manifest at the explicit locator. Do not load plugins or search other profiles.
  const manifestPath = join(path, "package.json");
  const manifest = inspectPath(manifestPath, "file", { code: drift, optional: true });
  if (!manifest) return false;
  if (manifest.nlink !== 1 || manifest.size > 1024 * 1024) {
    fail(drift, config, "Expected a small, regular local OpenCode plugin package manifest.");
  }
  const { text } = fileState(manifestPath, drift);
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    fail(drift, config, "Cannot identify a local OpenCode plugin from its package manifest.");
  }
  return pkg?.name === "the-waystation";
}

function inspectPlugins(list, config, app, inspectLocal) {
  if (list.type !== "array") fail(drift, config, "Expected an OpenCode plugin array.");
  for (const entry of list.children) {
    let spec = entry;
    if (entry.type === "object") {
      const packages = properties(entry, "package");
      spec = packages.length === 1 ? packages[0].children[1] : undefined;
    } else if (entry.type === "array") {
      // Recognize OpenCode tuple registrations as well as Waystation's object registration.
      spec = entry.children.length === 2 && entry.children[1].type === "object" ? entry.children[0] : undefined;
    }
    if (spec?.type !== "string" || spec.value.trim() === "") {
      fail(drift, config, "Cannot identify an OpenCode plugin package.");
    }
    if (pluginConflict(spec.value, config, app, inspectLocal)) {
      fail(drift, config, "Fresh activation requires no existing Waystation plugin or disable marker.");
    }
  }
}

function inspectPluginDeclarations(root, config, app, inspectLocal) {
  const [pluginProperty, duplicate] = properties(root, "plugins");
  const [singular, duplicateSingular] = properties(root, "plugin");
  if (duplicate || duplicateSingular) fail(drift, config, "OpenCode plugin declarations must not be repeated.");
  for (const property of [pluginProperty, singular]) {
    if (property) inspectPlugins(property.children[1], config, app, inspectLocal);
  }
  return pluginProperty;
}

function inspectPluginOverlays(root, config, app, inspectLocal) {
  const pending = ["profiles", "overrides", "overlays"].flatMap((key) =>
    properties(root, key).map((property) => property.children[1]));
  for (let current; (current = pending.pop());) {
    if (current.type === "array") pending.push(...current.children);
    if (current.type !== "object") continue;
    inspectPluginDeclarations(current, config, app, inspectLocal);
    for (const [key, value] of current.children.map((property) => property.children)) {
      if (key.value !== "plugin" && key.value !== "plugins") pending.push(value);
    }
  }
}

function openCodeImage(config, before, app, store, owner, service, inspectLocal) {
  const plugin = { package: app, options: desktopPluginOptions(service) };
  if (before === null) {
    return { text: JSON.stringify({ plugins: [plugin] }, null, 2) + "\n", mode: 0o600, ...owner };
  }
  const { text, mode, uid, gid } = before;
  if (typeof text !== "string" || uid !== owner.uid || !Number.isInteger(gid) || gid < 0 || gid >= 0xffffffff ||
      !Number.isInteger(mode) || mode < 0 || mode > 0o777 || (mode & 0o022) !== 0) {
    fail(drift, config, "Expected an owner-controlled OpenCode file.");
  }
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = text.slice(bom.length);
  const errors = [];
  const root = jsonc.parseTree(source, errors, { allowTrailingComma: true });
  if (errors.length > 0 || root?.type !== "object") fail(drift, config, "Expected an OpenCode JSONC object.");
  const checkLocal = (path) => {
    if (within(path, store)) fail(drift, config, "The service store cannot be an OpenCode plugin location.");
    return inspectLocal?.(path, config);
  };
  const pluginProperty = inspectPluginDeclarations(root, config, app, checkLocal);
  inspectPluginOverlays(root, config, app, checkLocal);
  const value = JSON.stringify(plugin);
  return {
    text: bom + (pluginProperty ? appendJsonc(jsonc, source, pluginProperty.children[1], value)
      : appendJsonc(jsonc, source, root, `"plugins": [${value}]`)),
    mode, uid, gid,
  };
}

function unitImage({ store, runtimeName, readiness: { socket, magazineSocket, node, entrypoint } }) {
  const magazine = magazineSocket === undefined ? "" : ` WAYSTATION_MAGAZINE_SOCKET=${magazineSocket}`;
  return [
    "[Unit]",
    "Description=Waystation local service",
    "",
    "[Service]",
    "Type=exec",
    `ExecStart=/usr/bin/env -i WAYSTATION_STORE=${store} WAYSTATION_SOCKET=${socket} WAYSTATION_INGRESS=local${magazine} ${node} ${entrypoint}`,
    `RuntimeDirectory=${runtimeName}`,
    "RuntimeDirectoryMode=0700",
    // An already provisioned private directory is also supported and must survive stopping the unit.
    "RuntimeDirectoryPreserve=yes",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "LimitCORE=0",
    "Restart=on-failure",
    "",
  ].join("\n");
}

function coreChanges(paths, before, inspectLocal) {
  const { openCodeConfig, app, cli, cliTarget, unitSource, unit, wants, store, waystationService } = paths;
  const owner = { uid: process.geteuid(), gid: process.getegid() };
  const link = (path, target) => ({ kind: "link", path, before: null, after: { target, ...owner } });
  return [
    ...(waystationService ? [{ kind: "file", path: openCodeConfig, before,
      after: openCodeImage(openCodeConfig, before, app, store, owner, waystationService, inspectLocal) }] : []),
    link(cli, cliTarget),
    { kind: "file", path: unitSource, before: null, after: { text: unitImage(paths), mode: 0o644, ...owner } },
    link(unit, unitSource),
    link(wants, unit),
  ];
}

export function planFreshCore(input) {
  const paths = freshPaths(input);
  const { app, openCodeConfig, cli, backupCli, unitSource, unit, wants, runtimeDir, store, socketParent,
    cliTarget, readiness, waystationService } = paths;
  const absentTargets = [cli, unitSource, unit, wants];
  const targets = [...absentTargets, ...(waystationService ? [openCodeConfig] : [])];
  for (const parent of new Set(targets.map(dirname))) ownerDirectory(parent);
  for (const path of absentTargets) absent(path);
  if (backupCli) absent(backupCli);
  ownerDirectory(store, { privateOnly: true });
  ownerDirectory(runtimeDir);
  const runtime = ownerDirectory(socketParent, { privateOnly: true, optional: true });
  if (runtime && runtime.gid !== process.getegid()) {
    fail(drift, socketParent, "Expected an existing runtime directory with the service user's group.");
  }
  absent(readiness.socket);
  if (readiness.magazineSocket !== undefined) absent(readiness.magazineSocket);
  executable(readiness.node, drift);
  executable(cliTarget, "artifact_incompatible");
  const configEntry = waystationService && inspectPath(openCodeConfig, "file", { code: drift, optional: true });
  if (configEntry && configEntry.nlink !== 1) fail(drift, openCodeConfig, "Expected a single-link OpenCode file.");
  const before = configEntry ? fileState(openCodeConfig, drift) : null;
  return { changes: coreChanges(paths, before, localWaystationManifest), readiness };
}

// Rebuild from the approved preimage, not from any current targets or artifact files.
export function freshCoreChangesMatch({ host, config, directory, changes }) {
  const expectedCount = 4 + Number(Boolean(host.waystationService));
  if (!Array.isArray(changes) || changes.length !== expectedCount) return false;
  try {
    const before = host.waystationService ? changes[0]?.before : null;
    if (before !== null &&
        (!before || !isDeepStrictEqual(Object.keys(before).sort(), ["gid", "mode", "text", "uid"]))) return false;
    return isDeepStrictEqual(changes, coreChanges(freshPaths({ host, config, directory }), before));
  } catch (error) {
    if (error instanceof PlanError) return false;
    throw error;
  }
}
