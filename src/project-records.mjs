import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isCanonicalGitHubRepository } from "./github-repository.mjs";

const validSlug = (value) => typeof value === "string" && /^[a-z0-9]{1,252}(?![\s\S])/.test(value) && value !== "global";
export const validProjectName = (value) => typeof value === "string" && !!value.trim() &&
  !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value) && Buffer.byteLength(value) <= 256;

export function encodeProject({ slug, common, github, name, aliases }) {
  return Buffer.from(`---\nslug: ${JSON.stringify(slug)}\ncommon_dir: ${JSON.stringify(common)}\n` +
    (github === undefined ? "" : `github_repo: ${JSON.stringify(github)}\n`) +
    (name === undefined ? "" : `name: ${JSON.stringify(name)}\n`) +
    (aliases === undefined ? "" : `aliases: ${JSON.stringify(aliases)}\n`) + "---\n");
}

export function parseProject(bytes, filename) {
  const match = /^---\nslug: ("(?:[^"\\]|\\.)*")\ncommon_dir: ("(?:[^"\\]|\\.)*")\n(?:github_repo: ("(?:[^"\\]|\\.)*")\n)?(?:name: ("(?:[^"\\]|\\.)*")\n)?(?:aliases: (\[[^\n]*\])\n)?---\n(?![\s\S])/.exec(bytes.toString("utf8"));
  let slug, common, github, name, aliases;
  try {
    if (match) [slug, common, github, name, aliases] = match.slice(1).map((value) => value === undefined ? value : JSON.parse(value));
  } catch { /* rejected below */ }
  if (!validSlug(slug) || filename !== `${slug}.md` || typeof common !== "string" || !isAbsolute(common) ||
      (github !== undefined && !isCanonicalGitHubRepository(github)) ||
      (name !== undefined && !validProjectName(name)) ||
      (aliases !== undefined && (!Array.isArray(aliases) || aliases.some((id) => !validSlug(id) || id === slug) ||
        new Set(aliases).size !== aliases.length))) {
    throw new Error(`Invalid or conflicting project record: ${filename}`);
  }
  return { slug, common, ...(github === undefined ? {} : { github }),
    ...(name === undefined ? {} : { name }), ...(aliases === undefined ? {} : { aliases }) };
}

export function readProject(path, filename) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Invalid store file: ${path}`);
  return parseProject(readFileSync(path), filename);
}

export function readProjects(path, { allowDuplicateCommonDirectories = false, names = readdirSync(path), read = readProject } = {}) {
  const records = [], ids = new Set(), roots = new Set();
  for (const filename of names) {
    const record = read(join(path, filename), filename);
    for (const id of [record.slug, ...(record.aliases ?? [])]) {
      if (ids.has(id)) throw new Error(`Conflicting project ID or alias: ${id}`);
      ids.add(id);
    }
    if (!allowDuplicateCommonDirectories && roots.has(record.common)) throw new Error(`Invalid or conflicting project record: ${filename}`);
    roots.add(record.common);
    records.push(record);
  }
  return records;
}

export function resolveProjectId(projects, id) {
  return projects.find(({ slug, aliases }) => slug === id || aliases?.includes(id))?.slug;
}

export function projectNameFields(projects, visibleIds) {
  const visible = new Set(visibleIds);
  const entries = projects.filter(({ slug, name }) => visible.has(slug) && name !== undefined)
    .map(({ slug, name }) => [slug, name]);
  return entries.length ? { projectNames: Object.fromEntries(entries) } : {};
}

export function resolveIssueId(projects, id) {
  if (typeof id !== "string") return id;
  const dash = id.indexOf("-");
  if (dash < 0) return id;
  const prefix = id.slice(0, dash);
  return `${resolveProjectId(projects, prefix) ?? prefix}${id.slice(dash)}`;
}

// Only return aliases used by this request. Clients can validate canonical
// responses without dropping their project and issue identity checks.
export function requestedProjectAliases(projects, ...references) {
  const aliases = new Map();
  for (const value of references) {
    if (typeof value !== "string") continue;
    const id = value.split("-", 1)[0];
    const canonical = resolveProjectId(projects, id);
    if (canonical && canonical !== id) aliases.set(id, canonical);
  }
  return aliases.size ? [...aliases] : undefined;
}
