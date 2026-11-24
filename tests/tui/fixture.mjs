import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const helpers = dirname(fileURLToPath(import.meta.url));
const root = resolve(helpers, "../..");
const defaultBinary = "/tmp/opencode/2.4.0-cli/node_modules/@opencode/cli-linux-x64/bin/opencode";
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
      assert.ok(["src", "bin", "dist"].includes(parts[0]) && parts.every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)),
        `unsafe or unsupported package files entry: ${entry}`);
      let current = root;
      for (const part of parts) {
        current = join(current, part);
        assert.ok(!lstatSync(current).isSymbolicLink(), `unsafe package parent: ${current}`);
      }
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

function gitFixtures(fixture, env) {
  const git = (...args) => command("git", args, fixture, env);
  for (const project of ["alpha", "beta", "empty"]) {
    git("init", "-q", join(fixture, project));
    git("-C", join(fixture, project), "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
      "commit", "-q", "--allow-empty", "-m", "Fixture start");
  }
  git("-C", join(fixture, "alpha"), "worktree", "add", "-q", "-b", "linked", join(fixture, "alpha-linked"));
}

function seedStore(fixture, installed, env, dependencies) {
  const cli = join(installed, "bin", "projman.mjs");
  const projman = (...args) => sandbox(fixture, env, [
    "--ro-bind", dependencies, join(fixture, "node_modules"),
    "--", "/usr/bin/node", cli, ...args,
  ]);
  projman("init");
  for (const project of ["alpha", "beta", "empty"]) {
    projman("register", project, join(fixture, project));
  }
  const rows = [
    // IDs do not sort in priority order. Two priorities tie and an unset priority sorts last.
    { id: "alpha-090", priority: "P1", name: "First tied task" },
    { id: "alpha-080", priority: "P1", name: "Earlier tied task" },
    { id: "alpha-060", priority: "P2", name: "Second priority" },
    { id: "alpha-040", priority: "P3", name: "Third priority" },
    { id: "alpha-020", priority: "P4", name: "Fourth priority" },
    { id: "alpha-010", name: "No priority" },
    { id: "alpha-100", status: "in-progress", priority: "P3", name: "Paused task", blocked_by: ["beta-101"] },
    { id: "alpha-110", status: "in-progress", priority: "P2", name: "Ongoing task" },
    { id: "alpha-120", priority: "P1", name: "Waiting task", blocked_by: ["beta-101"] },
    { id: "alpha-130", status: "closed", priority: "P1", name: "Finished task" },
    { id: "beta-101", priority: "P2", name: "Remote blocker" },
    { id: "beta-110", status: "in-progress", priority: "P1", name: "Beta task" },
  ];
  const issues = join(env.PROJMAN_STORE, "issues");
  mkdirSync(issues);
  for (const row of rows) {
    const frontmatter = { project: row.id.split("-")[0], status: "open", ...row };
    const fields = Object.entries(frontmatter).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
    writeFileSync(join(issues, `${row.id}.md`), `---\n${fields}\n---\n\nNotes for ${row.id}.\n`);
  }
  writeFileSync(join(env.PROJMAN_STORE, "issued-ids.md"), `# Issued IDs\n${rows.map((row) => `- ${row.id}\n`).join("")}`);
}

export function runFixture(t, mode) {
  const fixture = mkdtempSync("/tmp/opencode/projman-tui-");
  if (process.env.OPENCODE_TUI_KEEP_FIXTURE === "1") t.diagnostic(`TUI fixture and screen captures: ${fixture}`);
  else t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const binary = realpathSync(process.env.OPENCODE_HOST_BIN ?? defaultBinary);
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
    PROJMAN_STORE: join(fixture, "store"),
  };
  gitFixtures(fixture, env);
  const installed = packPlugin(fixture, env, mode === "probe");
  const dependencies = realpathSync(join(root, "node_modules"));
  if (mode !== "probe") {
    // Node's ESM resolver needs a fixture-local ancestor for the checkout's
    // installed dependency tree. Expose it read-only in the host sandbox.
    seedStore(fixture, installed, env, dependencies);
  }
  writeFileSync(env.OPENCODE_CONFIG, JSON.stringify({ plugins: [installed] }));
  const version = command(binary, ["--version"], fixture, env).trim();
  assert.match(version, /^opencode v2\.4\.[01]$/);
  t.diagnostic(version);
  const output = sandbox(fixture, env, [
    "--ro-bind", binary, binary,
    "--ro-bind", dependencies, join(fixture, "node_modules"),
    "--ro-bind", helpers, "/tui",
    "--", "/usr/bin/python3", "-B", "-u", "/tui/terminal.py", fixture, binary, mode,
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
