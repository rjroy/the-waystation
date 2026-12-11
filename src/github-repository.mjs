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

function knownLegacyWarning(stderr) {
  return ["remotes", "branches"].some((kind) => stderr ===
    `warning: reading remote from "${kind}/origin", which is nominated for removal.\n\n` +
    'If you still use the "remotes/" directory it is recommended to\n' +
    "migrate to config-based remotes:\n\n" +
    "\tgit remote rename origin origin\n\n" +
    "If you cannot, please let us know why you still need to use it by\n" +
    "sending an e-mail to <git@vger.kernel.org>.\n");
}

function readOrigin(directory, gitDirectory, { cleanEnv = false, strict = false } = {}) {
  if (typeof directory !== "string" || !isAbsolute(directory) || directory.includes("\0")) return null;
  const source = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  if (!cleanEnv && Object.keys(source).some((key) => key === "GIT_CONFIG" || key === "GIT_CONFIG_PARAMETERS" ||
      key === "GIT_CONFIG_COUNT" || /^GIT_CONFIG_(?:KEY|VALUE)_/.test(key))) return null;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  if (!cleanEnv) {
    for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]) {
      if (source[key] !== undefined) env[key] = source[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  if (strict) {
    env.LC_ALL = "C";
    env.LANG = "C";
    env.LANGUAGE = "C";
    const valid = spawnSync("git", [gitDirectory ? "--git-dir" : "-C", directory, "rev-parse", "--is-bare-repository"], {
      env, encoding: "utf8", timeout: 1500, maxBuffer: 4096, windowsHide: true,
    });
    if (valid.error || valid.signal || valid.status !== 0 || valid.stderr || !/^(?:true|false)\n$/.test(valid.stdout)) {
      throw new Error("Cannot verify legacy project Git directory");
    }
  }
  // This expands Git config includes and URL rewrites without contacting a remote.
  const result = spawnSync("git", [gitDirectory ? "--git-dir" : "-C", directory, "remote", "get-url", "--all", "origin"], {
    env, encoding: "utf8", timeout: 1500, maxBuffer: 4096, windowsHide: true,
  });
  if (strict && !result.error && !result.signal && result.status === 2 && !result.stdout &&
      result.stderr === "error: No such remote 'origin'\n") return null;
  if (strict && result.stderr && !(result.status === 0 && knownLegacyWarning(result.stderr))) {
    throw new Error("Cannot verify legacy project Git origin");
  }
  if (result.error || result.signal || result.status !== 0 || !/^[^\r\n]+\n$/.test(result.stdout)) {
    if (strict) throw new Error("Cannot verify legacy project Git origin");
    return null;
  }
  return canonicalGitHubRepository(result.stdout.slice(0, -1));
}

export const repositoryForLocation = (directory) => readOrigin(directory, false);
export const repositoryForGitDirectory = (directory, options) => readOrigin(directory, true, options);
