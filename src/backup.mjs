import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { issueIdPattern, parseIssuedIds, validateControlRecords, withStoreLock } from "./store-init.mjs";

const ref = "refs/projman/backup";
const marker = "Projman managed backup v1";
const roots = ["projects", "issues", "knowledge", "proposals"];

function fail(message) { throw new Error(message); }

function managedPath(path) {
  const parts = path.split("/");
  if (parts[0] !== "data" || parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))) return false;
  if (parts.length === 2) return ["epoch", "issued-ids.md", "workers.md"].includes(parts[1]);
  if (["projects", "issues", "proposals"].includes(parts[1])) return parts.length === 3 && parts[2].endsWith(".md");
  return parts[1] === "knowledge" && parts.length >= 4 &&
    /^(?:global|[a-z0-9]+)$/.test(parts[2]) && parts.at(-1).endsWith(".md");
}

function command(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: "utf8", ...options });
  if (result.error) fail(`Cannot run ${program}: ${result.error.message}`);
  if (result.status !== 0) fail(`${program} failed: ${(result.stderr || "").trim() || `exit ${result.status}`}`);
  return (result.stdout || "").replace(/\n$/, "");
}

// Git repository selectors, replacement settings and command-line config from
// the caller must not redirect a backup into a different object database.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith("GIT_") || ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT"].includes(key)));
gitEnv.GIT_NO_REPLACE_OBJECTS = "1";
gitEnv.GIT_NO_LAZY_FETCH = "1";

function git(args, options = {}) {
  return command("git", args, { ...options, env: { ...gitEnv, ...options.env } });
}

function storePath() {
  const value = process.env.PROJMAN_STORE;
  if (!value || !isAbsolute(value)) fail("PROJMAN_STORE must be an absolute data directory");
  const requested = resolve(value);
  return join(realpathSync(dirname(requested)), basename(requested));
}

function file(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`Invalid store file: ${path}`);
  if (stat.size > 16 * 1024 * 1024) fail(`Store file is too large: ${path}`);
  const bytes = readFileSync(path);
  if (bytes.length > 16 * 1024 * 1024) fail(`Store file is too large: ${path}`);
  return bytes;
}

function directory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`Invalid store directory: ${path}`);
}

function snapshot(store) {
  const entries = [];
  let total = 0;
  function add(path, bytes) {
    if (entries.length >= 10000) fail("Store snapshot has too many files");
    total += bytes.length;
    if (total > 64 * 1024 * 1024) fail("Store snapshot is too large");
    entries.push([path, bytes]);
  }
  directory(store);
  for (const name of ["epoch", "issued-ids.md", "workers.md"]) {
    const bytes = file(join(store, name));
    add(name, bytes);
  }
  validateControlRecords(store);
  directory(join(store, "projects"));
  const projectRoots = new Set();
  function walk(path, prefix) {
    directory(path);
    for (const name of readdirSync(path).sort()) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === "." || name === "..") fail(`Unsafe store name: ${name}`);
      const full = join(path, name);
      const child = `${prefix}/${name}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) fail(`Symlink in store: ${full}`);
      if (stat.isDirectory()) {
        if (["projects", "issues", "proposals"].includes(prefix)) fail(`Invalid record directory: ${full}`);
        if (prefix === "knowledge" && !/^(?:global|[a-z0-9]+)$/.test(name)) fail(`Invalid knowledge scope: ${name}`);
        walk(full, child);
      }
      else if (stat.isFile() && name.endsWith(".md")) {
        if (prefix === "knowledge") fail(`Knowledge requires a scope: ${full}`);
        const bytes = file(full);
        if (prefix === "projects") {
          const match = /^---\nslug: ("(?:[^"\\]|\\.)*")\ncommon_dir: ("(?:[^"\\]|\\.)*")\n---\n$/.exec(bytes.toString("utf8"));
          let slug, common;
          try { if (match) [slug, common] = [JSON.parse(match[1]), JSON.parse(match[2])]; } catch { /* rejected below */ }
          if (typeof slug !== "string" || !/^[a-z0-9]+$/.test(slug) || slug === "global" ||
              name !== `${slug}.md` || typeof common !== "string" || !isAbsolute(common)) fail(`Invalid project record: ${full}`);
          if (projectRoots.has(common)) fail(`Conflicting project metadata: ${full}`);
          projectRoots.add(common);
        }
        add(child, bytes);
      }
      else fail(`Unexpected store entry: ${full}`);
    }
  }
  for (const root of roots) {
    const path = join(store, root);
    try { lstatSync(path); }
    catch (error) {
      if (error.code === "ENOENT" && root !== "projects") continue;
      throw error;
    }
    walk(path, root);
  }
  // Refuse unknown top-level entries rather than silently omitting possible data.
  for (const name of readdirSync(store)) {
    if (!["epoch", "issued-ids.md", "workers.md", ...roots].includes(name)) fail(`Unexpected store entry: ${name}`);
  }
  return entries;
}

function verifiedTreeFiles(treeId, oidPattern, cwd) {
  if (git(["rev-parse", "--verify", `${treeId}^{tree}`], { cwd }) !== treeId) fail("Ambiguous backup tree");
  const entries = git(["ls-tree", "-rz", "--full-tree", treeId], { cwd }).split("\0").filter(Boolean);
  const files = new Map();
  for (const entry of entries) {
    const match = /^100644 blob ([0-9a-f]+)\t(data\/[A-Za-z0-9._/-]+)$/.exec(entry);
    if (!match || !oidPattern.test(match[1]) || !managedPath(match[2])) fail("Foreign backup tree");
    const path = match[2].slice("data/".length);
    if (files.has(path)) fail("Duplicate backup path");
    if (files.size >= 10000) fail("Backup snapshot has too many files");
    files.set(path, match[1]);
  }
  if (["epoch", "issued-ids.md", "workers.md"].some((path) => !files.has(path))) fail("Foreign backup tree");
  return files;
}

function readVerifiedBlob(blob, path, cwd) {
  const result = spawnSync("git", ["cat-file", "blob", blob], {
    cwd, env: gitEnv, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) fail(`Cannot read complete checkpoint file: ${path}`);
  if (git(["hash-object", "-t", "blob", "--stdin"], { cwd, input: result.stdout }) !== blob) {
    fail(`Ambiguous or invalid checkpoint file: ${path}`);
  }
  return result.stdout;
}

function verifyRepositoryHistory(cwd) {
  if (git(["rev-parse", "--is-shallow-repository"], { cwd }) !== "false") fail("Cannot verify shallow backup history");
  // Grafts can change the history Git sends even when validation reads the raw
  // commit objects. Refuse them rather than publishing a different history.
  const graftPath = resolve(cwd, git(["rev-parse", "--git-path", "info/grafts"], { cwd }));
  try {
    const stat = lstatSync(graftPath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail("Invalid Git graft file");
    const grafts = readFileSync(graftPath, "utf8");
    if (grafts.split("\n").some((line) => line.trim() && !line.trimStart().startsWith("#"))) {
      fail("Cannot back up with active Git grafts");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function verifyBackupHistory(cwd, requested) {
  const symbolic = spawnSync("git", ["symbolic-ref", "-q", ref], { cwd, encoding: "utf8", env: gitEnv });
  if (symbolic.error) fail(`Cannot run git: ${symbolic.error.message}`);
  if (symbolic.status === 0) fail("Backup ref must not be symbolic");
  if (symbolic.status !== 1) fail(`Cannot inspect backup ref: ${symbolic.stderr.trim()}`);
  // Existence must not depend on resolving the ref: a corrupt ref is not an
  // absent checkpoint and must not permit allocations.
  const result = spawnSync("git", ["show-ref", "--exists", ref], { cwd, encoding: "utf8", env: gitEnv });
  if (result.error) fail(`Cannot run git: ${result.error.message}`);
  if (result.status === 2) return null;
  if (result.status !== 0) fail(`Cannot inspect backup ref: ${result.stderr.trim()}`);
  verifyRepositoryHistory(cwd);
  const tip = git(["rev-parse", "--verify", `${ref}^{commit}`], { cwd });
  const oidPattern = tip.length === 40 ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/;
  if (!oidPattern.test(tip)) fail("Invalid backup object ID");
  if (requested !== undefined && requested !== ref && !oidPattern.test(requested)) fail("Invalid checkpoint reference");
  const wanted = requested === ref ? tip : requested;
  let selected = null;
  const seen = new Set();
  const trees = new Map();
  const ledgers = new Map();
  const issueIds = new Set();
  let id = tip;
  while (id) {
    if (!oidPattern.test(id) || seen.has(id) || seen.size >= 100000) fail("Invalid or excessively long backup ancestry");
    seen.add(id);
    // Do not use revision walking here: grafts and shallow boundaries can hide
    // raw parent headers even when replacement objects are disabled.
    const raw = spawnSync("git", ["cat-file", "commit", id], {
      cwd, env: gitEnv, maxBuffer: 1024 * 1024,
    });
    if (raw.error || raw.status !== 0) fail("Cannot read complete backup commit");
    const actual = git(["hash-object", "-t", "commit", "--stdin"], { cwd, input: raw.stdout });
    if (actual !== id) fail("Ambiguous or invalid backup commit");
    const text = raw.stdout.toString("utf8");
    const separator = text.indexOf("\n\n");
    if (separator < 0 || text.slice(separator + 2) !== `${marker}\n`) fail("Foreign backup ancestry");
    const lines = text.slice(0, separator).split("\n");
    const objectId = oidPattern.source.slice(1, -1);
    const treeMatch = new RegExp(`^tree (${objectId})$`).exec(lines.shift() || "");
    if (!treeMatch) fail("Invalid backup commit tree");
    const parents = [];
    while (lines[0]?.startsWith("parent ")) {
      const parent = new RegExp(`^parent (${objectId})$`).exec(lines.shift());
      if (!parent) fail("Invalid backup parent");
      parents.push(parent[1]);
    }
    if (parents.length > 1 || lines.length !== 2 ||
        !/^author .+ \d+ [+-]\d{4}$/.test(lines[0]) ||
        !/^committer .+ \d+ [+-]\d{4}$/.test(lines[1])) fail("Foreign backup ancestry");
    const treeId = treeMatch[1];
    const files = verifiedTreeFiles(treeId, oidPattern, cwd);
    trees.set(id, treeId);
    ledgers.set(id, files.get("issued-ids.md"));
    for (const path of files.keys()) {
      if (!path.startsWith("issues/")) continue;
      const issueId = path.slice("issues/".length, -".md".length);
      if (issueIdPattern.test(issueId)) issueIds.add(issueId);
    }
    if (id === wanted) selected = files;
    id = parents[0] || null;
  }
  return { tip, selected, oids: [...seen], trees, ledgers, issueIds };
}

function backupTip(cwd) {
  return verifyBackupHistory(cwd)?.tip ?? null;
}

// The caller holds the store lock when a consistent live snapshot is needed.
// Map keys are relative to the data directory.
export function readManagedSnapshot(store) {
  verifyCheckout(store);
  return readManagedImage(store);
}

// Read a private staged or retained image without consulting Git. The caller
// must prevent concurrent mutation while the image is being validated and read.
export function readManagedImage(absolutePath) {
  if (typeof absolutePath !== "string" || !isAbsolute(absolutePath)) fail("Managed image path must be absolute");
  return new Map(snapshot(absolutePath));
}

// Verify the complete managed ancestry once and return full OIDs from tip to
// root. An absent backup ref has no history.
export function readVerifiedHistory(store) {
  const cwd = verifyCheckout(store);
  return verifyBackupHistory(cwd)?.oids ?? [];
}

// Retains only verified commit/tree IDs. Each scoped file read rechecks its
// tree, but never traverses the commit graph or loads other file contents.
export function openVerifiedHistory(store) {
  const cwd = verifyCheckout(store);
  const history = verifyBackupHistory(cwd);
  const trees = history?.trees ?? new Map();
  const oidPattern = history?.tip.length === 64 ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;
  return {
    oids: Object.freeze(history?.oids ?? []),
    issueIds: Object.freeze([...(history?.issueIds ?? [])]),
    readFile(oid, path) {
      if (!trees.has(oid)) fail("Checkpoint is not in verified backup ancestry");
      if (typeof path !== "string" || !managedPath(`data/${path}`)) fail("Invalid managed checkpoint path");
      verifyCheckout(store);
      const blob = verifiedTreeFiles(trees.get(oid), oidPattern, cwd).get(path);
      return blob === undefined ? null : readVerifiedBlob(blob, path, cwd);
    },
  };
}

// Paths in the returned map are relative to the data directory, not the
// checkout. Only the current backup ref or one of its full ancestor OIDs is
// accepted. All ancestry is verified before any snapshot is returned.
export function readVerifiedCheckpoint(store, requestedRef) {
  const cwd = verifyCheckout(store);
  if (typeof requestedRef !== "string") fail("Invalid checkpoint reference");
  const history = verifyBackupHistory(cwd, requestedRef);
  if (!history) fail("No backup checkpoint exists");
  if (!history.selected) fail("Checkpoint is not in verified backup ancestry");
  const oid = requestedRef === ref ? history.tip : requestedRef;
  const files = new Map();
  let total = 0;
  for (const [path, blob] of history.selected) {
    const bytes = readVerifiedBlob(blob, path, cwd);
    total += bytes.length;
    if (total > 64 * 1024 * 1024) fail("Checkpoint snapshot is too large");
    files.set(path, bytes);
  }
  return { oid, files };
}

function verifyCheckout(store) {
  if (typeof store !== "string" || !isAbsolute(store)) fail("Store path must be absolute");
  const cwd = realpathSync(dirname(store));
  const top = realpathSync(git(["rev-parse", "--show-toplevel"], { cwd }));
  const rel = relative(top, store);
  if (rel !== "data" || rel.includes(sep)) fail("PROJMAN_STORE must be the checkout's data directory");
  return cwd;
}

function assertHistoryContinuity(history, issued, cwd) {
  if (!history) return;
  for (const id of history.issueIds) {
    if (!issued.has(id)) fail(`Allocator ledger rollback: missing issued ID ${id}`);
  }
  const checked = new Set();
  for (const blob of history.ledgers.values()) {
    if (checked.has(blob)) continue;
    checked.add(blob);
    const ids = parseIssuedIds(readVerifiedBlob(blob, "issued-ids.md", cwd).toString("utf8"));
    for (const id of ids) {
      if (!issued.has(id)) fail(`Allocator ledger rollback: missing issued ID ${id}`);
    }
  }
}

// The caller holds the canonical store lock and has parsed the live ledger.
export function assertAllocatorContinuity(store, issued) {
  if (typeof store !== "string" || !isAbsolute(store)) fail("Store path must be absolute");
  if (basename(store) !== "data") return;
  // Only a checkout's top-level data directory can own a managed backup.
  // Inspect the marker without following it so a broken worktree link still
  // reaches checkout verification and fails closed.
  try {
    lstatSync(join(dirname(store), ".git"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const cwd = verifyCheckout(store);
  assertHistoryContinuity(verifyBackupHistory(cwd), issued, cwd);
}

function checkpoint(store) {
  const cwd = verifyCheckout(store);
  const entries = snapshot(store);
  const history = verifyBackupHistory(cwd);
  if (!history) verifyRepositoryHistory(cwd);
  const issued = new Set(parseIssuedIds(entries.find(([path]) => path === "issued-ids.md")[1].toString("utf8")));
  assertHistoryContinuity(history, issued, cwd);
  for (const [path] of entries) {
    if (!path.startsWith("issues/")) continue;
    const id = path.slice("issues/".length, -".md".length);
    if (!issueIdPattern.test(id) || !issued.has(id)) fail(`Issue file lacks issued ID reservation: ${path}`);
  }
  const old = history?.tip ?? null;
  const temporary = mkdtempSync(join(tmpdir(), "projman-index-"));
  const env = { GIT_INDEX_FILE: join(temporary, "index") };
  try {
    git(["read-tree", "--empty"], { cwd, env });
    for (const [path, bytes] of entries) {
      const oid = git(["hash-object", "-w", "--stdin"], { cwd, input: bytes, env });
      git(["update-index", "--add", "--cacheinfo", `100644,${oid},data/${path}`], { cwd, env });
    }
    const tree = git(["write-tree"], { cwd, env });
    const args = ["commit-tree", tree];
    if (old) {
      if (git(["rev-parse", "--verify", `${old}^{commit}`], { cwd }) !== old) fail("Ambiguous backup parent");
      args.push("-p", old);
    }
    const commit = git(args, { cwd, env, input: `${marker}\n` });
    const zero = "0".repeat(commit.length);
    git(["update-ref", "--no-deref", ref, commit, old || zero], { cwd, env });
    console.log(`Checkpoint ${commit}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function run(args) {
  if (args.length === 1 && args[0] === "checkpoint") {
    const store = storePath();
    withStoreLock(store, () => checkpoint(store));
    return;
  }
  if (args.length === 5 && args[0] === "push" && args[1] === "--remote" && args[3] === "--branch") {
    const [, , remote, , branch] = args;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote) || !branch || branch.startsWith("-")) fail("Invalid remote or branch");
    const cwd = verifyCheckout(storePath());
    git(["check-ref-format", `refs/heads/${branch}`], { cwd });
    const destinations = git(["remote", "get-url", "--push", "--all", "--", remote], { cwd }).split("\n");
    if (destinations.length !== 1 || !destinations[0]) fail("Remote must have exactly one push destination");
    const tip = backupTip(cwd);
    if (!tip) fail("No backup checkpoint exists");
    // A full object ID can also be the name of a local branch. A uniquely
    // named, fully qualified temporary ref makes the push source unambiguous.
    const source = `refs/projman/push-${randomUUID()}`;
    git(["update-ref", "--no-deref", source, tip, "0".repeat(tip.length)], { cwd });
    const pinned = git(["show-ref", "--verify", "--hash", source], { cwd });
    try {
      if (pinned !== tip) fail("Could not pin the verified backup commit");
      git(["-c", `remote.${remote}.mirror=false`, "push", "--no-follow-tags", "--no-signed",
        "--recurse-submodules=no", "--", remote, `${source}:refs/heads/${branch}`], { cwd, stdio: ["inherit", "inherit", "pipe"] });
    } finally {
      git(["update-ref", "--no-deref", "-d", source, pinned], { cwd });
    }
    console.log(`Pushed backup to ${remote}/${branch}`);
    return;
  }
  fail("Usage: projman-backup checkpoint | push --remote <remote> --branch <branch>");
}
