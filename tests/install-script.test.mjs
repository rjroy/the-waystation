import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const repo = fileURLToPath(new URL("../", import.meta.url));
const installer = join(repo, "scripts/install.sh");
const node = process.execPath;
const url = "https://waystation.example.ts.net";
const herdrMods = ["waystation-activity", "waystation-chrome", "waystation-creations", "wick-dashboard"];
const miseNode = "node/26.14.0/bin/node";
const misePlaywright = "npm-playwright/1.64.1/node_modules/playwright";

// Every path lives under a private per-run directory. Nothing here touches
// the real home directory, a real systemd user manager, or the network.
function fixture(t, { runtimeInstalled = true, playwrightCoreInstalled = true } = {}) {
  const directory = mkdtempSync(join("/tmp/opencode", "waystation-install-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, "home");
  const configHome = join(home, ".config");
  const release = join(directory, "release");
  const bin = join(directory, "bin");
  const paths = {
    directory, home, configHome, release, bin,
    cacheHome: join(directory, "cache"),
    dataHome: join(directory, "data"),
    runtimeDir: join(directory, "runtime"),
    stateHome: join(directory, "xdg-state"),
    root: join(directory, "root"),
    clientRoot: join(home, ".local/lib/waystation-client"),
    store: join(directory, "store"),
    cli: join(home, ".local/bin/waystation"),
    opencode: join(configHome, "opencode/opencode.json"),
    opencodeJsonc: join(configHome, "opencode/opencode.jsonc"),
    herdr: join(configHome, "herdr-app"),
    unitDir: join(configHome, "systemd/user"),
    state: join(directory, "state"),
    systemctlLog: join(directory, "systemctl.log"),
    wickSetupLog: join(directory, "wick-setup.log"),
    wickRuntimeLog: join(directory, "wick-runtime.log"),
    codexLogin: join(directory, "codex-chatgpt"),
  };
  for (const path of [paths.configHome, paths.cacheHome, paths.dataHome, paths.runtimeDir, paths.stateHome, paths.bin]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  // Fake the user manager; only the opt-in test socket can satisfy the daemon
  // probe. No fixture launches a daemon, timer, or editor job.
  writeFileSync(join(paths.bin, "systemctl"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${paths.systemctlLog}"
case "$*" in
  *"show"*"wick-daily.service"*|*"wick-daily.service"*"show"*)
    for property in ActiveState Job; do
      if [[ "$*" == *"-p"* || "$*" == *"--property"* ]]; then
        [[ "$*" == *"$property"* ]] || continue
      fi
      case "$property" in
        ActiveState) value="\${TEST_WICK_STATE:-inactive}" ;;
        Job) value="\${TEST_WICK_JOB:-}" ;;
      esac
      if [[ "$*" == *"--value"* ]]; then printf '%s\\n' "$value"
      else printf '%s=%s\\n' "$property" "$value"; fi
    done ;;
  *"is-active"*"wick-daily.service"*) [ "\${TEST_WICK_STATE:-inactive}" = active ] ;;
  *"list-jobs"*) if [ -n "\${TEST_WICK_JOB:-}" ]; then
    printf '%s\\n' "$TEST_WICK_JOB wick-daily.service start waiting"
    fi ;;
  *"show"*"waystation-service.service"*|*"waystation-service.service"*"show"*)
    value=not-found
    [ ! -e "${paths.unitDir}/waystation-service.service" ] || value=loaded
    if [[ "$*" == *"--value"* ]]; then printf '%s\\n' "$value"
    else printf 'LoadState=%s\\n' "$value"; fi ;;
  *"stop"*"waystation-service.service"*|*"waystation-service.service"*"stop"*)
    if [ "\${TEST_WICK_STOP_RACE:-}" = 1 ]; then
      if [ ! -e "${paths.unitDir}/waystation-service.service" ]; then
        printf '%s\\n' 'Unit waystation-service.service not loaded.' >&2
        exit 5
      fi
      # The conflicting Wick job only arrives at stop, after the clear check.
      if [[ " $* " == *" --job-mode=fail "* ]]; then
        printf '%s\\n' 'Transaction is destructive (wick-daily.service has a queued start job).' >&2
        exit 1
      fi
    fi
    rm -f -- "${paths.directory}/service-active" ;;
  *"start waystation-service.service"*) [ -S "${paths.runtimeDir}/waystation/service.sock" ] || exit 1
    touch "${paths.directory}/service-active" ;;
  *"is-active"*"waystation-service.service"*) [ -f "${paths.directory}/service-active" ] ;;
  *"enable --now wick-daily.timer"*) touch "${paths.directory}/timer-enabled" ;;
  *"is-enabled"*"wick-daily.timer"*) [ -f "${paths.directory}/timer-enabled" ] ;;
  *"is-active"*"wick-daily.timer"*) [ "\${TEST_TIMER_INACTIVE:-}" != 1 ] && [ -f "${paths.directory}/timer-enabled" ] ;;
  *"is-active"*) exit 1 ;;
  *) exit 0 ;;
esac
`, { mode: 0o700 });
  fakeWickRuntime(paths, { runtimeInstalled, playwrightCoreInstalled });
  // Only the JSONC parser runs during installation. Archive smoke covers the real payload.
  const app = join(release, "app");
  mkdirSync(join(app, "bin"), { recursive: true, mode: 0o700 });
  mkdirSync(join(app, "node_modules"), { mode: 0o700 });
  mkdirSync(join(release, "herdr/layouts"), { recursive: true, mode: 0o700 });
  writeFileSync(join(app, "package.json"), JSON.stringify({
    name: "the-waystation",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./src/server.mjs", "./tui": "./src/tui.tsx" },
  }));
  mkdirSync(join(app, "src"), { mode: 0o700 });
  for (const name of ["server.mjs", "tui.tsx", "service-client.mjs"]) {
    writeFileSync(join(app, "src", name), "export {};\n");
  }
  cpSync(join(repo, "node_modules/jsonc-parser"), join(app, "node_modules/jsonc-parser"), {
    recursive: true, dereference: true,
  });
  for (const name of ["waystation-service", "waystation", "waystation-herdr", "waystation-migrate"]) {
    writeFileSync(join(app, `bin/${name}.mjs`), "#!/usr/bin/env node\n", { mode: 0o755 });
  }
  writeFileSync(join(release, "herdr/layouts/waystation.json"), layoutFixture(), { mode: 0o600 });
  for (const mod of herdrMods) {
    cpSync(join(repo, "herdr/mods", mod), join(release, "herdr/mods", mod), { recursive: true });
  }
  addWickPayload(paths);
  return paths;
}

// A Herdr layout with the `spaces` block the installer writes routing into.
function layoutFixture() {
  return JSON.stringify({
    id: "root",
    type: "row",
    children: [{
      id: "sidebar-lists",
      type: "column",
      children: [{
        id: "spaces",
        type: "block",
        content: { mod: "waystation-creations", props: { part: "spaces" } },
      }],
    }],
  }, null, 2) + "\n";
}

function run(paths, args, { env = {} } = {}) {
  const result = spawnSync("bash", [installer, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: `${paths.bin}:/usr/bin:/bin`,
      HOME: paths.home,
      TMPDIR: paths.directory,
      XDG_CONFIG_HOME: paths.configHome,
      XDG_CACHE_HOME: paths.cacheHome,
      XDG_DATA_HOME: paths.dataHome,
      XDG_RUNTIME_DIR: paths.runtimeDir,
      XDG_STATE_HOME: paths.stateHome,
      WAYSTATION_STATE: paths.state,
      ...env,
    },
    timeout: 30_000,
  });
  return result;
}

function install(paths, args = [], { withUrl = true, env = {} } = {}) {
  return run(paths, [
    "--root", paths.root,
    "--store", paths.store,
    "--cli", paths.cli,
    "--opencode", paths.opencode,
    "--herdr", paths.herdr,
    "--unit-dir", paths.unitDir,
    "--node", node,
    ...args,
  ], { env: { ...(withUrl ? { WAYSTATION_URL: url } : {}), ...env } });
}

function installRelease(paths, args = [], options = {}) {
  return install(paths, ["--release", paths.release, "--no-start", ...args], options);
}

function writeConfig(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
}

function readConfig(path) {
  const text = readFileSync(path, "utf8");
  const errors = [];
  const config = parse(text, errors, { allowTrailingComma: true });
  assert.deepEqual(errors, [], text);
  return config;
}

function assertAbsent(...paths) {
  for (const path of paths) {
    assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `${path} must not exist`);
  }
}

function layoutProps(paths) {
  const layout = JSON.parse(readFileSync(join(paths.herdr, "layouts/waystation.json"), "utf8"));
  const find = (node) => {
    if (!node || typeof node !== "object") return undefined;
    if (node.content?.props?.part === "spaces") return node.content.props;
    for (const value of Object.values(node)) {
      const found = find(value);
      if (found) return found;
    }
    return undefined;
  };
  return find(layout);
}

function plugin(root, origin = url, options = {}) {
  return { package: join(root, "release/app"), options: { serviceUrl: origin, ...options } };
}

function assertHerdr(paths, root, origin = url, command = node) {
  assert.deepEqual(layoutProps(paths).waystationService, {
    command,
    args: [join(root, "release/app/bin/waystation-herdr.mjs")],
    url: origin,
  });
  assert.ok(lstatSync(join(root, "release/app/bin/waystation-herdr.mjs")).isFile());
  for (const mod of herdrMods) {
    for (const file of ["mod.json", "main.js"]) {
      const relative = join("mods", mod, file);
      assert.deepEqual(readFileSync(join(paths.herdr, relative)), readFileSync(join(paths.release, "herdr", relative)), relative);
    }
  }
}

function assertNoServiceChanges(paths) {
  assertAbsent(
    paths.cli, paths.unitDir, paths.store, paths.state, paths.systemctlLog,
    join(paths.home, ".local/lib/waystation-service"),
    join(paths.home, ".local/share/waystation"), join(paths.home, ".local/state/waystation"),
    join(paths.dataHome, "waystation"), join(paths.stateHome, "waystation"),
    join(paths.herdr, "mods/wick-reader"), ...wickDirs(paths),
  );
}

test("a clean install writes the service, CLI link, and both clients for the same origin", (t) => {
  const paths = fixture(t);
  const result = installRelease(paths, ["--url", url], { withUrl: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(paths.cli), join(paths.root, "release/app/bin/waystation.mjs"));
  const unit = readFileSync(join(paths.unitDir, "waystation-service.service"), "utf8");
  assert.ok(unit.includes(join(paths.root, "release/app/bin/waystation-service.mjs")), unit);
  assert.ok(unit.includes(`WAYSTATION_STORE=${paths.store}`), unit);
  assert.ok(unit.includes("WAYSTATION_INGRESS=local"), unit);
  assert.ok(lstatSync(join(paths.root, "release/app/bin/waystation.mjs")), "release must be installed");
  assert.deepEqual(readConfig(paths.opencode).plugins, [plugin(paths.root)]);
  assertHerdr(paths, paths.root);
});

test("the installer refuses to run without a release and reports bad usage", (t) => {
  const paths = fixture(t);
  const result = run(paths, ["--url", url]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /--release or --build is required/);
});

test("the installer rejects a release directory without an app tree", (t) => {
  const paths = fixture(t);
  rmSync(join(paths.release, "app"), { recursive: true, force: true });
  const result = installRelease(paths);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /has no app\//);
});

test("the installer keeps a configured project pin across an upgrade", (t) => {
  const paths = fixture(t);
  const first = installRelease(paths);
  assert.equal(first.status, 0, first.stderr);
  const layoutPath = join(paths.herdr, "layouts/waystation.json");
  const layout = JSON.parse(readFileSync(layoutPath, "utf8"));
  layout.children[0].children[0].content.props.waystationService.project = "orchard";
  writeFileSync(layoutPath, JSON.stringify(layout, null, 2) + "\n", { mode: 0o600 });

  const second = installRelease(paths);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(layoutProps(paths).waystationService.project, "orchard");
});

test("both modes require a trusted HTTPS origin before changing the installation", (t) => {
  const paths = fixture(t);
  for (const invoke of [
    (args) => installRelease(paths, args, { withUrl: false }),
    (args) => run(paths, ["--clients-only", "--release", paths.release, "--node", node, ...args]),
  ]) {
    const missing = invoke([]);
    assert.notEqual(missing.status, 0, missing.stdout);
    assert.match(missing.stderr, /--url|WAYSTATION_URL/);
    for (const invalid of [
      "http://waystation.example.ts.net", `${url}/api`, "https://me@waystation.example.ts.net",
      `${url}.`, `${url}:0`, "https://bad_label.example.net",
    ]) {
      const result = invoke(["--url", invalid]);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /HTTPS origin/i);
    }
    assertAbsent(paths.root, paths.clientRoot, paths.opencode, paths.opencodeJsonc, paths.herdr);
    assertNoServiceChanges(paths);
  }
});

test("the installer finds existing XDG OpenCode JSONC and upgrades its legacy path entry in place", (t) => {
  const paths = fixture(t);
  const xdg = join(paths.directory, "xdg-config");
  const config = join(xdg, "opencode/opencode.jsonc");
  writeConfig(config, `{
  // profile theme
  "theme": "dark",
  "plugins": [
    "unrelated-plugin@2", // keep it first
    {
      "package": "/previous/install/waystation-service/app",
      "options": {
        // pin this client to Orchard
        "project": "orchard",
        "serviceUrl": "https://previous.example.ts.net",
        "serviceSocket": "/old/service.sock",
        "store": "/old/store",
      },
    },
  ],
}
`);
  const result = run(paths, [
    "--release", paths.release, "--root", paths.root, "--node", node, "--no-start",
  ], { env: { XDG_CONFIG_HOME: xdg, WAYSTATION_URL: url } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readConfig(config), {
    theme: "dark",
    plugins: ["unrelated-plugin@2", plugin(paths.root, url, { project: "orchard" })],
  });
  const text = readFileSync(config, "utf8");
  for (const comment of [/\/\/ profile theme/, /\/\/ keep it first/, /\/\/ pin this client to Orchard/]) {
    assert.match(text, comment);
  }
  assertAbsent(paths.opencode, paths.opencodeJsonc, join(dirname(config), "opencode.json"));
});

test("changing an unrecorded custom client root migrates the OpenCode plugin by package identity", (t) => {
  const paths = fixture(t);
  const oldRoot = join(paths.directory, "ws-a");
  const newRoot = join(paths.directory, "ws-b");
  const installClients = (root, origin) => run(paths, [
    "--clients-only", "--release", paths.release, "--root", root, "--url", origin, "--node", node,
  ]);
  const first = installClients(oldRoot, url);
  assert.equal(first.status, 0, first.stderr);
  const [installed] = readConfig(paths.opencode).plugins;
  assert.deepEqual(installed, plugin(oldRoot));

  const oldReleaseMarker = join(oldRoot, "release/old-release-marker");
  writeFileSync(oldReleaseMarker, "ws-a\n");
  const other = { package: join(paths.directory, "another/release/app"), options: { enabled: true } };
  writeConfig(join(other.package, "package.json"), JSON.stringify({ name: "unrelated-plugin" }));
  installed.options.project = "orchard";
  writeConfig(paths.opencode, JSON.stringify({ plugins: [other, installed] }));

  const nextOrigin = "https://new.example.ts.net";
  const second = installClients(newRoot, nextOrigin);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(readConfig(paths.opencode).plugins, [other, plugin(newRoot, nextOrigin, { project: "orchard" })]);
  assert.equal(readFileSync(oldReleaseMarker, "utf8"), "ws-a\n");
  assertNoServiceChanges(paths);
});

test("a full install migrates the recorded OpenCode entry when the old custom release is gone", (t) => {
  const paths = fixture(t);
  const oldRoot = join(paths.directory, "ws-a");
  const newRoot = join(paths.directory, "ws-b");
  const first = installRelease({ ...paths, root: oldRoot });
  assert.equal(first.status, 0, first.stderr);
  const [installed] = readConfig(paths.opencode).plugins;
  assert.deepEqual(installed, plugin(oldRoot));
  const options = { project: "orchard", customSetting: true };
  Object.assign(installed.options, options);
  writeConfig(paths.opencode, JSON.stringify({ plugins: [installed] }));

  // Remove only the old payload; keep the service profile and its record.
  const oldRelease = join(oldRoot, "release");
  rmSync(oldRelease, { recursive: true });
  const nextOrigin = "https://new.example.ts.net";
  const second = installRelease({ ...paths, root: newRoot }, ["--url", nextOrigin]);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(readConfig(paths.opencode).plugins, [plugin(newRoot, nextOrigin, options)]);
  assertAbsent(oldRelease);
});

for (const entry of ["github:rjroy/the-waystation#v1.2.0", "the-waystation@1.2.0"]) {
  test(`the installer migrates the OpenCode plugin string ${entry} without replacing other entries`, (t) => {
    const paths = fixture(t);
    const other = { package: "unrelated-plugin", options: { enabled: true } };
    writeConfig(paths.opencode, JSON.stringify({ plugins: [entry, other] }));
    const result = installRelease(paths);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readConfig(paths.opencode).plugins, [plugin(paths.root), other]);
  });
}

test("the installer adds a plugin list to an existing OpenCode config without changing unrelated settings", (t) => {
  const paths = fixture(t);
  writeConfig(paths.opencode, '{\n  // a comment\n  "theme": "dark",\n}\n');
  const result = installRelease(paths);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readConfig(paths.opencode), { theme: "dark", plugins: [plugin(paths.root)] });
  assert.match(readFileSync(paths.opencode, "utf8"), /\/\/ a comment/);
});

for (const [label, text] of [
  ["malformed JSONC", '{ "plugins": ['],
  ["duplicate Waystation entries", '{"plugins":["the-waystation@1.2.0", "github:rjroy/the-waystation#v1.2.0"]}'],
]) {
  test(`the installer rejects ${label} without overwriting the OpenCode config`, (t) => {
    const paths = fixture(t);
    writeConfig(paths.opencode, text);
    const result = installRelease(paths);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /opencode|config/i);
    assert.equal(readFileSync(paths.opencode, "utf8"), text);
  });
}

test("--clients-only configures both plugins under the default fixed root and nothing on the service side", (t) => {
  const paths = fixture(t, { runtimeInstalled: false });
  const args = ["--release", paths.release, "--clients-only", "--node", node, "--url", url];
  const dry = run(paths, [...args, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run/i);
  assertAbsent(paths.clientRoot, paths.herdr, paths.opencode, paths.opencodeJsonc);
  assertNoServiceChanges(paths);

  const result = run(paths, args);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readConfig(paths.opencode).plugins, [plugin(paths.clientRoot)]);
  assertHerdr(paths, paths.clientRoot);
  assertNoServiceChanges(paths);
  assertAbsent(miseInstalls(paths), paths.wickSetupLog);
});

test("--clients-only cannot replace an installed service at a custom root or its alias", (t) => {
  const paths = fixture(t);
  const serviceParent = join(paths.directory, "service");
  const serviceRoot = join(serviceParent, "ws");
  const first = installRelease({ ...paths, root: serviceRoot });
  assert.equal(first.status, 0, first.stderr);

  const marker = join(serviceRoot, "release/service-release-marker");
  writeFileSync(marker, "keep the installed service\n");
  const originalCalls = readFileSync(paths.systemctlLog, "utf8");
  const alias = join(paths.directory, "service-alias");
  symlinkSync(serviceParent, alias, "dir");
  // Use only --root; the fixture does not export WAYSTATION_ROOT.
  for (const root of [serviceRoot, join(alias, "ws")]) {
    const result = run(paths, [
      "--clients-only", "--release", paths.release, "--root", root, "--url", url, "--node", node,
    ]);
    assert.ok(result.status > 0, `Expected rejection of ${root}: ${result.stderr || result.stdout || result.error}`);
    assert.equal(readFileSync(marker, "utf8"), "keep the installed service\n");
    assert.equal(readFileSync(paths.systemctlLog, "utf8"), originalCalls);
  }
});

test("--clients-only rejects a Herdr profile alias into the recorded service release before writing", (t) => {
  const paths = fixture(t);
  const first = installRelease(paths);
  assert.equal(first.status, 0, first.stderr);

  const authorityHerdr = join(paths.root, "release/herdr");
  const marker = join(authorityHerdr, "mods/waystation-creations/authority-marker");
  writeFileSync(marker, "keep the service payload\n");
  const originalConfig = readFileSync(paths.opencode, "utf8");
  const alias = join(paths.directory, "herdr-alias");
  symlinkSync(authorityHerdr, alias, "dir");

  const result = run(paths, [
    "--clients-only", "--release", paths.release, "--root", paths.clientRoot,
    "--herdr", alias, "--url", url, "--node", node,
  ]);
  assert.ok(result.status > 0, `Expected rejection of ${alias}: ${result.stderr || result.stdout || result.error}`);
  assert.equal(readFileSync(marker, "utf8"), "keep the service payload\n");
  assert.equal(readFileSync(paths.opencode, "utf8"), originalConfig);
  assertAbsent(paths.clientRoot);
});

function miseInstalls(paths) {
  return join(paths.home, ".local/share/mise/installs");
}

function fakeWickRuntime(paths, { runtimeInstalled, playwrightCoreInstalled }) {
  const seed = join(paths.directory, "mise-fixture");
  const runtimeNode = join(seed, miseNode);
  mkdirSync(dirname(runtimeNode), { recursive: true, mode: 0o700 });
  writeFileSync(runtimeNode, `#!/usr/bin/env bash
export TEST_WICK_PINNED_NODE=1
exec "${node}" "$@"
`, { mode: 0o700 });
  writeConfig(join(seed, misePlaywright, "cli.js"), 'require("playwright-core");\nconsole.log("Version 1.64.1");\n');
  writeConfig(join(seed, misePlaywright, "index.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(paths.wickRuntimeLog)}, (process.env.TEST_WICK_PINNED_NODE === "1" ? "pinned" : "other") + "\\n");
const { chromium } = await import("playwright-core");
export { chromium };
`);
  if (playwrightCoreInstalled) {
    writeConfig(join(seed, misePlaywright, "../playwright-core/package.json"),
      JSON.stringify({ name: "playwright-core", version: "1.64.1", main: "index.js" }));
    writeConfig(join(seed, misePlaywright, "../playwright-core/index.js"),
      'exports.chromium = { launch() { throw new Error("Browser launch is not allowed in installer tests"); } };\n');
  }
  if (runtimeInstalled) cpSync(seed, miseInstalls(paths), { recursive: true });
  const mise = join(paths.bin, "mise");
  writeFileSync(mise, `#!/usr/bin/env bash
printf '%s\\n' "mise $*" >> "${paths.wickSetupLog}"
case "$*" in
  "install node@26.14.0") tree=node ;;
  "exec node@26.14.0 -- mise install npm:playwright@1.64.1")
    [ -x "${join(miseInstalls(paths), miseNode)}" ] || exit 1
    tree=npm-playwright ;;
  *) exit 2 ;;
esac
mkdir -p -- "${miseInstalls(paths)}"
cp -a -- "${seed}/$tree" "${miseInstalls(paths)}/"
`, { mode: 0o700 });
  mkdirSync(dirname(paths.cli), { recursive: true, mode: 0o700 });
  symlinkSync(mise, join(dirname(paths.cli), "mise"));
}

function addWickPayload(paths) {
  const wick = join(paths.release, "app/wick-daily");
  mkdirSync(wick, { mode: 0o700 });
  for (const entry of ["wick-daily.service", "wick-daily.timer", "wick-reader"]) {
    cpSync(join(repo, "wick-daily", entry), join(wick, entry), { recursive: true });
  }
  // This fake editor cannot launch Codex, even with the real service's PATH.
  writeFileSync(join(wick, "editor.mjs"), `import { appendFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
if (process.argv[2] !== "--check") throw new Error("Only editor --check is allowed in the install fixture");
appendFileSync(${JSON.stringify(paths.wickSetupLog)}, "editor --check\\n");
if (process.env.PATH !== "/usr/bin:/bin") throw new Error("Use the Wick service PATH for preflight");
if ("CODEX_HOME" in process.env) throw new Error("Wick preflight must not inherit caller CODEX_HOME");
for (const path of ${JSON.stringify([miseNode, `${misePlaywright}/cli.js`, `${misePlaywright}/index.mjs`])}) {
  if (!existsSync(join(homedir(), ".local/share/mise/installs", path))) throw new Error("Missing fixture runtime: " + path);
}
if (!existsSync(join(homedir(), ".local/state/wick-daily/sources.json"))) {
  console.error("Install the owner-approved sources.json with mode 0600");
  process.exit(1);
}
if (!existsSync(${JSON.stringify(paths.codexLogin)})) {
  console.error("Run codex login and sign in with ChatGPT");
  process.exit(1);
}
const magazineParent = join(homedir(), ".local/share/waystation");
if (!statSync(magazineParent, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error("Wick --check needs the parent of WAYSTATION_MAGAZINE_DIRECTORY even with a custom store: " + magazineParent);
}
`);
}

function wickDirs(paths) {
  const state = join(paths.home, ".local/state/wick-daily");
  const library = join(paths.home, ".local/share/wick");
  return [state, library, join(state, "workspace"), join(library, "editions")];
}

function assertWickInstalled(paths) {
  for (const name of ["wick-daily.service", "wick-daily.timer"]) {
    assert.ok(readFileSync(join(paths.unitDir, name), "utf8").includes("[Unit]"), `${name} must be installed`);
  }
  for (const name of ["main.js", "mod.json"]) {
    const installed = readFileSync(join(paths.herdr, "mods/wick-reader", name));
    assert.deepEqual(installed, readFileSync(join(paths.release, "app/wick-daily/wick-reader", name)));
  }
  for (const dir of wickDirs(paths)) {
    const stat = lstatSync(dir);
    assert.ok(stat.isDirectory(), `${dir} must be a directory`);
    assert.equal(stat.mode & 0o777, 0o700, `${dir} must be owner-private`);
  }
}

function approveWickSources(paths) {
  const [state] = wickDirs(paths);
  const policy = join(state, "sources.json");
  writeConfig(policy, JSON.stringify({
    project: "orchard", sources: [{ path: "notes.md", startLine: 1, endLine: 2 }],
  }));
  return policy;
}

async function normalWickInstall(t, paths) {
  const socket = join(paths.runtimeDir, "waystation/service.sock");
  mkdirSync(dirname(socket), { mode: 0o700 });
  const server = createServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return (env = {}) => install(paths, ["--release", paths.release], { env });
}

test("--no-start stages Wick Daily units, local reader, and private directories without activation", (t) => {
  const paths = fixture(t, { runtimeInstalled: false });
  const result = installRelease(paths);
  assert.equal(result.status, 0, result.stderr);
  assertWickInstalled(paths);
  assert.doesNotMatch(readFileSync(paths.systemctlLog, "utf8"), /\b(?:enable|start|restart)\b/);
  assertAbsent(miseInstalls(paths), paths.wickSetupLog);
});

test("a ready normal install enables, starts and verifies Wick Daily; upgrade preserves the schedule and history", async (t) => {
  const paths = fixture(t);
  const policy = approveWickSources(paths);
  writeFileSync(paths.codexLogin, "fake ChatGPT login\n");
  const originalPolicy = readFileSync(policy, "utf8");
  const installWick = await normalWickInstall(t, paths);
  // The custom --store is outside HOME and doesn't supply this directory.
  assertAbsent(join(paths.home, ".local/share/waystation"));
  const first = installWick({ CODEX_HOME: join(paths.directory, "caller-codex-home") });
  assert.equal(first.status, 0, first.stderr);
  assertWickInstalled(paths);
  const unit = readFileSync(join(paths.unitDir, "wick-daily.service"), "utf8");
  const execStart = /^ExecStart=.*$/m.exec(unit)?.[0] ?? "";
  assert.match(execStart, /^ExecStart=\/usr\/bin\/env\s+-i(?:\s|$)/);
  assert.match(execStart, /(?:\s|")HOME=%h(?:\s|")/);
  assert.match(execStart, /(?:\s|")PATH=\/usr\/bin:\/bin(?:\s|")/);
  assert.doesNotMatch(execStart, /\bCODEX_HOME=/);
  const calls = readFileSync(paths.systemctlLog, "utf8");
  const activation = "--user enable --now wick-daily.timer\n";
  const at = calls.indexOf(activation);
  assert.notEqual(at, -1, calls);
  const after = calls.slice(at + activation.length);
  assert.match(after, /is-enabled\b[^\n]*\bwick-daily\.timer/);
  assert.match(after, /is-active\b[^\n]*\bwick-daily\.timer/);

  const [state, library, workspace, editions] = wickDirs(paths);
  const history = [
    [join(state, "2000-01-01.attempt"), "old attempt\n"],
    [join(workspace, "saved-notes.txt"), "old work\n"],
    [join(editions, "2000-01-01.html"), "<p>Old issue</p>\n"],
  ];
  for (const [path, text] of history) writeFileSync(path, text, { mode: 0o600 });
  symlinkSync("editions/2000-01-01.html", join(library, "latest.html"));
  const timer = join(paths.release, "app/wick-daily/wick-daily.timer");
  const updated = readFileSync(timer, "utf8").replace("Daily Wick at", "Wick Daily at");
  writeFileSync(timer, updated);
  const second = installWick();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(join(paths.unitDir, "wick-daily.timer"), "utf8").trimEnd(), updated.trimEnd());
  const upgradeCalls = readFileSync(paths.systemctlLog, "utf8").slice(calls.length);
  assert.doesNotMatch(upgradeCalls, /\b(?:disable|mask|stop|restart)\b[^\n]*\bwick-daily\.timer/);
  assert.equal(readlinkSync(join(library, "latest.html")), "editions/2000-01-01.html");
  assert.equal(readFileSync(policy, "utf8"), originalPolicy);
  for (const [path, text] of history) assert.equal(readFileSync(path, "utf8"), text);
  assert.doesNotMatch(readFileSync(paths.wickSetupLog, "utf8"), /^mise /m);
});

test("upgrade refuses to stop Waystation while Wick Daily is active, activating, or queued", async (t) => {
  const paths = fixture(t);
  approveWickSources(paths);
  writeFileSync(paths.codexLogin, "fake ChatGPT login\n");
  const installWick = await normalWickInstall(t, paths);
  const first = installWick();
  assert.equal(first.status, 0, first.stderr);
  const marker = join(paths.root, "release/wick-upgrade-marker");
  writeFileSync(marker, "installed release\n");
  for (const env of [
    { TEST_WICK_STATE: "active" },
    { TEST_WICK_STATE: "activating" },
    { TEST_WICK_STATE: "inactive", TEST_WICK_JOB: "42" },
  ]) {
    const before = readFileSync(paths.systemctlLog, "utf8");
    const result = installWick(env);
    const diagnostic = `${result.stdout}\n${result.stderr}`;
    assert.ok(result.status > 0, `Expected busy Wick refusal: ${diagnostic}`);
    assert.match(diagnostic, /wick.daily(?:\.service)?/i);
    const calls = readFileSync(paths.systemctlLog, "utf8").slice(before.length);
    assert.doesNotMatch(calls, /\b(?:stop|restart)\b[^\n]*\bwaystation-service\.service/);
    assert.equal(readFileSync(marker, "utf8"), "installed release\n");
  }
});

test("a Wick job queued at stop aborts upgrade of an installed but inactive Waystation", async (t) => {
  const paths = fixture(t);
  const env = { TEST_WICK_STOP_RACE: "1" };
  const fresh = installRelease(paths, [], { env });
  assert.equal(fresh.status, 0, fresh.stderr);
  const marker = join(paths.root, "release/no-replacement-marker");
  writeFileSync(marker, "installed release\n");
  approveWickSources(paths);
  writeFileSync(paths.codexLogin, "fake ChatGPT login\n");

  const installWick = await normalWickInstall(t, paths);
  const before = readFileSync(paths.systemctlLog, "utf8");
  const upgrade = installWick(env);
  const calls = readFileSync(paths.systemctlLog, "utf8").slice(before.length);
  const stop = calls.split("\n").find((line) => /\bstop\b/.test(line) && line.includes("waystation-service.service"));
  assert.ok(stop?.split(/\s+/).includes("--job-mode=fail"), calls);
  assert.match(calls.slice(0, calls.indexOf(stop)), /\bshow\b[^\n]*\bwick-daily\.service\b/);
  assert.ok(upgrade.status > 0, `Expected conflicting job to abort: ${upgrade.stdout}\n${upgrade.stderr}`);
  assert.doesNotMatch(calls, /(?:^|\n)[^\n]*\b(?:enable|start|restart)\b[^\n]*\bwaystation-service\.service/);
  assert.equal(readFileSync(marker, "utf8"), "installed release\n");
  assertAbsent(join(paths.root, "release.bak"), join(paths.root, "release.failed"));
});

test("a partial Playwright install fails the pinned runtime load check before Wick activation", async (t) => {
  const paths = fixture(t, { playwrightCoreInstalled: false });
  approveWickSources(paths);
  writeFileSync(paths.codexLogin, "fake ChatGPT login\n");
  const installWick = await normalWickInstall(t, paths);
  const result = installWick();
  const diagnostic = `${result.stdout}\n${result.stderr}`;
  assert.ok(result.status > 0, `Expected a Playwright load failure: ${diagnostic}`);
  assert.match(diagnostic, /playwright/i);
  const runs = readFileSync(paths.wickRuntimeLog, "utf8").trim().split("\n");
  assert.ok(runs.length > 0 && runs.every((run) => run === "pinned"), runs.join("\n"));
  const calls = readFileSync(paths.systemctlLog, "utf8");
  assert.doesNotMatch(calls, /\b(?:enable|start|restart)\b[^\n]*\bwick-daily\.timer/);
});

test("a normal install provisions a missing Wick runtime before preflight, unlike dry-run", async (t) => {
  const paths = fixture(t, { runtimeInstalled: false });
  approveWickSources(paths);
  writeFileSync(paths.codexLogin, "fake ChatGPT login\n");
  const dry = install(paths, ["--release", paths.release, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assertAbsent(miseInstalls(paths), paths.wickSetupLog);

  const installWick = await normalWickInstall(t, paths);
  const result = installWick();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(paths.wickSetupLog, "utf8").trim().split("\n"), [
    "mise install node@26.14.0",
    "mise exec node@26.14.0 -- mise install npm:playwright@1.64.1",
    "editor --check",
  ]);
  for (const path of [miseNode, `${misePlaywright}/cli.js`, `${misePlaywright}/index.mjs`]) {
    assert.ok(lstatSync(join(miseInstalls(paths), path)).isFile());
  }
  assert.match(readFileSync(paths.systemctlLog, "utf8"), /enable --now wick-daily\.timer/);
});

for (const [label, missingPolicy, action] of [
  ["source policy", true, /sources\.json/i],
  ["ChatGPT sign-in", false, /codex login|ChatGPT sign.in/i],
]) {
  test(`a normal install reports missing ${label} instead of activating Wick Daily`, async (t) => {
    const paths = fixture(t);
    if (missingPolicy) writeFileSync(paths.codexLogin, "fake ChatGPT login\n");
    else approveWickSources(paths);
    const installWick = await normalWickInstall(t, paths);
    const result = installWick();
    const diagnostic = `${result.stdout}\n${result.stderr}`;
    assert.ok(result.status > 0, `Expected a prerequisite failure: ${diagnostic}`);
    assert.match(diagnostic, action);
    assertWickInstalled(paths);
    assert.doesNotMatch(readFileSync(paths.systemctlLog, "utf8"), /\b(?:enable|start|restart)\b[^\n]*\bwick-daily\.timer/);
  });
}

test("a ready install fails visibly if Wick Daily does not become active", async (t) => {
  const paths = fixture(t);
  approveWickSources(paths);
  writeFileSync(paths.codexLogin, "fake ChatGPT login\n");
  const installWick = await normalWickInstall(t, paths);
  const result = installWick({ TEST_TIMER_INACTIVE: "1" });
  assert.ok(result.status > 0, `Expected timer verification failure: ${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /wick.daily(?:\.timer)?/i);
  const calls = readFileSync(paths.systemctlLog, "utf8");
  assert.match(calls, /enable --now wick-daily\.timer/);
  assert.match(calls, /is-active\b[^\n]*\bwick-daily\.timer/);
});

test("an upgrade replaces the release in place and removes the previous one", (t) => {
  const paths = fixture(t);
  const first = installRelease(paths);
  assert.equal(first.status, 0, first.stderr);
  const releaseDir = join(paths.root, "release");
  const originalConfig = readFileSync(paths.opencode, "utf8");
  const layoutPath = join(paths.herdr, "layouts/waystation.json");
  const originalLayout = readFileSync(layoutPath, "utf8");

  writeFileSync(join(paths.release, "app/bin/waystation.mjs"), "#!/usr/bin/env node\n// v2\n", { mode: 0o755 });
  const second = installRelease(paths);
  assert.equal(second.status, 0, second.stderr);
  assert.match(readFileSync(join(releaseDir, "app/bin/waystation.mjs"), "utf8"), /\/\/ v2/);
  assertAbsent(join(paths.root, "release.bak"));
  assert.equal(readFileSync(paths.opencode, "utf8"), originalConfig);
  assert.equal(readFileSync(layoutPath, "utf8"), originalLayout);
});

test("--keep-bak retains the previous release and --dry-run changes nothing", (t) => {
  const paths = fixture(t);
  const first = installRelease(paths);
  assert.equal(first.status, 0, first.stderr);

  const files = [
    paths.opencode, paths.systemctlLog, join(paths.herdr, "layouts/waystation.json"),
    join(paths.root, "release/app/bin/waystation.mjs"), join(paths.unitDir, "waystation-service.service"),
  ];
  const before = files.map((file) => readFileSync(file, "utf8"));
  writeFileSync(join(paths.release, "app/bin/waystation.mjs"), "#!/usr/bin/env node\n// v2\n", { mode: 0o755 });
  const dry = installRelease(paths, ["--dry-run", "--url", "https://other.example.ts.net"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run/i);
  assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), before);
  assert.equal(readlinkSync(paths.cli), join(paths.root, "release/app/bin/waystation.mjs"));
  assertAbsent(join(paths.root, "release.bak"));

  // The backup is the release this install replaces, so the backup only
  // exists after a second install has moved the first one aside.
  const second = installRelease(paths, ["--keep-bak"]);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(lstatSync(join(paths.root, "release.bak")), "--keep-bak must retain the previous release");
});

test("a failed start restores the previous release", (t) => {
  const paths = fixture(t);
  const first = installRelease(paths);
  assert.equal(first.status, 0, first.stderr);
  const releaseDir = join(paths.root, "release");
  const original = readFileSync(join(releaseDir, "app/bin/waystation.mjs"), "utf8");

  // A systemctl stub whose start fails makes the install fail and roll back.
  writeFileSync(join(paths.bin, "systemctl"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${paths.systemctlLog}"
case "$*" in
  *"is-active"*) exit 1 ;;
  *"start waystation-service.service"*) exit 1 ;;
  *) exit 0 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(paths.release, "app/bin/waystation.mjs"), "#!/usr/bin/env node\n// v2\n", { mode: 0o755 });

  // Without --no-start, the failing start must trigger the rollback.
  const failed = install(paths, ["--release", paths.release]);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /install FAILED/);
  assert.equal(readFileSync(join(releaseDir, "app/bin/waystation.mjs"), "utf8"), original,
    "the previous release must be restored after a failed install");
  assert.ok(lstatSync(join(paths.root, "release.failed")), "the rejected release must be kept for inspection");
});

function archiveRelease(paths) {
  const archive = join(paths.directory, "release.tar.gz");
  const tar = spawnSync("tar", ["-czf", archive, "-C", paths.release, "app", "herdr"], { encoding: "utf8" });
  assert.equal(tar.status, 0, tar.stderr);
  return archive;
}

test("the installer unpacks a release archive with app/ and herdr/ at its root", (t) => {
  const paths = fixture(t);
  const result = install(paths, ["--release", archiveRelease(paths), "--no-start"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lstatSync(join(paths.root, "release/app/bin/waystation.mjs")), "app/ must be at the release root");
  assert.ok(lstatSync(join(paths.root, "release/herdr/layouts/waystation.json")), "herdr/ must be at the release root");
});

test("--clients-only accepts --build and routes both plugins to an overridden fixed root", (t) => {
  const paths = fixture(t);
  const archive = archiveRelease(paths);
  const buildNode = join(paths.bin, "node");
  // Substitute a test-owned archive only for the builder; staged validation
  // still uses real Node. No checkout writes or dependency downloads.
  writeFileSync(buildNode, `#!/usr/bin/env bash
if [[ "\${1##*/}" == waystation-release.mjs && "$2" == build && "$3" == --output ]]; then
  exec cp -f -- "${archive}" "$4/the-waystation-fixture.tar.gz"
fi
exec "${node}" "$@"
`, { mode: 0o700 });
  const result = run(paths, ["--clients-only", "--build", "--root", paths.root, "--node", buildNode], {
    env: { WAYSTATION_URL: url },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readConfig(paths.opencode).plugins, [plugin(paths.root)]);
  assertHerdr(paths, paths.root, url, buildNode);
  assertAbsent(paths.clientRoot);
  assertNoServiceChanges(paths);
});

test("the installer rejects an unsupported ingress mode", (t) => {
  const paths = fixture(t);
  const result = installRelease(paths, ["--ingress", "carrier-pigeon"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--ingress must be/);
});

test("the installer does not follow a symlinked release path", (t) => {
  const paths = fixture(t);
  const elsewhere = join(paths.directory, "elsewhere");
  mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
  symlinkSync(paths.release, join(paths.directory, "release-link"));
  const result = install(paths, ["--release", join(paths.directory, "release-link"), "--no-start"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lstatSync(join(paths.root, "release")), "the release must be installed at the fixed path");
});
