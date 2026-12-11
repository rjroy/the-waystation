import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

export function canonicalGitHubRepository(value) {
  if (typeof value !== "string" || value.length > 512) return null;
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9](?:[a-z0-9-]{0,38}))\/([a-z0-9._-]+?)(?:\.git)?$/i.exec(value);
  if (!match || match[2] === "." || match[2] === "..") return null;
  const identity = `github.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}`;
  return isCanonicalGitHubRepository(identity) ? identity : null;
}

export function isCanonicalGitHubRepository(value) {
  return typeof value === "string" && /^github\.com\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]+$/.test(value) &&
    !value.endsWith("/.") && !value.endsWith("/..") && !value.endsWith(".git");
}

function readOrigin(directory, gitDirectory) {
  if (typeof directory !== "string" || !isAbsolute(directory) || directory.includes("\0")) return null;
  const source = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  if (Object.keys(source).some((key) => key === "GIT_CONFIG" || key === "GIT_CONFIG_PARAMETERS" ||
      key === "GIT_CONFIG_COUNT" || /^GIT_CONFIG_(?:KEY|VALUE)_/.test(key))) return null;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  // This expands Git config includes and URL rewrites without contacting a remote.
  const result = spawnSync("git", [gitDirectory ? "--git-dir" : "-C", directory, "remote", "get-url", "--all", "origin"], {
    env, encoding: "utf8", timeout: 1500, maxBuffer: 4096, windowsHide: true,
  });
  if (result.error || result.status !== 0 || !/^[^\r\n]+\n$/.test(result.stdout)) return null;
  return canonicalGitHubRepository(result.stdout.slice(0, -1));
}

export const repositoryForLocation = (directory) => readOrigin(directory, false);
export const repositoryForGitDirectory = (directory) => readOrigin(directory, true);
