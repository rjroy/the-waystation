import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
export const browserSkip = process.env.WICK_DAILY_BROWSER !== "1" &&
  "set WICK_DAILY_BROWSER=1 with the Wick publisher's browser runtime installed";

export async function scratch(t) {
  const root = await mkdtemp("/tmp/opencode/ws-");
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await assert.rejects(access(root), { code: "ENOENT" });
  });
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  const env = {
    HOME: home,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    npm_config_offline: "true",
    npm_config_userconfig: join(root, "empty-user-npmrc"),
    npm_config_globalconfig: join(root, "empty-global-npmrc"),
  };
  for (const key of ["TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) {
    env[key] = join(home, key);
    await mkdir(env[key], { mode: 0o700 });
  }
  return { root, home, env };
}

export function run({ root, env }, command, args, { cwd = root, input, timeout = 30_000 } = {}) {
  const result = spawnSync(command, args, {
    cwd, env, input, timeout, killSignal: "SIGKILL", encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return { status: result.status, stdout: result.stdout, output: result.stdout + result.stderr };
}

export function success(result) {
  assert.equal(result.status, 0, result.output);
  return result.stdout;
}

export async function pack(f) {
  const destination = join(f.root, "pack");
  await mkdir(destination, { mode: 0o700 });
  success(run(f, "npm", ["pack", "--ignore-scripts", "--offline", "--pack-destination", destination], { cwd: repo }));
  const archives = (await readdir(destination, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".tgz"));
  assert.equal(archives.length, 1, `Expected one npm pack archive in ${destination}`);
  const unpacked = join(f.root, "unpacked");
  await mkdir(unpacked, { mode: 0o700 });
  success(run(f, "tar", ["-xzf", join(destination, archives[0].name), "-C", unpacked]));
  return join(unpacked, "package");
}

function mise(home) {
  const installs = join(home, ".local/share/mise/installs");
  return {
    node: join(installs, "node/26.14.0/bin/node"),
    packages: join(installs, "npm-playwright/1.64.1/node_modules"),
  };
}

export async function provisionBrowser(home) {
  const installed = mise(homedir());
  const isolated = mise(home);
  const chromium = "/usr/bin/chromium";
  await access(installed.node, constants.X_OK);
  await access(chromium, constants.X_OK);
  // Copy only the tool payload, not a browser profile or any user config.
  // Relative symlinks in mise's npm layout must remain relative.
  await mkdir(dirname(isolated.node), { recursive: true, mode: 0o700 });
  await copyFile(installed.node, isolated.node, constants.COPYFILE_FICLONE);
  await cp(installed.packages, isolated.packages, { recursive: true, verbatimSymlinks: true });
  return { ...isolated, chromium, cli: join(isolated.packages, "playwright/cli.js") };
}
