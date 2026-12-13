import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { gitCommonDirectory, validateControlRecords, withStoreLock } from "./store-init.mjs";
import { resolveStore } from "./store-config.mjs";
import { isCanonicalGitHubRepository } from "./github-repository.mjs";
import { matchesIssueList } from "./issue-list.mjs";

const issueFilename = /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*\.md$/;

function regularFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Invalid store file: ${path}`);
  return readFileSync(path, "utf8");
}

function directory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Invalid store directory: ${path}`);
}

export function storePath(value) {
  if (!value || !isAbsolute(value)) throw new Error("Set WAYSTATION_STORE to the absolute path of an initialized store.");
  const requested = resolve(value);
  return join(realpathSync(dirname(requested)), basename(requested));
}

export function projectRecords(store, { allowDuplicateCommonDirectories = false } = {}) {
  validateControlRecords(store);
  const projects = join(store, "projects");
  directory(projects);
  const records = [];
  const roots = new Set();
  for (const name of readdirSync(projects)) {
    const text = regularFile(join(projects, name));
    const match = /^---\nslug: ("(?:[^"\\]|\\.)*")\ncommon_dir: ("(?:[^"\\]|\\.)*")\n(?:github_repo: ("(?:[^"\\]|\\.)*")\n)?---\n$/.exec(text);
    let slug, common, github;
    try { if (match) [slug, common, github] = [JSON.parse(match[1]), JSON.parse(match[2]), match[3] === undefined ? undefined : JSON.parse(match[3])]; } catch { /* rejected below */ }
    if (typeof slug !== "string" || !/^[a-z0-9]+$/.test(slug) || slug === "global" ||
        name !== `${slug}.md` || typeof common !== "string" || !isAbsolute(common) ||
        (!allowDuplicateCommonDirectories && roots.has(common)) ||
        (github !== undefined && !isCanonicalGitHubRepository(github))) {
      throw new Error(`Invalid or conflicting project record: ${name}`);
    }
    roots.add(common);
    records.push(github === undefined ? { slug, common } : { slug, common, github });
  }
  return records;
}

export function parseIssue(name, text, slugs) {
  if (!issueFilename.test(name)) throw new Error(`Invalid issue filename: ${name}`);
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new Error(`Missing issue frontmatter: ${name}`);
  const doc = parseDocument(match[1], { uniqueKeys: true });
  if (doc.errors.length) throw new Error(`Invalid issue frontmatter: ${name}`);
  const item = doc.toJS({ maxAliasCount: 0 });
  const id = name.slice(0, -3);
  if (!item || typeof item !== "object" || Array.isArray(item) || (item.id != null && item.id !== id) ||
      !slugs.has(item.project) || !["observation", "open", "in-progress", "closed"].includes(item.status) ||
      typeof item.name !== "string" || !item.name.trim() ||
      (item.created_at !== undefined && (typeof item.created_at !== "string" || item.created_at.length !== 24 ||
        !Number.isFinite(Date.parse(item.created_at)) || new Date(item.created_at).toISOString() !== item.created_at)) ||
      (item.priority != null && !["P1", "P2", "P3", "P4"].includes(item.priority)) ||
      (item.blocked_by != null && (!Array.isArray(item.blocked_by) || item.blocked_by.some((value) => typeof value !== "string")))) {
    throw new Error(`Invalid issue fields: ${name}`);
  }
  return { ...item, id, priority: item.priority ?? null, blocked_by: item.blocked_by ?? [] };
}

export function readIssues(store, projects) {
  const path = join(store, "issues");
  try { directory(path); } catch (error) { if (error.code === "ENOENT") return new Map(); throw error; }
  const result = new Map();
  const slugs = new Set(projects.map((project) => project.slug));
  for (const name of readdirSync(path)) {
    const text = regularFile(join(path, name));
    const item = parseIssue(name, text, slugs);
    result.set(item.id, item);
  }
  for (const item of result.values()) {
    for (const blocker of item.blocked_by) {
      if (!result.has(blocker) || blocker === item.id) throw new Error(`Invalid blocker ${blocker} on ${item.id}; recover the issue records.`);
    }
  }
  return result;
}

// Callers hold the store lock. An answer may mention absent or out-of-scope IDs.
export function readIssueRecordLocked(store, id, slugs) {
  const name = `${id}.md`;
  if (!issueFilename.test(name)) return undefined;
  try { return parseIssue(name, regularFile(join(store, "issues", name)), slugs); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENAMETOOLONG") return undefined;
    throw error;
  }
}

// All canonical issue writes publish via rename. Use directory identity and
// change time to invalidate the daemon's derived index after writes or recovery.
export function readIssueCreationIndexLocked(store, projects, epoch, cached) {
  let stamp = `${epoch}:absent`;
  try {
    const stat = lstatSync(join(store, "issues"), { bigint: true });
    if (!stat.isDirectory()) throw new Error("Invalid store issue directory");
    stamp = `${epoch}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (cached?.stamp === stamp) return { index: cached };

  const records = readIssues(store, projects);
  const dates = new Map();
  for (const { project, created_at } of records.values()) {
    if (created_at !== undefined && (!dates.has(project) || created_at > dates.get(project))) {
      dates.set(project, created_at);
    }
  }
  return { index: { stamp, dates: Object.fromEntries(dates) }, records };
}

// The caller holds the store lock, including while selecting the project.
export function readIssueListLocked(store, projects, project, filters) {
  const issues = [];
  for (const issue of readIssues(store, projects).values()) {
    if (issue.project !== project || !matchesIssueList(issue, filters)) continue;
    const { id, name } = issue;
    issues.push({ id, priority: issue.priority, status: issue.status, name });
  }
  issues.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { project, issues };
}

export function orderWork(records, project) {
  const blocked = (item) => item.blocked_by.some((id) => records.get(id).status !== "closed");
  const own = [...records.values()].filter((item) => item.project === project);
  const compareId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const inProgress = own.filter((item) => item.status === "in-progress").sort(compareId).map((item) => ({ ...item, blocked: blocked(item) }));
  const ready = own.filter((item) => item.status === "open" && !blocked(item)).sort((a, b) =>
    (a.priority ?? "P5").localeCompare(b.priority ?? "P5") || compareId(a, b)).map((item) => ({ ...item, blocked: false }));
  return { project, inProgress, ready };
}

export function readSnapshot(store, location, includeWork = true) {
  const projects = projectRecords(store);
  if (typeof location !== "string" || !isAbsolute(location)) throw new Error("Session location is unavailable; select a project location.");
  const common = gitCommonDirectory(location);
  const project = projects.find((item) => item.common === common);
  if (!project) throw new Error("This repository is not registered. Run waystation register <slug> <repository> with the configured WAYSTATION_STORE.");
  if (!includeWork) return { project: project.slug };
  return orderWork(readIssues(store, projects), project.slug);
}

export function snapshot(location, includeWork = true) {
  const store = storePath(resolveStore());
  return withStoreLock(store, () => readSnapshot(store, location, includeWork));
}
