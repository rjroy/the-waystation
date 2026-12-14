import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { dashboardMigrationImage, installDashboardMigrationImage, openDashboardLock, tryDashboardLock } from "./dashboard-store.mjs";
import { withStoreLockTimeout } from "./store-init.mjs";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const expected = (message) => new MigrationError(message);
export class MigrationError extends Error {}

const ignores = [
  "/.data.dashboard/", "/.data.dashboard.lock", "/.data.dashboard-migrate-*",
  "/.data.wick/", "/.data.wick.lock",
  "/.data.waystation.lock", "/.data.waystation-journal", "/.data.waystation-journal.*.tmp",
  "/.data.waystation-knowledge-journal", "/.data.waystation-knowledge-journal.*.tmp",
  "/.data.issue-*.tmp", "/.data.creation-checkouts-*.tmp",
  "/data/**/.waystation-*.tmp", "/data/dashboard/.*.tmp",
];
const ignoreBlock = `# Waystation private runtime and transaction state\n${ignores.join("\n")}\n`;
const samples = [
  ".data.dashboard/runs.json", ".data.dashboard/retention-cursor.json", ".data.dashboard.lock",
  ".data.dashboard-migrate-disposable/tracking.json", ".data.wick/alpha.json", ".data.wick.lock",
  ".data.waystation.lock", ".data.waystation-journal", ".data.waystation-journal.disposable.tmp",
  ".data.waystation-knowledge-journal", ".data.waystation-knowledge-journal.disposable.tmp",
  ".data.issue-disposable.tmp", ".data.creation-checkouts-disposable.tmp",
  "data/projects/.waystation-disposable.tmp", "data/issues/.waystation-txn-disposable.tmp",
  "data/dashboard/.disposable.tmp",
];
const futureHistoryPaths = [
  "data/dashboard/edition-01234567-89ab-4cde-8fab-0123456789ab.json",
  `data/dashboard/head-${"0123456789abcdef".repeat(4)}.json`,
];
const runtime = /^(?:\.data\.(?:dashboard(?:\/|\.lock$|-migrate-)|wick(?:\/|\.lock$)|waystation(?:\.lock$|-journal(?:$|\.)|-knowledge-journal(?:$|\.))|issue-.*\.tmp$|creation-checkouts-.*\.tmp$)|data\/(?:.*\/)?\.waystation-.*\.tmp$|data\/dashboard\/\..*\.tmp$)/;

function git(checkout, args, codes = [0]) {
  const reply = spawnSync("git", ["--no-optional-locks", "-C", checkout, ...args], {
    encoding: "utf8", timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (reply.error || !codes.includes(reply.status)) throw expected(`Git could not ${args[0]} in the store checkout.`);
  return reply;
}

function readOptional(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) {
      throw expected("Invalid ignore configuration file.");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally { closeSync(fd); }
}

function writeText(path, contents) {
  const stage = join(dirname(path), `.data.dashboard-migrate-${randomUUID()}`);
  const fd = openSync(stage, "wx", 0o600);
  try {
    try { writeFileSync(fd, contents); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(stage, path);
    const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally {
    try { unlinkSync(stage); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function remotes(checkout) {
  const names = git(checkout, ["remote"]).stdout.trim().split("\n").filter(Boolean);
  return names.map((name) => {
    const all = (flags) => git(checkout, ["remote", "get-url", "--all", ...flags, "--", name]).stdout;
    return {
      nameFingerprint: digest(name),
      fetchFingerprint: digest(all([])),
      pushFingerprint: digest(all(["--push"])),
    };
  });
}

function plan(checkout, store) {
  const gitignore = readOptional(join(checkout, ".gitignore"));
  const exclude = readOptional(join(checkout, ".git", "info", "exclude"));
  const remoteReview = remotes(checkout);
  const image = dashboardMigrationImage(store);
  // Include the mode, object ID, and conflict stage of every indexed entry.
  // The same path list does not mean the operator reviewed the same index.
  const index = git(checkout, ["ls-files", "--stage", "-z"]).stdout;
  const tracked = index.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\t") + 1));
  if (tracked.some((path) => runtime.test(path))) {
    throw expected("Local runtime files are already in the Git index. Resolve them and review previous Git history first.");
  }
  if (!image.adopted && tracked.some((path) => path === "data/dashboard" || path.startsWith("data/dashboard/"))) {
    throw expected("The Git index already contains a dashboard path without a matching approval policy.");
  }
  const files = [...image.files].map(([name, value]) => ({
    path: `data/dashboard/${name}`,
    ...(image.adopted || name === "tracking.json" ? {} : { reviewSource: `.data.dashboard/${name}` }),
    fingerprint: digest(value),
  }));
  const approvalToken = digest([checkout, image.epoch, files, remoteReview, gitignore, exclude, index]);
  return { image, gitignore, exclude, index, review: {
    approvalToken, files, remoteReview, tracksFutureCapturedEvidence: true, alreadyApproved: image.adopted,
    reviewRequired: "Review source evidence and every fetch and push destination's access before approving.",
  } };
}

function verifyDurablePaths(checkout, files) {
  for (const path of [".gitignore", "data/epoch", ...futureHistoryPaths, ...files.map((file) => file.path)]) {
    if (git(checkout, ["check-ignore", "--no-index", "--", path], [0, 1]).status === 0) {
      throw expected("A current or future durable store path is ignored by Git. Review the existing rules before retrying.");
    }
  }
}

function installIgnores(checkout, snapshot) {
  const path = join(checkout, ".gitignore");
  if (readOptional(path) !== snapshot.gitignore) throw expected("The root .gitignore changed. Review a fresh plan.");
  verifyDurablePaths(checkout, snapshot.review.files);
  const next = snapshot.gitignore.endsWith(ignoreBlock) ? snapshot.gitignore :
    `${snapshot.gitignore}${snapshot.gitignore && !snapshot.gitignore.endsWith("\n") ? "\n" : ""}${ignoreBlock}`;
  if (next !== snapshot.gitignore) writeText(path, next);
  for (const sample of samples) {
    const result = git(checkout, ["check-ignore", "--no-index", "-v", "--", sample], [0, 1]);
    if (result.status !== 0 || !result.stdout.startsWith(".gitignore:")) {
      throw expected("The root .gitignore does not cover all required runtime paths.");
    }
  }
  verifyDurablePaths(checkout, snapshot.review.files);
  for (const item of readdirSync(checkout, { withFileTypes: true })) {
    if (!item.name.startsWith(".data.")) continue;
    const path = item.isDirectory() ? `${item.name}/` : item.name;
    const result = git(checkout, ["check-ignore", "--no-index", "-v", "--", path], [0, 1]);
    if (/^\.git\/info\/exclude:\d+:\/\.data\.\*\t/m.test(result.stdout)) {
      throw expected("An existing local path is covered only by the legacy exclusion. Add an explicit ignore before retrying.");
    }
  }
}

export function migrateDashboard(checkoutPath, approval) {
  if (!isAbsolute(checkoutPath)) throw expected("Set --checkout to the absolute root of a dedicated Git store checkout.");
  if (["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"].some((key) => process.env[key] !== undefined)) {
    throw expected("Unset Git checkout and index overrides before migration.");
  }
  const checkout = realpathSync(checkoutPath);
  if (git(checkout, ["rev-parse", "--show-toplevel"]).stdout.trim() !== checkout ||
      git(checkout, ["rev-parse", "--absolute-git-dir"]).stdout.trim() !== join(checkout, ".git") ||
      !lstatSync(join(checkout, ".git")).isDirectory() ||
      !lstatSync(join(checkout, ".git", "info")).isDirectory()) {
    throw expected("Migration requires a dedicated Git checkout with its own .git directory.");
  }
  const store = join(checkout, "data");
  if (approval === undefined) return plan(checkout, store).review;
  // Fail stale approvals before creating/acquiring any persistent locks, then
  // recheck under both locks so an overlapping publication cannot enter Git.
  const verify = (snapshot) => {
    if (snapshot.review.approvalToken !== approval) throw expected("Approval is missing or stale. Review a fresh plan.");
  };
  verify(plan(checkout, store));
  const fd = openDashboardLock(store);
  try {
    if (!tryDashboardLock(store, fd)) throw expected("A dashboard producer is active. Quiesce it before migration.");
    return withStoreLockTimeout(store, () => {
      const snapshot = plan(checkout, store);
      verify(snapshot);
      installIgnores(checkout, snapshot);
      if (digest(remotes(checkout)) !== digest(snapshot.review.remoteReview)) {
        throw expected("A remote changed during migration. Review a fresh plan.");
      }
      if (git(checkout, ["ls-files", "--stage", "-z"]).stdout !== snapshot.index) {
        throw expected("The Git index changed during migration. Review a fresh plan.");
      }
      const excludePath = join(checkout, ".git", "info", "exclude");
      if (readOptional(excludePath) !== snapshot.exclude) throw expected("The Git local exclusions changed. Review a fresh plan.");
      installDashboardMigrationImage(store, snapshot.image);
      const exclude = snapshot.exclude.replace(/^\/\.data\.\*(?:\r?\n|$)/gm, "");
      if (exclude !== snapshot.exclude) writeText(excludePath, exclude);
      return { applied: true, files: snapshot.review.files.length };
    }, 3);
  } finally { closeSync(fd); }
}
