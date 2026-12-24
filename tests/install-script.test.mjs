import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const installer = join(repo, "scripts/install.sh");
const node = process.execPath;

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
    root: join(directory, "root"),
    store: join(directory, "store"),
    cli: join(home, ".local/bin/waystation"),
    opencode: join(configHome, "opencode/opencode.json"),
    herdr: join(configHome, "herdr-app"),
    unitDir: join(configHome, "systemd/user"),
    state: join(directory, "state"),
    systemctlLog: join(directory, "systemctl.log"),
  };
  for (const path of [paths.home, paths.configHome, join(configHome, "opencode"), join(configHome, "herdr-app"),
    paths.unitDir, paths.bin, dirname(paths.cli), paths.store]) {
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
  // A minimal release: the daemon and CLI entry points, the Herdr adapter,
  // and the Herdr payload the installer copies into the profile.
  const app = join(release, "app");
  mkdirSync(join(app, "bin"), { recursive: true, mode: 0o700 });
  mkdirSync(join(release, "herdr/layouts"), { recursive: true, mode: 0o700 });
  mkdirSync(join(release, "herdr/mods/waystation-activity"), { recursive: true, mode: 0o700 });
  writeFileSync(join(app, "bin/waystation-service.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(join(app, "bin/waystation.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(join(app, "bin/waystation-herdr.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(join(release, "herdr/layouts/waystation.json"), layoutFixture(), { mode: 0o600 });
  writeFileSync(join(release, "herdr/mods/waystation-activity/mod.json"), "{}\n", { mode: 0o600 });
  writeFileSync(join(release, "herdr/mods/waystation-activity/main.js"), "// mod\n", { mode: 0o600 });
  writeFileSync(paths.opencode, `{
  "plugins": [
    {
      "package": "/previous/install/waystation-service/app",
      "options": { "serviceUrl": "https://previous.example.ts.net" }
    }
  ]
}
`, { mode: 0o600 });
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
      WAYSTATION_STATE: paths.state,
      ...env,
    },
    timeout: 30_000,
  });
  return result;
}

function install(paths, args = [], options = {}) {
  const result = run(paths, [
    "--release", paths.release,
    "--root", paths.root,
    "--store", paths.store,
    "--cli", paths.cli,
    "--opencode", paths.opencode,
    "--herdr", paths.herdr,
    "--unit-dir", paths.unitDir,
    "--node", node,
    "--no-start",
    ...args,
  ], options);
  return result;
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

test("the installer writes the service unit, the CLI link and the release", (t) => {
  const paths = fixture(t);
  const result = install(paths);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(paths.cli), join(paths.root, "release/app/bin/waystation.mjs"));
  const unit = readFileSync(join(paths.unitDir, "waystation-service.service"), "utf8");
  assert.ok(unit.includes(join(paths.root, "release/app/bin/waystation-service.mjs")), unit);
  assert.ok(unit.includes(`WAYSTATION_STORE=${paths.store}`), unit);
  assert.ok(unit.includes("WAYSTATION_INGRESS=local"), unit);
  assert.ok(lstatSync(join(paths.root, "release/app/bin/waystation.mjs")), "release must be installed");
});

test("the installer refuses to run without a release and reports bad usage", (t) => {
  const paths = fixture(t);
  const result = run(paths, []);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /--release or --build is required/);
});

test("the installer rejects a release directory without an app tree", (t) => {
  const paths = fixture(t);
  rmSync(join(paths.release, "app"), { recursive: true, force: true });
  const result = install(paths);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /has no app\//);
});

test("the installer configures the Herdr layout routing from the client URL", (t) => {
  const paths = fixture(t);
  const url = "https://waystation.example.ts.net";
  const result = install(paths, ["--url", url]);
  assert.equal(result.status, 0, result.stderr);
  const props = layoutProps(paths);
  assert.ok(props, "the layout must keep its spaces block");
  assert.deepEqual(props.waystationService, {
    command: node,
    args: [join(paths.root, "release/app/bin/waystation-herdr.mjs")],
    url,
  });
});

test("the installer keeps a configured project pin across an upgrade", (t) => {
  const paths = fixture(t);
  const first = install(paths, ["--url", "https://waystation.example.ts.net"]);
  assert.equal(first.status, 0, first.stderr);
  const layoutPath = join(paths.herdr, "layouts/waystation.json");
  const layout = JSON.parse(readFileSync(layoutPath, "utf8"));
  layout.children[0].children[0].content.props.waystationService.project = "orchard";
  writeFileSync(layoutPath, JSON.stringify(layout, null, 2) + "\n", { mode: 0o600 });

  const second = install(paths, ["--url", "https://waystation.example.ts.net"]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(layoutProps(paths).waystationService.project, "orchard");
});

test("the installer leaves the Herdr layout unrouted when no URL is given", (t) => {
  const paths = fixture(t);
  const result = install(paths);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(layoutProps(paths).waystationService, undefined);
});

test("the installer repoints the existing OpenCode plugin entry at the release and URL", (t) => {
  const paths = fixture(t);
  const url = "https://waystation.example.ts.net";
  const result = install(paths, ["--url", url]);
  assert.equal(result.status, 0, result.stderr);
  const config = readFileSync(paths.opencode, "utf8");
  assert.ok(config.includes(url), config);
  assert.ok(config.includes(join(paths.root, "release/app")), config);
  assert.doesNotMatch(config, /previous\/install/, config);
});

test("the installer leaves unrelated OpenCode configuration alone", (t) => {
  const paths = fixture(t);
  writeFileSync(paths.opencode, '{\n  // a comment\n  "theme": "dark",\n}\n', { mode: 0o600 });
  const result = install(paths, ["--url", "https://waystation.example.ts.net"]);
  assert.equal(result.status, 0, result.stderr);
  const config = readFileSync(paths.opencode, "utf8");
  assert.ok(config.includes("// a comment"), config);
  assert.ok(config.includes('"theme": "dark"'), config);
});

test("the installer installs Wick Daily without scheduling it", (t) => {
  const paths = fixture(t);
  mkdirSync(join(paths.release, "app/wick-daily"), { recursive: true, mode: 0o700 });
  writeFileSync(join(paths.release, "app/wick-daily/wick-daily.timer"), "[Timer]\nOnCalendar=daily\n", { mode: 0o600 });
  const result = install(paths, ["--wick-daily"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lstatSync(join(paths.unitDir, "wick-daily.service")), "wick service must be installed");
  assert.ok(lstatSync(join(paths.unitDir, "wick-daily.timer")), "wick timer must be installed");
  const calls = readFileSync(paths.systemctlLog, "utf8");
  assert.doesNotMatch(calls, /enable/, calls);
  assert.doesNotMatch(calls, /wick-daily\.timer/, calls);
});

test("an upgrade replaces the release in place and removes the previous one", (t) => {
  const paths = fixture(t);
  const first = install(paths);
  assert.equal(first.status, 0, first.stderr);
  const releaseDir = join(paths.root, "release");
  assert.ok(lstatSync(releaseDir), "the release must exist");

  writeFileSync(join(paths.release, "app/bin/waystation.mjs"), "#!/usr/bin/env node\n// v2\n", { mode: 0o755 });
  const second = install(paths);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(readFileSync(join(releaseDir, "app/bin/waystation.mjs"), "utf8").includes("// v2"));
  assert.equal(lstatSync(join(paths.root, "release.bak"), { throwIfNoEntry: false }), undefined,
    "the previous release must be removed after a successful install");
});

test("--keep-bak retains the previous release and --dry-run changes nothing", (t) => {
  const paths = fixture(t);
  const first = install(paths);
  assert.equal(first.status, 0, first.stderr);

  const dry = run(paths, [
    "--release", paths.release, "--root", paths.root, "--store", paths.store,
    "--cli", paths.cli, "--opencode", paths.opencode, "--herdr", paths.herdr,
    "--unit-dir", paths.unitDir, "--node", node, "--dry-run",
  ]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run/);
  assert.equal(readlinkSync(paths.cli), join(paths.root, "release/app/bin/waystation.mjs"),
    "a dry run must leave the installed files untouched");

  // The backup is the release this install replaces, so the backup only
  // exists after a second install has moved the first one aside.
  const second = install(paths, ["--keep-bak"]);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(lstatSync(join(paths.root, "release.bak")), "--keep-bak must retain the previous release");
});

test("a failed start restores the previous release", (t) => {
  const paths = fixture(t);
  const first = install(paths);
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
  const failed = run(paths, [
    "--release", paths.release, "--root", paths.root, "--store", paths.store,
    "--cli", paths.cli, "--opencode", paths.opencode, "--herdr", paths.herdr,
    "--unit-dir", paths.unitDir, "--node", node,
  ]);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /install FAILED/);
  assert.equal(readFileSync(join(releaseDir, "app/bin/waystation.mjs"), "utf8"), original,
    "the previous release must be restored after a failed install");
  assert.ok(lstatSync(join(paths.root, "release.failed")), "the rejected release must be kept for inspection");
});

test("the installer unpacks a release archive with app/ and herdr/ at its root", (t) => {
  const paths = fixture(t);
  // A release archive holds app/ and herdr/ at its root, like an expanded
  // release. The installer must not strip a leading path component.
  const archive = join(paths.directory, "release.tar.gz");
  spawnSync("tar", ["-czf", archive, "-C", paths.release, "app", "herdr"], { encoding: "utf8" });
  const result = run(paths, [
    "--release", archive, "--root", paths.root, "--store", paths.store,
    "--cli", paths.cli, "--opencode", paths.opencode, "--herdr", paths.herdr,
    "--unit-dir", paths.unitDir, "--node", node, "--no-start",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lstatSync(join(paths.root, "release/app/bin/waystation.mjs")), "app/ must be at the release root");
  assert.ok(lstatSync(join(paths.root, "release/herdr/layouts/waystation.json")), "herdr/ must be at the release root");
});

test("the installer rejects an unsupported ingress mode", (t) => {
  const paths = fixture(t);
  const result = install(paths, ["--ingress", "carrier-pigeon"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--ingress must be/);
});

test("the installer does not follow a symlinked release path", (t) => {
  const paths = fixture(t);
  const elsewhere = join(paths.directory, "elsewhere");
  mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
  symlinkSync(paths.release, join(paths.directory, "release-link"));
  const result = run(paths, [
    "--release", join(paths.directory, "release-link"), "--root", paths.root, "--store", paths.store,
    "--cli", paths.cli, "--opencode", paths.opencode, "--herdr", paths.herdr,
    "--unit-dir", paths.unitDir, "--node", node, "--no-start",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lstatSync(join(paths.root, "release")), "the release must be installed at the fixed path");
});
