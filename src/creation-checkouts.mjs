import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { canonicalGitHubRepository, isCanonicalGitHubRepository, repositoryForGitDirectory } from "./github-repository.mjs";
import { withStoreLockTimeout } from "./store-init.mjs";
import { projectRecords } from "./work-query.mjs";
import { projectNameFields, requestedProjectAliases, resolveProjectId } from "./project-records.mjs";

const legacyFilename = "creation-checkouts.json";
const historyFilename = "creation-checkouts-v2.json";
const historyVersion = 2;
const maxHistoryBytes = 1024 * 1024;
const safeId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(value);
const projectSlug = (value) => typeof value === "string" && /^[a-z0-9]+(?![\s\S])/.test(value) && value !== "global";
const windowsDrive = /^[A-Za-z]:[\\/]/;
const absolute = (value) => typeof value === "string" && value.length <= 4096 &&
  !/[\0\r\n]/.test(value) && Buffer.from(value).toString("utf8") === value &&
  (isAbsolute(value) || windowsDrive.test(value) && win32.isAbsolute(value));
// This key is lexical only. Do not resolve path components, case-fold directory
// names, or send the key back in place of the original directory spelling.
function folderKey(folder) {
  return windowsDrive.test(folder)
    ? folder[0].toUpperCase() + folder.slice(1).replace(/[\\/]+/g, "/").replace(/\/+$/, "")
    : folder;
}
const rowKey = ({ project, systemId, folder }) => JSON.stringify([project, systemId, folderKey(folder)]);
const publicRow = ({ project, systemId, folder }) => ({ project, systemId, folder });
const namedRow = (row, projectName) => ({
  ...publicRow(row), ...(projectName === undefined ? {} : { projectName }),
});
const response = (status, body) => ({ status, body });
const errorResponse = (status, error) => response(status, { error });

function readMappingsFile(store, filename, version) {
  let fd;
  try {
    fd = openSync(join(store, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxHistoryBytes) throw new Error("Invalid Creation history file");
    const source = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
    const data = JSON.parse(source);
    if (!data || data.version !== version || !Array.isArray(data.checkouts)) {
      throw new Error("Invalid Creation history file");
    }
    const keys = new Set();
    return data.checkouts.map((row) => {
      if (!row || !projectSlug(row.project) || !safeId(row.systemId) || !absolute(row.folder) ||
          !isCanonicalGitHubRepository(row.github)) {
        throw new Error("Invalid Creation history file");
      }
      const key = version === 1 ? JSON.stringify([row.project, row.systemId]) : rowKey(row);
      if (keys.has(key)) throw new Error("Duplicate Creation directory");
      keys.add(key);
      return { ...publicRow(row), github: row.github };
    });
  } finally { closeSync(fd); }
}

function readMappings(store) {
  // The first changed remember seeds a full v2 image. Once present it is the
  // only authority; a corrupt v2 image must not resurrect older rollback data.
  return readMappingsFile(store, historyFilename, historyVersion) ?? readMappingsFile(store, legacyFilename, 1) ?? [];
}

function writeMappings(store, contents) {
  const target = join(store, historyFilename);
  const parent = dirname(store);
  const temp = join(parent, `.${basename(store)}.creation-checkouts-${randomUUID()}.tmp`);
  let fd;
  let staged = false;
  try {
    if (lstatSync(parent).dev !== lstatSync(store).dev) {
      throw new Error("Creation history staging requires a store on the same filesystem as its parent");
    }
    try {
      const stat = lstatSync(target);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid Creation history file");
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    staged = true;
    writeFileSync(fd, contents);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
    staged = false;
    for (const path of [store, parent]) {
      const dir = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (staged) unlinkSync(temp);
  }
}

const creationFields = {
  list: ["project"],
  identify: ["project", "repository"],
  remember: ["project", "repository", "systemId", "folder"],
  resolve: ["project", "expectedProject", "systemId", "folder"],
};

export function creationRequest(operation, body) {
  if (!Object.hasOwn(creationFields, operation) || !body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((key) => !creationFields[operation].includes(key))) return null;
  if ((operation === "resolve" || Object.hasOwn(body, "project")) && !projectSlug(body.project)) return null;
  if (Object.hasOwn(body, "expectedProject") && !projectSlug(body.expectedProject)) return null;
  if ((operation === "identify" || operation === "remember") && !isCanonicalGitHubRepository(body.repository)) return null;
  if ((operation === "remember" || operation === "resolve") && !safeId(body.systemId)) return null;
  if ((operation === "remember" || Object.hasOwn(body, "folder")) && !absolute(body.folder)) return null;
  return body;
}

function repositoryScope(records, repository, project) {
  const matches = records.filter(({ github }) => github === repository);
  if (matches.length > 1) return errorResponse(409, "repository_ambiguous");
  if (!matches.length || (project !== undefined && matches[0].slug !== project)) {
    return errorResponse(404, "project_unavailable");
  }
  return response(200, { project: matches[0].slug });
}

function creationOperationLocked(store, operation, request, records) {
  const { systemId, folder, repository } = request;
  const project = resolveProjectId(records, request.project);
  const registration = records.find(({ slug }) => slug === project);
  if (request.project !== undefined && !registration) {
    return errorResponse(404, "project_unregistered");
  }
  if (request.expectedProject !== undefined && resolveProjectId(records, request.expectedProject) !== project) {
    return errorResponse(404, "project_unavailable");
  }
  const mappings = () => {
    const seen = new Set();
    return readMappings(store).map((row) => {
      const current = { ...row, project: resolveProjectId(records, row.project) ?? row.project };
      const key = rowKey(current);
      if (seen.has(key)) throw new Error("Conflicting Creation directories after resolving project aliases");
      seen.add(key);
      return current;
    });
  };
  const reply = (body) => ({ ...response(200, body),
    aliases: requestedProjectAliases(records, request.project, request.expectedProject) });
  if (operation === "list") {
    const owners = new Map();
    for (const { slug, github } of records) {
      if (github) owners.set(github, owners.has(github) ? null : slug);
    }
    const checkouts = mappings().filter((row) =>
      (project === undefined || row.project === project) && owners.get(row.github) === row.project);
    return reply({
      checkouts: checkouts.map(publicRow),
      ...projectNameFields(records, checkouts.map((row) => row.project)),
    });
  }
  if (operation === "resolve") {
    const key = folder === undefined ? undefined : folderKey(folder);
    const matches = mappings().filter((row) => row.project === project && row.systemId === systemId &&
      (key === undefined || folderKey(row.folder) === key));
    if (!matches.length) return errorResponse(404, "checkout_unavailable");
    const current = matches.filter((row) => row.github === registration.github);
    if (!current.length) return errorResponse(404, "project_unavailable");
    const scope = repositoryScope(records, registration.github, project);
    if (scope.status !== 200) return scope;
    if (current.length > 1) return errorResponse(409, "checkout_ambiguous");
    return reply({ ...namedRow(current[0], registration.name), repository: registration.github });
  }
  const scope = repositoryScope(records, repository, project);
  if (scope.status !== 200) return scope;
  if (operation === "identify") return reply(scope.body);

  const projectName = records.find(({ slug }) => slug === scope.body.project).name;
  const key = rowKey({ project: scope.body.project, systemId, folder });
  const rows = mappings();
  const previous = rows.findIndex((candidate) => rowKey(candidate) === key);
  if (previous >= 0 && rows[previous].github === repository) return reply(namedRow(rows[previous], projectName));
  const row = { project: scope.body.project, systemId, folder: rows[previous]?.folder ?? folder, github: repository };
  if (previous < 0) rows.push(row);
  else rows[previous] = row;
  const contents = `${JSON.stringify({ version: historyVersion, checkouts: rows })}\n`;
  if (Buffer.byteLength(contents) > maxHistoryBytes) return errorResponse(413, "creation_history_capacity");
  writeMappings(store, contents);
  return reply(namedRow(row, projectName));
}

// Pinned identities need no Git. Legacy lookups inspect only common directories
// in the authority's registrations, never folders or routes from a request.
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

export function creationOperation(store, operation, request) {
  const readLocked = (action) => withStoreLockTimeout(store, () => action(projectRecords(store)), 3);
  const initial = readLocked((records) => {
    if (records.every(({ github }) => github)) {
      return { result: creationOperationLocked(store, operation, request, records) };
    }
    return { records };
  });
  if (initial.result) return initial.result;

  // Git is bounded but can be slow. Keep it out of the lock and reject a
  // changed registration snapshot instead of committing a stale identity.
  const effective = effectiveRecords(initial.records);
  if (!sameRecords(effective, effectiveRecords(initial.records))) return errorResponse(409, "project_changed");
  return readLocked((records) => sameRecords(records, initial.records)
    ? creationOperationLocked(store, operation, request, effective)
    : errorResponse(409, "project_changed"));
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

// Wick executes only in the authority's independently verified registration.
// Creation history is caller-provided metadata and is never read here.
export function resolveWickCheckout(store, project) {
  const readLocked = (action) => withStoreLockTimeout(store, () => action(projectRecords(store)), 1);
  const records = readLocked((snapshot) => snapshot);
  const root = resolveWickCheckoutSnapshot(records, project);
  if (!root) return null;
  try { return readLocked((current) => sameRecords(current, records) ? root : null); }
  catch { return null; }
}

// Batch verifiers supply all authority registrations, not just the selected
// scope, and must fence that snapshot again after the Git inspections.
export function resolveWickCheckoutSnapshot(records, project) {
  project = resolveProjectId(records, project);
  const record = records.find(({ slug }) => slug === project);
  if (!record || basename(record.common) !== ".git") return null;
  const root = dirname(record.common);
  try {
    const effective = effectiveRecords(records);
    const github = effective.find(({ slug }) => slug === project).github;
    if (!github || repositoryScope(effective, github, project).status !== 200 ||
        verifiedWickCommon(root, github) !== record.common ||
        !sameRecords(effective, effectiveRecords(records))) return null;
    return root;
  } catch {
    return null;
  }
}
