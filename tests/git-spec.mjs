import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Repository checkout that npm clones when installing a git spec.
export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function git(...args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8" });
}

function latestTag() {
  const listed = git("tag", "--list", "v[0-9]*", "--sort=-v:refname");
  if (listed.status !== 0) return null;
  return listed.stdout.split("\n").map((line) => line.trim()).find(Boolean) ?? null;
}

// PROJMAN_GIT_TAG wins. Otherwise use the newest release tag in the checkout,
// falling back to v1.1.0 so the suite skips (not fails) until that release
// lands.
export function gitTag() {
  return process.env.PROJMAN_GIT_TAG ?? latestTag() ?? "v2.0.0";
}

// Resolve a tag to a commit, or null when the checkout is not a repository or
// the tag has not landed yet. The git-spec tests skip rather than fail then.
export function gitSpec(tag = gitTag()) {
  const resolved = git("rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`);
  if (resolved.status !== 0) return null;
  const shown = git("show", `${tag}:package.json`);
  if (shown.status !== 0) return null;
  const manifest = JSON.parse(shown.stdout);
  return { tag, commit: resolved.stdout.trim(), name: manifest.name, spec: `git+file://${root}#${tag}` };
}
