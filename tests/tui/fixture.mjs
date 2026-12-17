import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHostBin } from "../host-bin.mjs";
import { gitSpec } from "../git-spec.mjs";

const helpers = dirname(fileURLToPath(import.meta.url));
const root = resolve(helpers, "../..");
const extensions = new Set([".cjs", ".js", ".json", ".md", ".mjs", ".ts", ".tsx"]);

function command(executable, args, cwd, env, timeout = 20_000) {
  const result = spawnSync(executable, args, { cwd, env, encoding: "utf8", timeout });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function stageTree(source, dest) {
  const stat = lstatSync(source);
  assert.ok(!stat.isSymbolicLink(), `package source cannot be a symlink: ${source}`);
  if (stat.isDirectory()) {
    mkdirSync(dest, { recursive: true });
    for (const name of readdirSync(source)) {
      assert.ok(!name.startsWith(".") && name !== "node_modules", `unsafe package entry: ${name}`);
      stageTree(join(source, name), join(dest, name));
    }
  } else {
    assert.ok(stat.isFile() && extensions.has(extname(source)), `unsafe package file: ${source}`);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(source, dest);
  }
}

function packPlugin(fixture, env, probe) {
  const stage = join(fixture, "stage");
  const manifestPath = join(probe ? join(helpers, "probe") : root, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.match(manifest.name, /^[a-z0-9-]+$/);
  mkdirSync(stage);
  if (probe) {
    for (const name of ["rpc.mjs", "server.mjs", "tui.tsx"]) stageTree(join(helpers, "probe", name), join(stage, name));
    manifest.version = "0.0.0";
  } else {
    assert.ok(Array.isArray(manifest.files) && manifest.files.length, "declare a public package files allowlist");
    for (const entry of manifest.files) {
      const parts = entry.split("/");
      const markdownDoc = parts[0] === "docs" && parts.length === 2 && extname(entry) === ".md";
      const fileOnly = markdownDoc || entry === "scripts/waystation-nightly.mjs";
      assert.ok((["src", "bin", "dist"].includes(parts[0]) || fileOnly) &&
        parts.every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)),
        `unsafe or unsupported package files entry: ${entry}`);
      let current = root;
      for (const part of parts) {
        current = join(current, part);
        assert.ok(!lstatSync(current).isSymbolicLink(), `unsafe package parent: ${current}`);
      }
      if (fileOnly) assert.ok(lstatSync(current).isFile(), `expected a package file: ${entry}`);
      stageTree(current, join(stage, entry));
    }
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest));
  const [packed] = JSON.parse(command("npm", ["pack", "--json", "--offline", "--ignore-scripts", "--pack-destination", fixture], stage, env));
  const installed = join(fixture, "installed", "node_modules", manifest.name);
  mkdirSync(installed, { recursive: true });
  command("tar", ["-xzf", join(fixture, packed.filename), "--strip-components=1", "-C", installed], fixture, env);
  return installed;
}

function installFromGit(fixture, env, tag) {
  const source = gitSpec(tag);
  assert.ok(source, `git tag ${tag ?? "(default)"} is not present in the checkout`);
  const prefix = join(fixture, "git-install");
  mkdirSync(prefix, { recursive: true });
  command("npm", ["install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", source.spec], fixture, env, 120_000);
  return join(prefix, "node_modules", source.name);
}

function gitFixtures(fixture, env) {
  const git = (...args) => command("git", args, fixture, env);
  for (const project of ["alpha", "beta", "empty", "unlinked"]) {
    git("init", "-q", join(fixture, project));
    git("-C", join(fixture, project), "remote", "add", "origin", `git@github.com:fixture/${project}.git`);
    git("-C", join(fixture, project), "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
      "commit", "-q", "--allow-empty", "-m", "Fixture start");
  }
  git("-C", join(fixture, "alpha"), "worktree", "add", "-q", "-b", "linked", join(fixture, "alpha-linked"));
}

function seedStore(fixture, installed, env, dependencies, alphaName) {
  const cli = join(installed, "bin", "waystation.mjs");
  const waystation = (...args) => sandbox(fixture, env, [
    "--ro-bind", dependencies, join(fixture, "node_modules"),
    "--", "/usr/bin/node", cli, ...args,
  ]);
  waystation("init");
  waystation("register", "alpha", join(fixture, "alpha"), ...(alphaName ? ["--name", alphaName] : []));
  for (const project of ["beta", "empty"]) {
    waystation("register", project, join(fixture, project));
  }
  sandbox(fixture, env, [
    "--ro-bind", dependencies, join(fixture, "node_modules"),
    "--ro-bind", helpers, "/tui",
    "--", "/usr/bin/node", "/tui/store-fixture.mjs", installed, "seed",
  ]);
}

export function runFixture(t, mode, { target = "installed", source = "pack", tag } = {}) {
  const fixture = mkdtempSync("/tmp/opencode/waystation-tui-");
  if (process.env.OPENCODE_TUI_KEEP_FIXTURE === "1") t.diagnostic(`TUI fixture and screen captures: ${fixture}`);
  else t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const binary = realpathSync(resolveHostBin());
  assert.ok(isAbsolute(binary));
  for (const name of ["home", "config", "cache", "data", "state", "runtime", "tmp", "node_modules"]) mkdirSync(join(fixture, name));
  const env = {
    HOME: join(fixture, "home"), XDG_CONFIG_HOME: join(fixture, "config"),
    XDG_CACHE_HOME: join(fixture, "cache"), XDG_DATA_HOME: join(fixture, "data"),
    XDG_STATE_HOME: join(fixture, "state"), XDG_RUNTIME_DIR: join(fixture, "runtime"),
    XDG_CONFIG_DIRS: join(fixture, "config"), XDG_DATA_DIRS: join(fixture, "data"),
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LC_ALL: "C.UTF-8", SHELL: "/bin/sh", TERM: "xterm-256color",
    TMPDIR: join(fixture, "tmp"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    npm_config_userconfig: "/dev/null", npm_config_globalconfig: join(fixture, "empty-global-npmrc"),
    npm_config_cache: join(fixture, "npm-cache"),
    OPENCODE_CONFIG: join(fixture, "config", "opencode.json"), OPENCODE_DB: join(fixture, "data", "opencode.db"),
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_PASSWORD: "disposable-tui-fixture",
    WAYSTATION_STORE: join(fixture, "store"),
    OPENSSL_CONF: join(fixture, "openssl.cnf"),
  };
  writeFileSync(env.OPENSSL_CONF, "[req]\ndistinguished_name = dn\n[dn]\n");
  gitFixtures(fixture, env);
  const installed = mode === "probe" || source === "pack"
    ? packPlugin(fixture, env, mode === "probe")
    : installFromGit(fixture, env, tag);
  // Release installs exercise a stable ID label; current source exercises display names.
  const alphaName = mode === "work" && source === "pack" ? "Platform Team" : undefined;
  const dependencies = realpathSync(join(root, "node_modules"));
  if (mode !== "probe") {
    // Node's ESM resolver needs a fixture-local ancestor for the checkout's
    // installed dependency tree. Expose it read-only in the host sandbox.
    seedStore(fixture, installed, env, dependencies, alphaName);
  }
  // The checkout form lets OpenCode resolve the plugin straight from the
  // local working tree. The probe keeps its stub because terminal.py loads it
  // from `installed` regardless of the configured plugin.
  const checkout = mode !== "probe" && target === "checkout";
  const repo = join(fixture, "repo");
  if (checkout) mkdirSync(repo);
  const pluginTarget = checkout ? repo : installed;
  writeFileSync(env.OPENCODE_CONFIG, JSON.stringify({ plugins: [pluginTarget] }));
  const version = command(binary, ["--version"], fixture, env).trim();
  assert.match(version, /^opencode v\d+\.\d+\.\d+/);
  t.diagnostic(version);
  const output = sandbox(fixture, env, [
    "--ro-bind", binary, binary,
    ...(checkout ? ["--ro-bind", root, repo] : []),
    "--ro-bind", dependencies, join(fixture, "node_modules"),
    "--ro-bind", helpers, "/tui",
    "--ro-bind", join(root, "tests", "https-fixture.mjs"), "/https-fixture.mjs",
    "--", "/usr/bin/python3", "-B", "-u", "/tui/terminal.py", fixture, binary, mode, installed, alphaName ?? "alpha",
  ], 100_000);
  if (output.trim()) t.diagnostic(output.trim());
}

function sandbox(fixture, env, args, timeout) {
  return command("/usr/bin/bwrap", [
    "--unshare-all", "--new-session", "--die-with-parent",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--dir", "/tmp", "--dir", "/run",
    "--bind", fixture, fixture, "--chdir", join(fixture, "alpha"), "--clearenv",
    ...Object.entries({ ...env, PATH: "/usr/bin:/bin" }).flatMap(([key, value]) => ["--setenv", key, value]),
    ...args,
  ], fixture, env, timeout);
}
