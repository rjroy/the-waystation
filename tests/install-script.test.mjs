import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const repo = fileURLToPath(new URL("../", import.meta.url));
const installer = join(repo, "scripts/install.sh");
const node = process.execPath;
const url = "https://waystation.example.ts.net";
const herdrMods = ["waystation-activity", "waystation-chrome", "waystation-creations", "wick-dashboard"];

// Every path lives under a private per-run directory. Nothing here touches
// the real home directory, a real systemd user manager, or the network.
function fixture(t) {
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
  };
  for (const path of [paths.configHome, paths.cacheHome, paths.dataHome, paths.runtimeDir, paths.stateHome, paths.bin]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  // A stub systemctl: the install script only needs it to exist. It records
  // the calls so a test can assert the timer was never scheduled.
  writeFileSync(join(paths.bin, "systemctl"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${paths.systemctlLog}"
case "$*" in
  *"is-active"*) exit 1 ;;
  *) exit 0 ;;
esac
`, { mode: 0o700 });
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
    join(paths.herdr, "mods/wick-reader"),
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
  const paths = fixture(t);
  addWickPayload(paths);
  const args = ["--release", paths.release, "--clients-only", "--node", node, "--url", url];
  const dry = run(paths, [...args, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run/i);
  assertAbsent(paths.clientRoot, paths.herdr, paths.opencode, paths.opencodeJsonc);
  assertNoServiceChanges(paths);

  const rejected = run(paths, [...args, "--wick-daily"]);
  assert.notEqual(rejected.status, 0, rejected.stdout);
  assert.match(rejected.stderr, /wick-daily/i);
  assertAbsent(paths.clientRoot, paths.herdr, paths.opencode, paths.opencodeJsonc);
  assertNoServiceChanges(paths);

  const result = run(paths, args);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readConfig(paths.opencode).plugins, [plugin(paths.clientRoot)]);
  assertHerdr(paths, paths.clientRoot);
  assertNoServiceChanges(paths);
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

function addWickPayload(paths) {
  const wick = join(paths.release, "app/wick-daily");
  mkdirSync(join(wick, "wick-reader"), { recursive: true, mode: 0o700 });
  writeFileSync(join(wick, "wick-daily.timer"), "[Timer]\nOnCalendar=daily\n", { mode: 0o600 });
  writeFileSync(join(wick, "wick-reader/mod.json"), "{}\n", { mode: 0o600 });
}

test("the installer installs Wick Daily without scheduling it", (t) => {
  const paths = fixture(t);
  addWickPayload(paths);
  const result = installRelease(paths, ["--wick-daily"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lstatSync(join(paths.unitDir, "wick-daily.service")), "wick service must be installed");
  assert.ok(lstatSync(join(paths.unitDir, "wick-daily.timer")), "wick timer must be installed");
  const calls = readFileSync(paths.systemctlLog, "utf8");
  assert.doesNotMatch(calls, /enable/, calls);
  assert.doesNotMatch(calls, /wick-daily\.timer/, calls);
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
