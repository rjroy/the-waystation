import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { encodeIssueWithDividers, validateIssueImage } from "./issue-store.mjs";
import { gitCommonDirectory } from "./store-init.mjs";

function canonical(path) {
  const absolute = resolve(path);
  try { return realpathSync(absolute); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(canonical(parent), basename(absolute));
  }
}

function overlaps(a, b) {
  const inside = (parent, child) => {
    const path = relative(parent, child);
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  };
  return inside(a, b) || inside(b, a);
}

function worktreePaths(repository) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const result = spawnSync("git", ["-C", repository, "worktree", "list", "--porcelain", "-z"], { encoding: "utf8", env });
  if (result.error || result.status !== 0) throw new Error(`Cannot inspect repository worktrees: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout.split("\0").filter((entry) => entry.startsWith("worktree ")).map((entry) => canonical(entry.slice(9)));
}

function safeStagePath(stage, repository, sourceFile) {
  if (!isAbsolute(stage)) throw new Error("Stage path must be absolute");
  const target = join(realpathSync(dirname(resolve(stage))), basename(resolve(stage)));
  const common = gitCommonDirectory(repository);
  const source = canonical(sourceFile);
  const protectedPaths = [
    canonical(repository), common, ...worktreePaths(repository),
    dirname(source), canonical(dirname(resolve(sourceFile))),
  ];
  if (process.env.PROJMAN_STORE) {
    if (!isAbsolute(process.env.PROJMAN_STORE)) throw new Error("PROJMAN_STORE must be absolute");
    const configured = resolve(process.env.PROJMAN_STORE);
    const store = join(canonical(dirname(configured)), basename(configured));
    const stores = new Set([store, canonical(configured)]);
    for (const path of stores) {
      protectedPaths.push(path);
      // Restore markers, the read-only guard, lock, journals and their
      // temporary files live beside the store, as do issue write temps.
      const sibling = relative(dirname(path), target).split(sep)[0];
      const prefix = `.${basename(path)}`;
      if (sibling.startsWith(`${prefix}.projman`) || sibling.startsWith(`${prefix}.issue-`)) {
        throw new Error("Unsafe stage path overlaps the protected store control namespace");
      }
    }
  }
  if (protectedPaths.some((path) => overlaps(target, path))) throw new Error("Unsafe stage path overlaps a protected store, repository, or source path");
  return { target, common };
}

function rejectUnsafe(report) {
  const unsafe = report.unmapped.filter(({ field, disposition }) => disposition !== "metadata-only" && (
    field === "title" || field === "status" || field === "issue_type" ||
    field === "dependencies" || field.startsWith("dependencies[")));
  if (unsafe.length) {
    throw new Error(`Unrepresentable required fields or unsupported dependencies; all unmapped source lines follow:\n${JSON.stringify(report.unmapped, null, 2)}`);
  }
}

function writeNew(path, contents) {
  writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
}

function assertWellFormed(value, field) {
  if (typeof value === "string") {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(++index);
        if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error(`Unrepresentable Unicode in mapped ${field}; consult the original export`);
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        throw new Error(`Unrepresentable Unicode in mapped ${field}; consult the original export`);
      }
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => assertWellFormed(item, `${field}[${index}]`));
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) assertWellFormed(item, `${field}.${key}`);
  }
}

export function stageMigration({ project, stage, repository, sourceFile, report }) {
  rejectUnsafe(report);
  report.records.forEach((record, index) => assertWellFormed(record, `record[${index}]`));
  const { target, common } = safeStagePath(stage, repository, sourceFile);
  // mkdir is exclusive: never reuse an existing candidate, even an empty one.
  mkdirSync(target, { mode: 0o700 });
  const owned = lstatSync(target);
  try {
    mkdirSync(join(target, "projects"), { mode: 0o700 });
    mkdirSync(join(target, "issues"), { mode: 0o700 });
    writeNew(join(target, "epoch"), `# Store epoch\n\n${randomUUID()}\n`);
    writeNew(join(target, "workers.md"), "# Workers\n");
    writeNew(join(target, "projects", `${project}.md`),
      `---\nslug: ${JSON.stringify(project)}\ncommon_dir: ${JSON.stringify(common)}\n---\n`);
    const records = new Map(report.records.map((record) => {
      const issue = {
        id: record.id, project, name: record.name, type: record.type ?? "task",
        parent: record.parent ?? null, blocked_by: record.blocked_by ?? [],
        priority: record.priority ?? null, status: record.status, claim: null, claim_generation: 0,
        description: record.description ?? "", notes: record.notes ?? "",
      };
      return [issue.id, issue];
    }));
    const dividers = new Map();
    for (const issue of records.values()) {
      writeNew(join(target, "issues", `${issue.id}.md`), encodeIssueWithDividers(issue, dividers));
    }
    writeNew(join(target, "issued-ids.md"), `# Issued IDs\n${[...records.keys()].map((id) => `- ${id}\n`).join("")}`);
    validateIssueImage(target);
  } catch (error) {
    // Only remove the directory we created, never a replacement at that path.
    try {
      const current = lstatSync(target);
      if (current.isDirectory() && current.dev === owned.dev && current.ino === owned.ino) {
        rmSync(target, { recursive: true });
      }
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") throw new Error(`Stage failed: ${error.message}; cleanup failed: ${cleanupError.message}`, { cause: error });
    }
    throw new Error(`Stage failed validation or creation: ${error.message}`, { cause: error });
  }
}
