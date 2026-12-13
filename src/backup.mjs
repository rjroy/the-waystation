import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { issueIdPattern, parseIssuedIds, validateControlRecords, withStoreLock } from "./store-init.mjs";
import { resolveStore } from "./store-config.mjs";
import { readProjects, resolveIssueId } from "./project-records.mjs";

function fail(message) { throw new Error(message); }

// Git repository selectors inherited from the caller must not redirect a
// checkpoint into a different object database or work tree.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith("GIT_") || ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT"].includes(key)));

function git(args, options = {}) {
  const result = spawnSync("git", args, { encoding: "utf8", ...options, env: { ...gitEnv, ...options.env } });
  if (result.error) fail(`Cannot run git: ${result.error.message}`);
  if (result.status !== 0) fail(`git ${args.join(" ")} failed: ${(result.stderr || "").trim() || `exit ${result.status}`}`);
  return (result.stdout || "").replace(/\n$/, "");
}

function storePath() {
  const value = resolveStore();
  if (!value || !isAbsolute(value)) fail("WAYSTATION_STORE must be an absolute data directory");
  const requested = resolve(value);
  return join(realpathSync(dirname(requested)), basename(requested));
}

// The store must be the checkout's top-level data directory: the checkpoint
// commits data/ on the checkout's current branch, so nothing else qualifies.
function verifyCheckout(store) {
  if (typeof store !== "string" || !isAbsolute(store)) fail("Store path must be absolute");
  const cwd = realpathSync(dirname(store));
  const top = realpathSync(git(["rev-parse", "--show-toplevel"], { cwd }));
  const rel = relative(top, store);
  if (rel !== "data" || rel.includes(sep)) fail("WAYSTATION_STORE must be the checkout's data directory");
  return cwd;
}

// The append-only ID invariant: every ID ever committed to the ledger on the
// current branch must still be issued under its canonical ID. Git history is the
// evidence store, so this is a plain log walk; a rolled-back or reverted
// checkpoint is detected the same way a private-ref ancestry walk detected it.
export function assertAllocatorContinuity(store, issued, projects) {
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
  // An unborn branch has no committed history to walk yet.
  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd, encoding: "utf8", env: gitEnv });
  if (head.error) fail(`Cannot run git: ${head.error.message}`);
  if (head.status !== 0) return;
  const commits = git(["log", "--format=%H", "--", "data/issued-ids.md"], { cwd });
  if (!commits) return;
  const seen = new Set();
  for (const oid of commits.split("\n")) {
    // A commit that deleted the ledger has no content of its own; its history
    // still carries the reservation evidence through the surviving versions.
    const result = spawnSync("git", ["show", `${oid}:data/issued-ids.md`], {
      cwd, encoding: "utf8", env: gitEnv, maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) fail(`Cannot run git: ${result.error.message}`);
    if (result.status !== 0) continue;
    const text = result.stdout;
    if (seen.has(text)) continue;
    seen.add(text);
    const mapped = new Set();
    for (const id of parseIssuedIds(text)) {
      const canonical = resolveIssueId(projects, id);
      if (!issued.has(canonical)) fail(`Allocator ledger rollback: missing issued ID ${id}`);
      if (mapped.has(canonical)) fail(`Allocator ledger conflict: distinct issued IDs map to ${canonical}`);
      mapped.add(canonical);
    }
  }
}

// Commit the live data directory on the checkout's current branch. Unrelated
// staged checkout changes are left untouched: the commit is path-scoped to data.
function checkpoint(store) {
  const cwd = verifyCheckout(store);
  validateControlRecords(store);
  const issued = new Set(parseIssuedIds(readFileSync(join(store, "issued-ids.md"), "utf8")));
  const projects = readProjects(join(store, "projects"));
  for (const id of issued) {
    if (resolveIssueId(projects, id) !== id) fail(`Noncanonical issued ID in ledger: ${id}`);
  }
  // Every issue file must carry its ledger reservation.
  const issues = join(store, "issues");
  try {
    for (const name of readdirSync(issues)) {
      const id = name.endsWith(".md") ? name.slice(0, -3) : null;
      if (!id || !issueIdPattern.test(id) || !issued.has(id)) fail(`Issue file lacks issued ID reservation: ${join(issues, name)}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  assertAllocatorContinuity(store, issued, projects);
  git(["add", "--all", "--", "data"], { cwd });
  // An ignored data directory would make every checkpoint a silent no-op.
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", "data/issued-ids.md"], { cwd, env: gitEnv });
  if (tracked.error) fail(`Cannot run git: ${tracked.error.message}`);
  if (tracked.status !== 0) fail("data/ is ignored by Git; remove the ignore rule so checkpoints can track it");
  const clean = spawnSync("git", ["diff", "--cached", "--quiet", "--", "data"], { cwd, env: gitEnv });
  if (clean.status === 0) {
    console.log("No changes to checkpoint");
    return;
  }
  git(["commit", "-m", `waystation data checkpoint ${new Date().toISOString()}`, "--", "data"], { cwd });
  console.log(`Checkpoint ${git(["rev-parse", "HEAD"], { cwd })}`);
}

// Publish the current HEAD to the named branch of the configured remote.
function push(store, remote, branch) {
  const cwd = verifyCheckout(store);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote) || !branch || branch.startsWith("-")) fail("Invalid remote or branch");
  git(["check-ref-format", `refs/heads/${branch}`], { cwd });
  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd, encoding: "utf8", env: gitEnv });
  if (head.error) fail(`Cannot run git: ${head.error.message}`);
  if (head.status !== 0) fail("No checkpoint exists; run waystation-backup checkpoint first");
  const result = spawnSync("git", ["push", remote, `HEAD:refs/heads/${branch}`], {
    cwd, encoding: "utf8", env: gitEnv, stdio: ["inherit", "inherit", "pipe"],
  });
  if (result.error) fail(`Cannot run git: ${result.error.message}`);
  if (result.status !== 0) fail(`git push failed: ${(result.stderr || "").trim() || `exit ${result.status}`}`);
  console.log(`Pushed HEAD to ${remote}/${branch}`);
}

export function run(args) {
  if (args.length === 1 && args[0] === "checkpoint") {
    const store = storePath();
    withStoreLock(store, () => checkpoint(store));
    return;
  }
  if (args.length === 5 && args[0] === "push" && args[1] === "--remote" && args[3] === "--branch") {
    const [, , remote, , branch] = args;
    push(storePath(), remote, branch);
    return;
  }
  fail("Usage: waystation-backup checkpoint | push --remote <remote> --branch <branch>");
}
