import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { canonicalGitHubRepository, isCanonicalGitHubRepository, repositoryForGitDirectory } from "./github-repository.mjs";
import { resolveStore } from "./store-config.mjs";
import { withStoreLock, withStoreLockTimeout } from "./store-init.mjs";
import { projectRecords, storePath } from "./work-query.mjs";

const filename = "creation-checkouts.json";
const safeId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const absolute = (value) => typeof value === "string" && value.length > 0 && value.length <= 4096 &&
  !/[\0\r\n]/.test(value) && (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) && win32.isAbsolute(value));
const fail = (message) => { throw new Error(message); };
const publicRow = ({ project, systemId, folder }) => ({ project, systemId, folder });

function readMappings(store) {
  const path = join(store, filename);
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    fail("Cannot read creation checkout mapping");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) fail("Invalid creation checkout mapping file");
    let data;
    try { data = JSON.parse(readFileSync(fd, "utf8")); } catch { fail("Invalid creation checkout mapping file"); }
    if (!data || data.version !== 1 || !Array.isArray(data.checkouts)) fail("Invalid creation checkout mapping file");
    const keys = new Set();
    for (const row of data.checkouts) {
      if (!row || !/^[a-z0-9]+$/.test(row.project) || row.project === "global" ||
          !safeId(row.systemId) || !absolute(row.folder) || !isCanonicalGitHubRepository(row.github)) {
        fail("Invalid creation checkout mapping file");
      }
      const key = JSON.stringify([row.project, row.systemId]);
      if (keys.has(key)) fail("Duplicate creation checkout mapping");
      keys.add(key);
    }
    return data.checkouts;
  } finally { closeSync(fd); }
}

function writeMappings(store, rows) {
  const target = join(store, filename);
  const parent = dirname(store);
  const temp = join(parent, `.${basename(store)}.creation-checkouts-${randomUUID()}.tmp`);
  let fd;
  try {
    if (lstatSync(parent).dev !== lstatSync(store).dev) fail("Creation checkout staging requires a store on the same filesystem as its parent");
    // Reject a substituted target rather than replacing a symlink or hard link.
    try {
      const stat = lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail("Invalid creation checkout mapping file");
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify({ version: 1, checkouts: rows }) + "\n");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
    const dir = openSync(store, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
    const parentDir = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(parentDir); } finally { closeSync(parentDir); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function invoke(program, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && !["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT"].includes(key.toUpperCase())) delete env[key];
  }
  const result = spawnSync(program, args, { encoding: "utf8", env, timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true });
  if (result.error || result.signal || result.status !== 0) fail(program === "hc" ? "Herdr command failed or timed out; check machine connectivity" : "Git inspection failed; check the checkout folder");
  return result.stdout;
}

function hcJson(args) {
  try { return JSON.parse(invoke("hc", args)); }
  catch { fail("Herdr command failed or returned invalid JSON; check machine connectivity"); }
}

function localId() {
  const id = hcJson(["server", "status", "--json"])?.core?.id;
  if (!safeId(id)) fail("Herdr local core identity is unavailable");
  return id;
}

function machines() {
  const list = hcJson(["machine", "ls", "--json"])?.machines;
  if (!Array.isArray(list)) fail("Herdr machine list is unavailable");
  return list;
}

function remoteByAlias(alias, expected) {
  const list = machines();
  const matches = list.filter((item) => item?.name === alias);
  if (matches.length !== 1 || matches[0].state !== "connected" || !safeId(matches[0].id) ||
      list.filter((item) => item?.id === matches[0].id && item?.state === "connected").length !== 1 ||
      (expected && matches[0].id !== expected)) fail("Machine unavailable, ambiguous, or identity changed");
  return matches[0].id;
}

function route(systemId, local) {
  const list = machines();
  if (systemId === local) {
    if (list.some((item) => item?.id === systemId && item?.state === "connected")) fail("Machine identity is ambiguous");
    return null;
  }
  const matches = list.filter((item) => item?.id === systemId && item?.state === "connected");
  if (matches.length !== 1 || !safeId(matches[0].name)) fail("Machine unavailable or identity is ambiguous");
  if (remoteByAlias(matches[0].name, systemId) !== systemId) fail("Machine identity changed");
  return matches[0].name;
}

// Fixed source, with no folder or machine interpolation. The same canonical
// validator runs on the target so raw remote URLs never cross Herdr.
const probe = `
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { TextDecoder } = require("node:util");
const isCanonicalGitHubRepository = ${isCanonicalGitHubRepository.toString()};
const canonicalGitHubRepository = ${canonicalGitHubRepository.toString()};
try {
  const folder = process.argv[1];
  if (typeof folder !== "string" || !path.isAbsolute(folder) || /[\\0\\r\\n]/.test(folder)) process.exit(1);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  env.GIT_TERMINAL_PROMPT = "0";
  function run(program, args) {
    const r = spawnSync(program, args, { env, timeout: 5000, maxBuffer: 65536, windowsHide: true });
    if (r.error || r.signal || r.status !== 0) throw new Error("inspection failed");
    return new TextDecoder("utf-8", { fatal: true }).decode(r.stdout);
  }
  function id() {
    const value = JSON.parse(run("hc", ["server", "status", "--json"]))?.core?.id;
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error("identity unavailable");
    return value;
  }
  function line(value) {
    if (!/^[^\\r\\n\\0]+\\n$/.test(value)) throw new Error("invalid git output");
    return value.slice(0, -1);
  }
  const systemId = id();
  const root = line(run("git", ["-C", folder, "rev-parse", "--show-toplevel"]));
  if (!path.isAbsolute(root)) throw new Error("invalid root");
  const origin = canonicalGitHubRepository(line(run("git", ["-C", root, "remote", "get-url", "--all", "origin"])));
  if (id() !== systemId) throw new Error("identity changed");
  process.stdout.write(JSON.stringify({ systemId, root, origin }) + "\\n");
} catch { process.exitCode = 1; }
`;

function inspect(folder, machine, expectedId) {
  let output;
  if (machine === null) {
    if (!isAbsolute(folder)) fail("Checkout folder is not absolute on the local machine");
    const result = spawnSync(process.execPath, ["-e", probe, folder], {
      cwd: folder, env: process.env, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    if (result.error || result.signal || result.status !== 0) fail("Checkout inspection failed; check the local folder and Herdr core");
    output = result.stdout;
  } else {
    const result = hcJson(["exec", "--json", "--on", machine, "--cwd", folder, "--timeout", "12", "--", "node", "-e", probe, folder]);
  if (!result || result.code !== 0 || result.timed_out !== false || result.truncated !== false ||
      typeof result.stdout !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.stdout)) {
      fail("Remote checkout inspection failed; check the target folder and Herdr core");
  }
  const bytes = Buffer.from(result.stdout, "base64");
    if (bytes.toString("base64") !== result.stdout) fail("Remote checkout returned an invalid response");
    try { output = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { fail("Remote checkout returned an invalid response"); }
  }
  let value;
  try { value = JSON.parse(output); } catch { fail("Checkout returned an invalid response"); }
  if (!value || value.systemId !== expectedId) fail("Reached machine identity does not match the expected core");
  if (!absolute(value.root) || !isCanonicalGitHubRepository(value.origin)) fail("Checkout root or GitHub origin is invalid");
  return { root: value.root, github: value.origin };
}

function projectFor(records, github) {
  const matches = records.filter((record) => record.github === github);
  if (matches.length !== 1) fail("Checkout origin is unregistered or matches multiple projects");
  return matches[0];
}

// Legacy records may predate the pinned identity. Read only their registered
// common directory; pinned identities remain authoritative even if Git changes.
// These bounded Git calls run outside the store lock.
function effectiveRecords(records) {
  return records.map((record) => record.github ? record : {
    ...record,
    github: repositoryForGitDirectory(record.common, { cleanEnv: true, strict: true }) ?? undefined,
  });
}

function sameRecords(left, right) {
  const ordered = (records) => [...records].sort((a, b) => a.slug.localeCompare(b.slug));
  return JSON.stringify(ordered(left)) === JSON.stringify(ordered(right));
}

function checkedProject(records, row) {
  const record = projectFor(records, row.github);
  if (record.slug !== row.project) fail("Registered project identity changed; relink the checkout");
}

function locked(store, action) {
  return withStoreLock(store, () => action(projectRecords(store), readMappings(store)));
}

function wickGit(folder, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync("git", ["-C", folder, ...args], {
    encoding: "utf8", env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout: 900, maxBuffer: 16 * 1024,
  });
  return result.status === 0 && !result.stderr ? result.stdout : null;
}

function verifiedWickCommon(folder, github) {
  if (!isAbsolute(folder) || /[\0\r\n]/.test(folder)) return null;
  try {
    if (realpathSync(folder) !== folder) return null;
    const paths = wickGit(folder, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
    const match = paths && /^([^\r\n]+)\n([^\r\n]+)\n$/.exec(paths);
    if (!match || realpathSync(match[1]) !== folder) return null;
    const origin = wickGit(folder, ["remote", "get-url", "--all", "origin"]);
    if (origin === null || !/^[^\r\n]+\n$/.test(origin) ||
        canonicalGitHubRepository(origin.slice(0, -1)) !== github) return null;
    return realpathSync(match[2]);
  } catch {
    return null;
  }
}

function wickLocalSystemId() {
  const result = spawnSync("hc", ["server", "status", "--json"], {
    encoding: "utf8", timeout: 900, maxBuffer: 64 * 1024,
  });
  try {
    const id = result.status === 0 ? JSON.parse(result.stdout)?.core?.id : null;
    return safeId(id) ? id : null;
  } catch {
    return null;
  }
}

// Never visit remote cores. Probe only locations proved by current store records,
// outside the store lock, then recheck the relevant authority under that lock.
export function resolveWickCheckout(store, project) {
  const readLocked = (action) => withStoreLockTimeout(store, () => action(projectRecords(store)), 1);
  const initial = readLocked((records) => {
    const record = records.find(({ slug }) => slug === project);
    return record ? { record, records, mappings: readMappings(store).filter((row) => row.project === project) } : null;
  });
  if (!initial) return null;
  const { record, mappings } = initial;
  let effective, github;
  try {
    effective = effectiveRecords(initial.records);
    github = effective.find(({ slug }) => slug === project)?.github;
    if (!github) return null;
    checkedProject(effective, { project, github });
  } catch {
    // An unavailable or ambiguous legacy origin cannot establish authority.
    return null;
  }
  function originsUnchanged() {
    try { return sameRecords(effective, effectiveRecords(initial.records)); }
    catch { return false; }
  }
  const registeredRoot = basename(record.common) === ".git" ? dirname(record.common) : null;
  if (registeredRoot && verifiedWickCommon(registeredRoot, github) === record.common) {
    if (!originsUnchanged()) return null;
    return readLocked((records) => sameRecords(records, initial.records) ? registeredRoot : null);
  }
  if (!mappings.length) return null;
  const systemId = wickLocalSystemId();
  const mapping = mappings.find((row) => row.systemId === systemId);
  if (!mapping || mapping.github !== github) return null;
  const common = verifiedWickCommon(mapping.folder, github);
  // Local tools associate the checkout by registered common directory first.
  if (!common || initial.records.some((row) => row.common === common && row.slug !== project) ||
      !originsUnchanged() || wickLocalSystemId() !== systemId) return null;
  return readLocked((records) => {
    if (!sameRecords(records, initial.records)) return null;
    const current = readMappings(store).find((row) => row.project === project && row.systemId === systemId);
    return JSON.stringify(current) === JSON.stringify(mapping) ? mapping.folder : null;
  });
}

function parseLink(args) {
  const flags = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!["--folder", "--machine", "--system-id", "--replace"].includes(flag) || flags.has(flag)) fail("Usage: creation link --folder <absolute-folder> [--machine <alias>] [--system-id <id>] [--replace]");
    if (flag === "--replace") flags.set(flag, true);
    else {
      const value = args[++i];
      if (!value || value.startsWith("--")) fail("Missing creation link flag value");
      flags.set(flag, value);
    }
  }
  if (!absolute(flags.get("--folder")) || (flags.has("--machine") && !safeId(flags.get("--machine"))) ||
      (flags.has("--system-id") && !safeId(flags.get("--system-id")))) fail("Invalid creation link folder, machine, or system ID");
  return flags;
}

export function runCreation(args) {
  let selectedStore = resolveStore();
  if (args[0] === "--store") {
    if (!args[1] || !isAbsolute(args[1])) fail("Creation --store requires an absolute authority store path");
    selectedStore = args[1];
    args = args.slice(2);
  }
  const store = storePath(selectedStore);
  const [command, ...rest] = args;
  if (command === "list" && rest.length === 0) {
    return locked(store, (_records, rows) => ({ checkouts: rows.map(publicRow) }));
  }
  if (command === "link") {
    const flags = parseLink(rest);
    const machine = flags.get("--machine") ?? null;
    const systemId = machine === null ? localId() : remoteByAlias(machine, flags.get("--system-id"));
    if (flags.has("--system-id") && flags.get("--system-id") !== systemId) fail("Expected system ID does not match the selected machine");
    if (machine !== null && localId() === systemId) fail("Machine identity is ambiguous with the local core");
    const initial = locked(store, (records, rows) => ({ records, rows }));
    const { root, github } = inspect(flags.get("--folder"), machine, systemId);
    const effective = effectiveRecords(initial.records);
    const initialProject = projectFor(effective, github);
    const project = initialProject.slug;
    const row = { project, systemId, folder: root, github };
    if (!sameRecords(effective, effectiveRecords(initial.records))) fail("Registered project origin changed; retry linking");
    return locked(store, (records, rows) => {
      if (!sameRecords(records, initial.records)) fail("Registered projects changed; retry linking");
      const previous = initial.rows.find((item) => item.project === project && item.systemId === systemId);
      const current = rows.find((item) => item.project === project && item.systemId === systemId);
      if (JSON.stringify(previous) !== JSON.stringify(current)) fail("Checkout mapping changed; retry linking");
      if (current && (current.folder !== root || current.github !== github) && !flags.has("--replace")) fail("Checkout folder or origin changed; use --replace");
      if (machine === null ? localId() !== systemId : remoteByAlias(machine, systemId) !== systemId || localId() === systemId) fail("Machine identity changed");
      if (!current || current.folder !== root || current.github !== github) {
        writeMappings(store, [...rows.filter((item) => item !== current), row]);
      }
      return publicRow(row);
    });
  }
  if (command === "resolve" && rest.length === 2 && /^[a-z0-9]+$/.test(rest[0]) && safeId(rest[1])) {
    const [project, systemId] = rest;
    const snapshot = locked(store, (records, rows) => {
      const found = rows.find((item) => item.project === project && item.systemId === systemId);
      if (!found) fail("Checkout is not linked");
      return { row: found, records };
    });
    const { row, records } = snapshot;
    const effective = effectiveRecords(records);
    checkedProject(effective, row);
    const local = localId();
    const machine = route(systemId, local);
    const { root, github } = inspect(row.folder, machine, systemId);
    if (root !== row.folder || github !== row.github) fail("Checkout root or origin changed; relink the checkout");
    if (!sameRecords(effective, effectiveRecords(records))) fail("Registered project origin changed; retry resolving");
    return locked(store, (currentRecords, rows) => {
      const current = rows.find((item) => item.project === project && item.systemId === systemId);
      if (JSON.stringify(current) !== JSON.stringify(row)) fail("Checkout mapping changed; retry resolving");
      if (!sameRecords(currentRecords, records)) fail("Registered projects changed; retry resolving");
      if (localId() !== local || route(systemId, local) !== machine) fail("Machine identity changed");
      return { ...publicRow(row), machine };
    });
  }
  fail("Usage: creation list | creation link --folder <absolute-folder> | creation resolve <project> <system-id>");
}
