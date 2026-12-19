import { execFile } from "node:child_process";
import { readlinkSync } from "node:fs";
import { lstat, readFile, readdir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { cleanAbsolute, fileState, inspectPath, PlanError } from "./waystation-install.mjs";

const unitName = "waystation-service.service";
const wickServiceName = "wick-daily.service";
const wickTimerName = "wick-daily.timer";
const properties = ["Id", "LoadState", "FragmentPath", "DropInPaths", "ActiveState", "SubState", "MainPID"];
const freshProperties = [...properties, "Names", "Job"];
const wickProperties = ["Id", "Names", "LoadState", "FragmentPath", "DropInPaths", "ActiveState", "SubState",
  "Job", "UnitFileState", "NeedDaemonReload"];
const wickServiceProperties = [...wickProperties, "MainPID"];
const activatingDependencies = ["Wants", "Requires"];
const extraActivatingDependencies = ["BindsTo", "Upholds", "OnFailure", "OnSuccess"];
const incomingActivation = ["WantedBy", "RequiredBy", "BoundBy", "UpheldBy", "OnFailureOf", "OnSuccessOf"];
const wickScheduleActivation = [...activatingDependencies, ...extraActivatingDependencies];
const legacyWickScheduleActivation = ["RequiresOverridable", "BindTo"];
const wickScheduleFields = ["Triggers", "WantedBy", ...wickScheduleActivation];
const serviceHooks = ["ExecCondition", "ExecStartPre", "ExecStartPost", "ExecReload", "ExecStop", "ExecStopPost"];
const unitDrift = "runtime_unit_drift";
const serviceUnverified = "runtime_service_unverified";
const socketUnverified = "runtime_socket_unverified";
const execFileAsync = promisify(execFile);
const defaultReadinessAttempts = 20;
const readinessDelayMs = 250;
const acceptingUnixConnections = 0x00010000;
const managerRuntimeDir = `/run/user/${process.getuid()}`;
const peerCredentialsScript = `
import socket
import struct
import sys

ucred = struct.Struct("=iII")
try:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
        peer.settimeout(1)
        peer.connect(sys.argv[1])
        pid, uid, gid = ucred.unpack(peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, ucred.size))
except OSError:
    sys.exit(1)
print(pid, uid, gid)
`;

function fail(code, path, message) {
  throw new PlanError(code, path, message);
}

function runSystemctl(_executable, argv) {
  return execFileAsync("/usr/bin/systemctl", argv, {
    shell: false,
    timeout: 120_000,
    maxBuffer: 64 * 1024,
    // Select the local user manager without inheriting bus overrides or a search path.
    env: { LC_ALL: "C", TZ: "UTC", XDG_RUNTIME_DIR: managerRuntimeDir },
  });
}

async function readProcArgs(pid, procRoot = "/proc") {
  const bytes = await readFile(`${procRoot}/${pid}/cmdline`, { signal: AbortSignal.timeout(2_000) });
  if (bytes.length === 0) return [];
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!text.endsWith("\0")) throw new Error("Incomplete process command line.");
  return text.slice(0, -1).split("\0");
}

function unrelatedProtectedProcess([command, ...args]) {
  if (command === "/usr/lib/systemd/systemd") return args.length === 1 && args[0] === "--user";
  if (command === "/opt/1Password/1Password-BrowserSupport") return true;
  // The privilege-separated SSH and PAM helpers replace argv with a process title.
  return args.every((arg) => arg === "") &&
    (command === "(sd-pam)" || /^sshd(?:-session)?: [\w.-]+@(?:notty|pts\/\d+)$/.test(command));
}

function launchArgumentPath(arg, cwd, nodeScript) {
  if (arg.startsWith("/")) return arg;
  if (!cwd || !arg || arg.startsWith("-")) return undefined;
  if (!nodeScript && (/^[^/]*[:=]/.test(arg) || (!arg.includes("/") && !/\.[cm]?js$/.test(arg)))) return undefined;
  // Let realpath resolve symlinks before interpreting any ".." components.
  return `${cwd}/${arg}`;
}

async function runningDeploymentPin(directories, procRoot, readProcLink) {
  const references = (text) => directories.find((directory) => text.includes(directory));
  for (const pid of await readdir(procRoot)) {
    if (!/^[1-9]\d*$/.test(pid)) continue;
    const proc = `${procRoot}/${pid}`;
    try {
      if ((await lstat(proc)).uid !== process.geteuid()) continue;
      async function commandLine() {
        try { return await readProcArgs(pid, procRoot); } catch (error) {
          if (error.code === "ENOENT") return [];
          fail("runtime_pin_unavailable", "/proc/<pid>/cmdline", "Cannot inspect a process command line.");
        }
      }
      const args = await commandLine();
      if (!args.length) continue; // Kernel thread or exited process.
      const direct = references(args.join("\0"));
      if (direct) return direct;
      const unrelated = unrelatedProtectedProcess(args);
      async function probe(entry, read, diagnostic, descriptor = false) {
        try { return await read(); } catch (error) {
          if (error.code === "ENOENT") {
            if (descriptor || !(await commandLine()).length) return undefined;
          }
          if (unrelated && (error.code === "EACCES" || error.code === "EPERM")) return undefined;
          fail("runtime_pin_unavailable", `/proc/<pid>/${entry}`, diagnostic);
        }
      }
      const cwd = await probe("cwd", () => readProcLink(`${proc}/cwd`),
        "Cannot inspect a process working directory for relative launch paths.");
      const exe = await probe("exe", () => readProcLink(`${proc}/exe`), "Cannot inspect a process executable.");
      const files = [cwd, exe];
      if (cwd) for (const arg of args) {
        if (arg.startsWith(".") || arg.includes("/")) files.push(resolve(cwd, arg));
      }
      const paths = references(files.join("\0"));
      if (paths) return paths;
      // Allow one Node script candidate without treating every bare argument as a path.
      const nodeScriptIndex = exe && (exe === process.execPath || ["node", "nodejs"].includes(basename(exe)))
        ? args.findIndex((arg, index) => index > 0 && (arg === "-" || !arg.startsWith("-"))) : -1;
      for (const [index, arg] of args.entries()) {
        const path = launchArgumentPath(arg, cwd, index === nodeScriptIndex);
        if (!path || path === exe) continue;
        try {
          const pin = references(await realpath(path));
          if (pin) return pin;
        } catch (error) {
          if (["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code)) continue;
          if (unrelated && (error.code === "EACCES" || error.code === "EPERM")) continue;
          fail("runtime_pin_unavailable", "/proc/<pid>/cmdline", "Cannot resolve a process launch path.");
        }
      }
      for (const entry of ["environ", "maps"]) {
        const text = await probe(entry, () => readFile(`${proc}/${entry}`, {
          encoding: "utf8", signal: AbortSignal.timeout(2_000),
        }), "Cannot inspect a process environment or mapped files.");
        const pin = references(text ?? "");
        if (pin) return pin;
      }
      const unreadableFds = "Cannot inspect a process's open files.";
      const fds = await probe("fd", () => readdir(`${proc}/fd`), unreadableFds);
      for (const fd of fds ?? []) {
        const target = await probe("fd", () => readProcLink(`${proc}/fd/${fd}`), unreadableFds, true);
        const pin = references(target ?? "");
        if (pin) return pin;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

async function readProcSocketProof(pid) {
  const fdDirectory = `/proc/${pid}/fd`;
  const processSocketInodes = [];
  const bytes = await readFile("/proc/net/unix", { signal: AbortSignal.timeout(2_000) });
  const unixTable = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  for (const fd of await readdir(fdDirectory)) {
    let target;
    try {
      target = await readlink(`${fdDirectory}/${fd}`);
    } catch (error) {
      // An unrelated descriptor may have closed since readdir.
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const match = /^socket:\[([1-9]\d*)\]$/.exec(target);
    if (match) processSocketInodes.push(match[1]);
  }
  return { unixTable, processSocketInodes };
}

async function readLinuxSocketPeer(path) {
  // Node's Unix stream API does not expose SO_PEERCRED. Connect without sending any data.
  const { stdout } = await execFileAsync("/usr/bin/python3", ["-I", "-S", "-c", peerCredentialsScript, path], {
    shell: false,
    timeout: 3_000,
    maxBuffer: 4_096,
    env: { LC_ALL: "C" },
  });
  const fields = /^([1-9]\d*) (\d+) (\d+)\n$/.exec(stdout);
  if (!fields) throw new Error("Invalid Unix peer credentials.");
  const [pid, uid, gid] = fields.slice(1).map(Number);
  return { pid, uid, gid };
}

function matchesSocketPeer(peer, pid) {
  return peer?.pid === pid && pid <= 0x7fffffff &&
    peer.uid === process.getuid() &&
    Number.isInteger(peer.gid) && peer.gid >= 0 && peer.gid <= 0xffffffff;
}

function validateRegistration(unit, unitSource) {
  if (!cleanAbsolute(unit) || basename(unit) !== unitName ||
      (unitSource !== undefined && !cleanAbsolute(unitSource))) {
    fail("runtime_unit_unsupported", null, `Expected an explicit absolute registration for ${unitName}.`);
  }
}

function validateFreshRegistration(unit, unitSource) {
  validateRegistration(unit, unitSource);
  if (unitSource === undefined || unitSource === unit) {
    fail("runtime_unit_unsupported", unit, "A fresh install requires a separate explicit unit source.");
  }
}

function inspectAbsentRegistration(unit, unitSource, allowExistingSource = false) {
  validateFreshRegistration(unit, unitSource);
  if (inspectPath(unit, "file", { code: unitDrift, optional: true })) {
    fail(unitDrift, unit, "The fresh unit registration must be absent.");
  }
  const source = inspectPath(unitSource, "file", { code: unitDrift, optional: true });
  if (!source) return;
  if (allowExistingSource !== true) fail(unitDrift, unitSource, "The fresh unit source must be absent.");
  requireOwnedUnitFile(source, unitSource);
}

function requireOwnedUnitFile(file, path) {
  if (file.uid !== process.getuid() || (file.mode & 0o022) !== 0) {
    fail(unitDrift, path, "Expected a user-owned unit definition not writable by other users.");
  }
}

function inspectWickUnitFile(path) {
  const file = inspectPath(path, "file", { code: unitDrift, optional: true });
  if (file) requireOwnedUnitFile(file, path);
  return Boolean(file);
}

async function inspectWickEnablement(units, allowedTimer) {
  if (!inspectPath(units, "directory", { code: unitDrift, optional: true })) return false;
  let entries;
  try {
    entries = await readdir(units);
  } catch {
    fail(unitDrift, units, "Cannot inspect Wick Daily user-unit enablement.");
  }
  let enabled = false;
  for (const entry of entries) {
    if (!/\.(wants|requires|upholds)$/.test(entry)) continue;
    for (const name of [wickServiceName, wickTimerName]) {
      const path = join(units, entry, name);
      // inspectPath uses lstat, so an enablement link to an absent unit is still drift.
      if (allowedTimer && entry === "timers.target.wants" && name === wickTimerName) {
        const link = inspectPath(path, "symlink", { code: unitDrift, optional: true });
        if (!link) continue;
        let destination;
        try { destination = readlinkSync(path); } catch {
          fail(unitDrift, path, "Cannot read the Wick Daily timer enablement link.");
        }
        if (link.uid !== process.getuid() || (destination !== allowedTimer && destination !== `../${wickTimerName}`)) {
          fail(unitDrift, path, "Expected the user-owned enablement link to the exact managed Wick Daily timer.");
        }
        enabled = true;
        continue;
      }
      if (inspectPath(path, "file", { code: unitDrift, optional: true })) {
        fail(unitDrift, path, "Unexpected Wick Daily enablement entry.");
      }
    }
  }
  return enabled;
}

function inspectWickTimerInstall(path) {
  // systemctl enable reads the file again and could otherwise follow Also= or create other links.
  const { text } = fileState(path, unitDrift);
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) fail(unitDrift, path, "Unexpected control characters in the Wick Daily timer.");
  const install = [];
  let section;
  let persistent;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) continue;
    if (line.endsWith("\\")) fail(unitDrift, path, "Unexpected continuation in the managed Wick Daily timer.");
    if (/^\[[^\[\]]+\]$/.test(line)) section = line;
    else if (section === "[Install]") install.push(line);
    else if (section === "[Timer]" && /^Persistent\s*=/.test(line)) persistent = line;
  }
  if (install.length !== 1 || !/^WantedBy\s*=\s*timers\.target$/.test(install[0]) ||
      !/^Persistent\s*=\s*true$/.test(persistent ?? "")) {
    fail(unitDrift, path, "Expected only timers.target enablement and a persistent Wick Daily timer.");
  }
}

function isFutureWickTimestamp(value) {
  const stamp = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|GMT|PST|PDT|[+-]\d{2}:?\d{2})$/
    .exec(value);
  if (!stamp) return false;
  const [, date, time, zone] = stamp;
  const local = `${date}T${time}`;
  const utc = new Date(`${local}Z`);
  if (!Number.isFinite(utc.getTime()) || !utc.toISOString().startsWith(`${local}.`)) return false;
  const offset = { UTC: "Z", GMT: "Z", PST: "-08:00", PDT: "-07:00" }[zone] ?? zone;
  return Date.parse(`${local}${offset}`) > Date.now();
}

function inspectRegistration(unit, unitSource) {
  validateRegistration(unit, unitSource);
  if (unitSource !== undefined) {
    const link = inspectPath(unit, "symlink", { code: unitDrift });
    let destination;
    try {
      destination = readlinkSync(unit);
    } catch {
      fail(unitDrift, unit, "Cannot read the configured unit registration link.");
    }
    if (link.uid !== process.getuid() || destination !== unitSource) {
      fail(unitDrift, unit, "Expected a user-owned link to the exact configured unit source.");
    }
  }
  const path = unitSource ?? unit;
  requireOwnedUnitFile(inspectPath(path, "file", { code: unitDrift }), path);
}

function managerProperties(stdout, unit, expected, { name = unitName, optional = [] } = {}) {
  const values = new Map();
  if (typeof stdout === "string") {
    for (const line of stdout.replace(/\n+$/, "").split("\n")) {
      const separator = line.indexOf("=");
      const key = line.slice(0, separator);
      const value = line.slice(separator + 1);
      if (separator < 0 || (!expected.includes(key) && !optional.includes(key)) || values.has(key) ||
          /[\x00-\x1f\x7f]/.test(value)) {
        fail(unitDrift, unit, "Expected one unambiguous record of the effective user unit.");
      }
      values.set(key, value);
    }
  }
  if (!expected.every((key) => values.has(key)) || values.get("Id") !== name || values.get("DropInPaths") !== "" ||
      (expected.includes("Names") && values.get("Names") !== name)) {
    fail(unitDrift, unit, "Expected the exact user unit identity with no effective drop-ins.");
  }
  return values;
}

function requireLoadedUnit(values, unit) {
  if (values.get("LoadState") !== "loaded" || values.get("FragmentPath") !== unit) {
    fail(unitDrift, unit, "Expected the exact loaded user-unit registration with no effective drop-ins.");
  }
  return values;
}

function isStoppedUnit(values, service = true) {
  return values.get("ActiveState") === "inactive" && values.get("SubState") === "dead" &&
    (!service || values.get("MainPID") === "0") && values.get("Job") === "";
}

function requireWickTopology(values, path, service, scheduled = false) {
  if (incomingActivation.some((field) => (values.get(field) ?? "").trim() !==
      (scheduled && field === "WantedBy" ? "timers.target" : ""))) {
    fail(unitDrift, path, "Another effective user unit can pull in Wick Daily.");
  }
  const trigger = values.get("TriggeredBy").trim();
  if (trigger !== "" && !(service && trigger === wickTimerName)) {
    fail(unitDrift, path, "An unexpected effective user unit can trigger Wick Daily.");
  }
}

function requireWickScheduleActivation(values, path, service = false) {
  for (const field of [...wickScheduleActivation, ...legacyWickScheduleActivation]) {
    const value = (values.get(field) ?? "").trim();
    if (!value) continue;
    if (service && field === "Requires" && value.split(/ +/).sort().join(" ") === "app.slice basic.target") continue;
    fail(unitDrift, path, `Unexpected outgoing ${field} dependency on the Wick Daily ${service ? "service" : "timer"}.`);
  }
}

function requireDormantWickUnit(values, path, installed, allowPendingReload, service) {
  const expectedFileState = service ? "static" : "disabled";
  const fileState = values.get("UnitFileState");
  const reload = values.get("NeedDaemonReload");
  const loadState = values.get("LoadState");
  const fragment = values.get("FragmentPath");
  const loaded = loadState === "loaded" && fragment === path;
  const absent = loadState === "not-found" && fragment === "";
  if (!isStoppedUnit(values, service) || (reload !== "no" && !(allowPendingReload && reload === "yes")) ||
      (fileState !== "" && fileState !== expectedFileState) || (!loaded && !absent)) {
    fail(unitDrift, path, "Expected an inactive Wick Daily unit with no queued job, enablement, or foreign fragment.");
  }
  requireWickTopology(values, path, service);
  // Recovery may observe the validated disk images on either side of the last daemon-reload.
  if (allowPendingReload && installed !== loaded) return;
  if (installed !== loaded || fileState !== (installed ? expectedFileState : "")) {
    fail(unitDrift, path, "The Wick Daily unit on disk does not match the user manager.");
  }
}

function isAbsentUnit(values) {
  return values.get("LoadState") === "not-found" && values.get("FragmentPath") === "" && isStoppedUnit(values);
}

function isQuiescentUnit(values) {
  return isStoppedUnit(values) || (values.get("ActiveState") === "failed" && values.get("SubState") === "failed" &&
    values.get("MainPID") === "0" && values.get("Job") === "");
}

function effectiveMainPid(values) {
  const value = values.get("MainPID");
  const pid = Number(value);
  return /^[1-9]\d*$/.test(value) && pid <= 0x7fffffff ? pid : null;
}

function matchesServiceArgs(args, node, entrypoint) {
  return Array.isArray(args) && args.length === 2 && args[0] === node && args[1] === entrypoint;
}

function validateReadinessPaths({ unit, node, entrypoint, socket, magazineSocket }) {
  if (!cleanAbsolute(node) || !["node", "nodejs"].includes(basename(node)) ||
      !cleanAbsolute(entrypoint) || basename(entrypoint) !== "waystation-service.mjs") {
    fail(serviceUnverified, unit, "An explicit Node executable and Waystation service entrypoint are required.");
  }
  if (!cleanAbsolute(socket)) fail(socketUnverified, unit, "An explicit absolute service socket path is required.");
  if (magazineSocket !== undefined &&
      (!cleanAbsolute(magazineSocket) || magazineSocket === socket || dirname(magazineSocket) !== dirname(socket))) {
    fail(socketUnverified, unit, "The magazine socket must be a distinct absolute path beside the service socket.");
  }
}

function privateSocket(socket) {
  const parent = inspectPath(dirname(socket), "directory", { code: socketUnverified, optional: true });
  if (!parent) return null;
  const uid = process.getuid();
  if (parent.uid !== uid || (parent.mode & 0o077) !== 0) {
    fail(socketUnverified, socket, "Expected the service socket in a private user-owned directory.");
  }
  const state = inspectPath(socket, "socket", { code: socketUnverified, optional: true });
  if (state && (state.uid !== uid || (state.mode & 0o7777) !== 0o600)) {
    fail(socketUnverified, socket, "Expected a user-owned mode 0600 Unix socket in a private user-owned directory.");
  }
  return state;
}

function hasUniqueListener(socket, proof) {
  const { unixTable, processSocketInodes } = proof ?? {};
  if (typeof unixTable !== "string" || !unixTable.endsWith("\n") || !Array.isArray(processSocketInodes)) {
    return false;
  }
  const [header, ...rows] = unixTable.slice(0, -1).split("\n");
  if (!/^Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path$/.test(header)) return false;

  let listener;
  for (const row of rows) {
    // Preserve the pathname verbatim, including spaces after the kernel's field separator.
    const match = /^[0-9a-f]+:\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]{8})\s+([0-9a-f]{4})\s+([0-9a-f]{2})\s+(\d+)(?: (.*))?$/i.exec(row);
    if (!match) return false;
    const [, flags, type, state, inode, path] = match;
    if (path !== socket || type !== "0001" || state !== "01" ||
        !(Number.parseInt(flags, 16) & acceptingUnixConnections)) {
      continue;
    }
    // An unlinked old listener can remain in the table under the same pathname.
    if (listener !== undefined) return false;
    listener = inode;
  }
  return listener !== undefined && listener !== "0" && processSocketInodes.includes(listener);
}

export function createUserServiceRuntime({
  runFile = runSystemctl,
  readProcessArgs = readProcArgs,
  readSocketProof = readProcSocketProof,
  readSocketPeer = readLinuxSocketPeer,
  procRoot = "/proc",
  readProcLink = readlink,
  readinessAttempts = defaultReadinessAttempts,
  waitForReadinessRetry = () => delay(readinessDelayMs),
} = {}) {
  if (!Number.isSafeInteger(readinessAttempts) || readinessAttempts < 1) {
    throw new RangeError("Expected a positive readiness attempt count.");
  }

  async function systemctl(unit, argv) {
    try {
      return await runFile("systemctl", ["--user", ...argv]);
    } catch {
      // Do not expose command output, which may contain effective service details.
      fail("runtime_manager_failed", unit, `User manager ${argv[0]} failed or timed out.`);
    }
  }

  async function inspectUserUnit({ unit, unitSource }) {
    inspectRegistration(unit, unitSource);
    return requireLoadedUnit(await showUserUnit(unit, properties), unit);
  }

  async function showUserUnit(unit, expected, optional = []) {
    const fields = [...expected, ...optional];
    const result = await systemctl(unit, ["show", "--all", `--property=${fields.join(",")}`, "--", unitName]);
    return managerProperties(result?.stdout, unit, expected, { optional });
  }

  async function showWickUnit(path, name, expected, optional = []) {
    const fields = [...expected, ...optional];
    const result = await systemctl(path, ["show", "--all", `--property=${fields.join(",")}`, "--", name]);
    return managerProperties(result?.stdout, path, expected, { name, optional });
  }

  async function inspectWickDaily(target, { runtimeDir, allowPendingReload = false, allowScheduled = false } = {}) {
    return inspectWickDailyState(target, { runtimeDir, allowPendingReload, allowScheduled });
  }

  async function inspectWickDailyState({ servicePath, timerPath }, {
    runtimeDir, allowPendingReload, allowScheduled, requireInstalled = false,
  }) {
    if (!cleanAbsolute(servicePath) || basename(servicePath) !== wickServiceName ||
        !cleanAbsolute(timerPath) || basename(timerPath) !== wickTimerName || dirname(servicePath) !== dirname(timerPath)) {
      fail("runtime_unit_unsupported", null, "Expected the Wick Daily user service and timer at explicit sibling paths.");
    }
    if (runtimeDir !== undefined && !cleanAbsolute(runtimeDir)) {
      fail("runtime_unit_unsupported", null, "Expected an explicit absolute user-manager runtime directory.");
    }
    const runtimeDirs = new Set([runtimeDir, runFile === runSystemctl ? managerRuntimeDir : undefined]);
    runtimeDirs.delete(undefined);
    for (const path of runtimeDirs) await inspectWickEnablement(join(path, "systemd/user"));
    const allowSchedule = allowScheduled === true;
    const enabled = await inspectWickEnablement(dirname(timerPath), allowSchedule ? timerPath : undefined);
    const pending = !allowSchedule && allowPendingReload === true;
    const serviceInstalled = inspectWickUnitFile(servicePath);
    const timerInstalled = inspectWickUnitFile(timerPath);
    if ((requireInstalled || enabled) && (!serviceInstalled || !timerInstalled)) {
      fail(unitDrift, timerPath, "Both managed Wick Daily units must be installed before scheduling.");
    }
    if (!pending && serviceInstalled !== timerInstalled) {
      fail(unitDrift, timerPath, "Expected the Wick Daily service and timer to be both installed or both absent.");
    }
    const service = await showWickUnit(servicePath, wickServiceName, [...wickServiceProperties, "TriggeredBy"],
      allowSchedule ? [...incomingActivation, ...wickScheduleActivation, ...legacyWickScheduleActivation] : incomingActivation);
    if (!enabled) requireDormantWickUnit(service, servicePath, serviceInstalled, pending, true);
    const timer = await showWickUnit(timerPath, wickTimerName,
      ["TriggeredBy", ...wickProperties, ...(allowSchedule ? wickScheduleFields : [])],
      allowSchedule ? [...incomingActivation.filter((field) => field !== "WantedBy"), ...legacyWickScheduleActivation,
        "Persistent", "NextElapseUSecRealtime"]
        : incomingActivation);
    if (!enabled) requireDormantWickUnit(timer, timerPath, timerInstalled, pending, false);
    if (!allowSchedule) return;
    if (timerInstalled) {
      inspectWickTimerInstall(timerPath);
      if (timer.get("Triggers") !== wickServiceName || (timer.has("Persistent") && timer.get("Persistent") !== "yes")) {
        fail(unitDrift, timerPath, "Expected the persistent Wick Daily timer to trigger only the managed Wick Daily service.");
      }
      // Requisite is intentionally not a start dependency: it only checks the daemon's state.
      requireWickScheduleActivation(service, servicePath, true);
      requireWickScheduleActivation(timer, timerPath);
    }
    if (!enabled) return { scheduled: false };
    requireLoadedUnit(timer, timerPath);
    requireWickTopology(timer, timerPath, false, true);
    if (timer.get("UnitFileState") !== "enabled" || timer.get("NeedDaemonReload") !== "no") {
      fail(unitDrift, timerPath, "Expected the managed Wick Daily timer to be persistently enabled with no pending reload.");
    }
    if (timer.get("ActiveState") === "active" && (timer.get("SubState") === "running" ||
        ["activating", "active", "deactivating"].includes(service.get("ActiveState")))) {
      fail(unitDrift, timerPath, "Wick Daily may be catching up. Verify the schedule again after the run finishes.");
    }
    requireDormantWickUnit(service, servicePath, true, false, true);
    const nextRun = timer.get("NextElapseUSecRealtime");
    if (timer.get("ActiveState") !== "active" || timer.get("SubState") !== "waiting" || timer.get("Job") !== "" ||
        !isFutureWickTimestamp(nextRun)) {
      fail(unitDrift, timerPath, "Expected the Wick Daily timer to be waiting with no job and a verifiable future run.");
    }
    return { scheduled: true, nextRun };
  }

  async function scheduleWickDaily(target, { runtimeDir } = {}) {
    const options = { runtimeDir, allowScheduled: true, requireInstalled: true };
    const before = await inspectWickDailyState(target, options);
    if (before.scheduled) return before;
    try {
      await systemctl(target.timerPath, ["enable", "--now", "--", wickTimerName]);
      const after = await inspectWickDailyState(target, options);
      if (after.scheduled) return after;
      fail(unitDrift, target.timerPath, "The timer did not reach a verified scheduled state.");
    } catch (error) {
      const detail = error instanceof PlanError ? ` ${error.message}` : "";
      const code = error instanceof PlanError ? error.code : unitDrift;
      fail(code, target.timerPath,
        `Wick Daily scheduling could not be confirmed and may have partially completed.${detail} Check the state and verify again later.`);
    }
  }

  async function inspectWickSafeDaemon({ unit, unitSource }, expected, runtimeDir) {
    inspectRegistration(unit, unitSource);
    const dependencies = [...expected, ...activatingDependencies];
    const effective = requireLoadedUnit(await showUserUnit(unit, dependencies, extraActivatingDependencies), unit);
    for (const field of [...activatingDependencies, ...extraActivatingDependencies]) {
      const names = (effective.get(field) ?? "").split(/ +/);
      if (names.includes(wickServiceName) || names.includes(wickTimerName)) {
        fail(unitDrift, unit, `The Waystation service has an effective ${field} dependency on Wick Daily.`);
      }
    }
    await inspectWickDaily({
      servicePath: join(dirname(unit), wickServiceName),
      timerPath: join(dirname(unit), wickTimerName),
    }, { runtimeDir });
    return effective;
  }

  // Return only temporary failures to the polling loop. All other failures throw immediately.
  async function checkReadiness({ unit, unitSource, node, entrypoint, socket, magazineSocket }, inspectUnit, waitForNodeExec) {
    const effective = await inspectUnit({ unit, unitSource });
    const active = effective.get("ActiveState");
    const subState = effective.get("SubState");
    if (active === "activating" && ["start-pre", "start", "start-post"].includes(subState)) {
      return new PlanError(serviceUnverified, unit, "The Waystation service is still starting.");
    }
    const pid = effectiveMainPid(effective);
    if (active !== "active" || subState !== "running" || pid === null) {
      fail(serviceUnverified, unit, "Expected an active, running Waystation service with a main process.");
    }
    let args;
    try {
      args = await readProcessArgs(pid);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") {
        return new PlanError(serviceUnverified, unit, "The reported service process disappeared before verification.");
      }
      fail(serviceUnverified, unit, "Cannot read the running service command line.");
    }
    if (Array.isArray(args) && args.length === 0) {
      return new PlanError(serviceUnverified, unit, "The reported service process has no command line yet.");
    }
    if (!matchesServiceArgs(args, node, entrypoint)) {
      const mismatch = new PlanError(serviceUnverified, unit,
        "The running service does not match the configured Node executable and entrypoint.");
      // During startup the manager can report running while the MainPID is still
      // in systemd's executor or the env wrapper, before either has exec'd Node.
      if (waitForNodeExec) return mismatch;
      throw mismatch;
    }
    const pending = await checkSocket(socket, pid);
    if (pending || magazineSocket === undefined) return pending;
    return checkSocket(magazineSocket, pid);
  }

  async function checkSocket(socket, pid) {
    const before = privateSocket(socket);
    if (!before) return new PlanError(socketUnverified, socket, "The service socket has not appeared.");
    let proof;
    try {
      proof = await readSocketProof(pid);
    } catch {
      fail(socketUnverified, socket, "Cannot inspect the service process's Unix socket listener.");
    }
    if (!hasUniqueListener(socket, proof)) {
      fail(socketUnverified, socket, "The configured socket is not an unambiguous listener of the service main process.");
    }
    let peer;
    try {
      peer = await readSocketPeer(socket);
    } catch {
      fail(socketUnverified, socket, "Cannot verify credentials of a peer at the configured service socket.");
    }
    if (!matchesSocketPeer(peer, pid)) {
      fail(socketUnverified, socket, "The connected service socket peer does not match the service main process and user.");
    }
    const after = privateSocket(socket);
    if (!after || after.dev !== before.dev || after.ino !== before.ino) {
      fail(socketUnverified, socket, "The configured socket changed during listener verification.");
    }
  }

  async function verifyReadiness(target, inspectUnit, { waitForNodeExec = false } = {}) {
    validateReadinessPaths(target);
    for (let attempt = 1; ; attempt++) {
      const pending = await checkReadiness(target, inspectUnit, waitForNodeExec);
      if (!pending) return;
      if (attempt === readinessAttempts) throw pending;
      await waitForReadinessRetry();
    }
  }

  async function verifyUserUnit(target) {
    await verifyReadiness(target, inspectUserUnit);
  }

  async function activateUserUnit(target, { wickDaily = false, runtimeDir } = {}) {
    const { unit, unitSource } = target;
    validateReadinessPaths(target);
    await inspectUserUnit({ unit, unitSource });
    await systemctl(unit, ["daemon-reload"]);
    if (wickDaily === true) await inspectWickSafeDaemon(target, properties, runtimeDir);
    else await inspectUserUnit({ unit, unitSource });
    await systemctl(unit, ["restart", "--", unitName]);
    await verifyReadiness(target, inspectUserUnit, { waitForNodeExec: true });
  }

  async function inspectAbsentUserUnit({ unit, unitSource, allowExistingSource = false }) {
    inspectAbsentRegistration(unit, unitSource, allowExistingSource);
    // systemctl show emits properties for a not-found unit. Errors are not proof of absence.
    if (!isAbsentUnit(await showUserUnit(unit, freshProperties))) {
      fail(unitDrift, unit, "Expected a not-found, inactive user unit with no fragment or queued job.");
    }
  }

  async function inspectLoadedFreshUserUnit({ unit, unitSource }) {
    inspectRegistration(unit, unitSource);
    return requireLoadedUnit(await showUserUnit(unit, freshProperties), unit);
  }

  async function startFreshUserUnit(target, { wickDaily = false, runtimeDir } = {}) {
    const { unit, unitSource } = target;
    validateReadinessPaths(target);
    validateFreshRegistration(unit, unitSource);
    inspectRegistration(unit, unitSource);
    await systemctl(unit, ["daemon-reload"]);
    const effective = wickDaily === true
      ? await inspectWickSafeDaemon(target, freshProperties, runtimeDir)
      : await inspectLoadedFreshUserUnit(target);
    if (!isStoppedUnit(effective)) {
      fail(unitDrift, unit, "Expected the newly registered user unit to be inactive with no queued job before start.");
    }
    await systemctl(unit, ["start", "--", unitName]);
    await verifyReadiness(target, inspectLoadedFreshUserUnit, { waitForNodeExec: true });
  }

  async function stopFreshUserUnit(target) {
    const { unit, unitSource, node, entrypoint } = target;
    validateFreshRegistration(unit, unitSource);
    validateReadinessPaths(target);
    const effective = await showUserUnit(unit, freshProperties);
    if (isAbsentUnit(effective)) return;

    requireLoadedUnit(effective, unit);
    inspectRegistration(unit, unitSource);
    if (isQuiescentUnit(effective)) return;

    const pid = effectiveMainPid(effective);
    if (pid === null) {
      fail(serviceUnverified, unit, "Cannot safely stop a fresh unit without a verifiable main process or quiescent state.");
    }
    let args;
    try {
      args = await readProcessArgs(pid);
    } catch {
      fail(serviceUnverified, unit, "Cannot read the fresh unit's main process command line before stopping it.");
    }
    if (!matchesServiceArgs(args, node, entrypoint)) {
      fail(serviceUnverified, unit, "The fresh unit's main process does not match the configured Node executable and entrypoint.");
    }

    await systemctl(unit, ["stop", "--", unitName]);
    const after = await showUserUnit(unit, freshProperties);
    if (isAbsentUnit(after)) return;
    requireLoadedUnit(after, unit);
    if (!isQuiescentUnit(after)) {
      fail(serviceUnverified, unit, "The fresh user unit did not stop or still has a queued job.");
    }
  }

  async function reloadAfterFreshRemoval({ unit, unitSource }) {
    inspectAbsentRegistration(unit, unitSource);
    await systemctl(unit, ["daemon-reload"]);
    await inspectAbsentUserUnit({ unit, unitSource });
  }

  async function wickDeploymentPins() {
    // systemctl may omit empty Exec* arrays even with --all.
    const values = await showWickUnit(wickServiceName, wickServiceName, [...wickServiceProperties, "WorkingDirectory"],
      ["ExecStart", ...serviceHooks]);
    const unavailable = () => fail("runtime_pin_unavailable", wickServiceName,
      "Cannot determine the effective Wick Daily deployment pin.");
    if (values.get("NeedDaemonReload") !== "no" || serviceHooks.some((field) => (values.get(field) ?? "") !== "")) {
      unavailable();
    }
    if (isAbsentUnit(values) && values.get("UnitFileState") === "" && values.get("WorkingDirectory") === "" &&
        (values.get("ExecStart") ?? "") === "") return [];

    const fragment = values.get("FragmentPath");
    const cwd = values.get("WorkingDirectory")?.replace(/^!(?=\/)/, "");
    const command = /^\{ path=([^{}]+?) ; argv\[\]=([^{}]+?) ; [^{}]*\}$/.exec(values.get("ExecStart") ?? "");
    const node = command?.[1];
    if (values.get("LoadState") !== "loaded" || !cleanAbsolute(fragment) || basename(fragment) !== wickServiceName ||
        !cleanAbsolute(cwd) || !cleanAbsolute(node) || !["node", "nodejs"].includes(basename(node)) ||
        !command[2].startsWith(`${node} `)) unavailable();
    const arg = command[2].slice(node.length + 1);
    const editor = join(cwd, "editor.mjs");
    if (arg !== "editor.mjs" && arg !== editor) unavailable();
    return [fragment, node, cwd, editor];
  }

  async function wickTimerDeploymentPins() {
    const values = await showWickUnit(wickTimerName, wickTimerName, wickProperties);
    const fragment = values.get("FragmentPath");
    if (values.get("NeedDaemonReload") === "no") {
      if (values.get("LoadState") === "not-found" && fragment === "" && values.get("UnitFileState") === "" &&
          isStoppedUnit(values, false)) return [];
      if (values.get("LoadState") === "loaded" && cleanAbsolute(fragment) &&
          basename(fragment) === wickTimerName) return [fragment];
    }
    fail("runtime_pin_unavailable", wickTimerName, "Cannot determine the effective Wick Daily timer deployment pin.");
  }

  async function deploymentPins(directories) {
    const nightly = "waystation-backup.service";
    const fields = ["LoadState", "NeedDaemonReload", "WorkingDirectory", "ExecStart", ...serviceHooks];
    const { stdout } = await systemctl(nightly, ["show", "--all", `--property=${fields.join(",")}`, "--", nightly]);
    const values = new Map();
    const unavailable = () => fail("runtime_pin_unavailable", nightly, "Cannot determine the effective nightly deployment pin.");
    for (const line of stdout.trimEnd().split("\n")) {
      const index = line.indexOf("=");
      const field = line.slice(0, index);
      if (index < 0 || !fields.includes(field) || values.has(field)) unavailable();
      values.set(field, line.slice(index + 1));
    }
    const pins = [];
    if (values.get("LoadState") !== "not-found") {
      if (values.get("LoadState") !== "loaded" || values.get("NeedDaemonReload") !== "no" ||
          serviceHooks.some((field) => (values.get(field) ?? "") !== "")) unavailable();
      // Recognize the documented plain-Node cutover, not arbitrary wrappers or shell commands.
      const command = /^\{ path=([^ ;]+) ; argv\[\]=([^ ;]+) ([^ ;]+) ; [^{}]*\}$/.exec(values.get("ExecStart") ?? "");
      if (!command || command[1] !== command[2] || !cleanAbsolute(command[1]) ||
          !["node", "nodejs"].includes(basename(command[1])) || !cleanAbsolute(command[3]) ||
          basename(command[3]) !== "waystation-nightly.mjs") unavailable();
      pins.push(command[1], command[3]);
      const workingDirectory = values.get("WorkingDirectory");
      if (workingDirectory !== "") {
        const cwd = workingDirectory?.replace(/^!(?=\/)/, "");
        if (!cleanAbsolute(cwd)) unavailable();
        pins.push(cwd);
      }
    }
    pins.push(...await wickDeploymentPins());
    pins.push(...await wickTimerDeploymentPins());
    const running = await runningDeploymentPin(directories, procRoot, readProcLink);
    if (running) pins.push(running);
    return pins;
  }

  return {
    inspectUserUnit, activateUserUnit, verifyUserUnit, deploymentPins, inspectWickDaily, scheduleWickDaily,
    inspectAbsentUserUnit, startFreshUserUnit, stopFreshUserUnit, reloadAfterFreshRemoval,
  };
}
