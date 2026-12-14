import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { resolveIssueId } from "./project-records.mjs";
import { parseIssuedIds } from "./store-init.mjs";

const ledger = "data/issued-ids.md";
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("GIT_") || ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"].includes(name))),
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
};

export class AllocatorHistoryUnavailableError extends Error {}

function runGit(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw new AllocatorHistoryUnavailableError(`Cannot run git: ${result.error.message}`);
  return result;
}

function gitOutput(result, operation) {
  if (result.status !== 0) {
    throw new AllocatorHistoryUnavailableError(`Cannot ${operation}: ${result.stderr.trim() || result.signal || `git exit ${result.status}`}`);
  }
  return result.stdout.replace(/\n$/, "");
}

function checkoutFor(store) {
  if (basename(store) !== "data") return null;
  const cwd = realpathSync(dirname(store));
  try {
    lstatSync(join(cwd, ".git"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const top = gitOutput(runGit(cwd, "rev-parse", "--show-toplevel"), "locate the store checkout");
  if (realpathSync(top) !== cwd) throw new AllocatorHistoryUnavailableError("Store is not the checkout's top-level data directory");
  return cwd;
}

function verifyLedger(text, commit, issued, projects) {
  let ids;
  try { ids = parseIssuedIds(text); }
  catch (cause) { throw new Error(`${ledger} at ${commit}: ${cause.message}`, { cause }); }
  const canonicalIds = new Set();
  for (const id of ids) {
    const canonical = resolveIssueId(projects, id);
    if (!issued.has(canonical)) throw new Error(`Allocator ledger rollback: missing issued ID ${id} from ${commit}`);
    if (canonicalIds.has(canonical)) throw new Error(`Allocator ledger conflict at ${commit}: distinct issued IDs map to ${canonical}`);
    canonicalIds.add(canonical);
  }
}

// Every ID ever committed in the current branch's ancestry must still be
// reserved, allowing for project aliases. Return a reason if the evidence is
// incomplete; throw on contradictions or unexpected Git failures.
export function checkAllocatorContinuity(store, issued, projects, { requireFullHistory = false } = {}) {
  if (!isAbsolute(store)) throw new Error("Store path must be absolute");
  const cwd = checkoutFor(store);
  if (cwd === null) return "Store is not a Git checkout's top-level data directory";
  const shallow = gitOutput(runGit(cwd, "rev-parse", "--is-shallow-repository"), "check whether Git history is shallow") === "true";
  if (shallow && requireFullHistory) return "The store checkout has shallow Git history";
  const head = runGit(cwd, "rev-parse", "--verify", "HEAD");
  if (head.status !== 0) {
    const branch = runGit(cwd, "symbolic-ref", "--quiet", "HEAD");
    if (branch.status === 0 && runGit(cwd, "show-ref", "--verify", "--quiet", branch.stdout.trim()).status === 1) {
      return "The current Git branch has no commits";
    }
  }
  const commit = gitOutput(head, "read the current Git branch");
  const commits = gitOutput(runGit(cwd, "log", "--full-history", "--format=%H", commit, "--", ledger), `walk Git history for ${ledger}`);
  const seen = new Set();
  for (const oid of commits ? commits.split("\n") : []) {
    // A deletion has no ledger at this commit. Unlike a failed blob read, an
    // empty tree entry is not an error; earlier versions remain evidence.
    const entry = gitOutput(runGit(cwd, "ls-tree", oid, "--", ledger), `locate ${ledger} at ${oid}`);
    if (!entry) continue;
    const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1];
    if (!blob) throw new Error(`${ledger} at ${oid} is not a regular file`);
    if (seen.has(blob)) continue;
    const result = runGit(cwd, "cat-file", "blob", blob);
    if (result.status !== 0) gitOutput(result, `read ${ledger} at ${oid}`);
    verifyLedger(result.stdout, oid, issued, projects);
    seen.add(blob);
  }
  if (shallow) return "The store checkout has shallow Git history";
  if (seen.size === 0) return `The current Git branch has no committed ${ledger}`;
  return null;
}

export function assertAllocatorContinuity(store, issued, projects) {
  // Allocation remains possible in standalone stores and before the first
  // commit, but still refuses contradictions in whatever history exists.
  checkAllocatorContinuity(store, issued, projects);
}
