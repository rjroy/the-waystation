import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

export function installPackedHostPlugin({ directory, project, stage, name, env }) {
  assert.match(name, /^[a-z0-9][a-z0-9._-]*$/);
  const run = (executable, args, cwd) => execFileSync(executable, args, {
    cwd, env: { ...env, PWD: cwd }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000,
  });
  const dependencies = realpathSync(join(root, "node_modules"));
  assert.ok(lstatSync(join(dependencies, "@opencode", "plugin", "package.json")).isFile(),
    "install the checkout's locked dependencies before running native host fixtures");
  const [packed] = JSON.parse(run("npm", ["pack", "--offline", "--ignore-scripts", "--json",
    "--pack-destination", directory], stage));
  assert.ok(packed && basename(packed.filename) === packed.filename && packed.filename.endsWith(".tgz"));
  // Install the archive itself, not the checkout. The scratch ancestor exposes
  // only the checkout's already installed dependency tree to the package and
  // fixture observer, so this path does not need an npm registry or cache.
  const installed = join(project, "node_modules", name);
  mkdirSync(installed, { recursive: true });
  run("tar", ["-xzf", join(directory, packed.filename), "--strip-components=1", "-C", installed], directory);
  symlinkSync(dependencies, join(directory, "node_modules"), "dir");
  return installed;
}
