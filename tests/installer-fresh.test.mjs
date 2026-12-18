import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import jsonc from "jsonc-parser";
import { assertWickInstalled, assertWickRemoved, wickPaths, writeWickPayload } from "./installer-wick-fixtures.mjs";

const installer = new URL("../scripts/waystation-install.mjs", import.meta.url);
const unitName = "waystation-service.service";
const secret = "fixture-only-existing-opencode-auth";
const desktopClient = { url: "https://waystation.fixture.invalid:8443", project: "fixture" };
const originalJsonc = `{
  // Preserve unrelated entries and existing options.
  "plugins": [{"package":"fixture-tool","options":{"token":"${secret}"}},],
}
`;

function write(path, value, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, value, { mode });
}

function writeArtifact(path, marker) {
  const bin = {
    waystation: "./bin/waystation.mjs", "waystation-service": "./bin/waystation-service.mjs",
    "waystation-migrate": "./bin/waystation-migrate.mjs",
    "waystation-herdr": "./bin/waystation-herdr.mjs",
  };
  const exports = { ".": "./src/server.mjs", "./tui": "./src/tui.tsx" };
  write(join(path, "app/package.json"), JSON.stringify({ name: "the-waystation", version: "3.1.0", type: "module", bin, exports }));
  for (const entry of [...Object.values(bin), ...Object.values(exports), "scripts/waystation-nightly.mjs"]) {
    write(join(path, "app", entry), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "unexpected execution");\n`, 0o700);
  }
  const block = (id, part, size) => ({ id, type: "block", size,
    content: { mod: "waystation-creations", props: { part } } });
  write(join(path, "herdr/layouts/waystation.json"), JSON.stringify({
    id: "root", type: "row", children: [{ id: "sidebar-lists", type: "column",
      children: [
        { id: "sidebar-upper", type: "column", size: { weight: 1 }, children: [
          block("spaces", "spaces", { weight: 1 }),
          { id: "agents", type: "block", size: { weight: 1 }, content: { mod: "waystation-activity" } },
          block("observations", "observation-sidebar", { px: 168 }),
        ] },
        block("wick", "wick-sidebar", { px: 32 }),
      ] }],
  }));
  const files = {
    "waystation-activity": ["activity.js", "cached-icons.js", "icons/inbox.svg", "icons/play.svg"],
    "waystation-chrome": ["approved-a5.svg", "fonts/IMFellEnglishSC-Regular.ttf", "fonts/OFL-IMFellEnglishSC.txt",
      "fonts/OFL-SourceSans3.txt", "fonts/SourceSans3-Bold.ttf", "fonts/SourceSans3-Medium.ttf",
      "fonts/SourceSans3-Regular.ttf", "fonts/SourceSans3-SemiBold.ttf"],
    "waystation-creations": ["LICENSE", "PROVENANCE.md", "agents.js", "cached-icons.js", "creation-cli.js", "linked-projects.js",
      "menus.js", "observation-cli.js", "observation-sidebar.js", "observations.js", "project-icon.js", "sidebar.js", "spaces.js",
      "wick-cli.js", "wick-sidebar.js", "icons/cube.svg", "icons/binoculars.svg", "icons/compass-star.svg",
      "icons/book-open.svg"],
    "wick-dashboard": [],
  };
  for (const [mod, assets] of Object.entries(files)) {
    for (const file of ["mod.json", "main.js", ...assets]) write(join(path, "herdr/mods", mod, file), `fixture: ${file}`);
  }
}

function fixture(t, {
  existingConfig = false, herdr = false, backup = false, wickDaily = false, waystationService = desktopClient,
} = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-fresh-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const configHome = join(home, ".config");
  const marker = join(dir, "unexpected-app");
  const config = join(dir, "host.json");
  const receipt = join(dir, "receipts/install.json");
  const artifact = join(dir, "releases/the-waystation-3.1.0");
  const app = join(artifact, "app");
  const cli = join(home, ".local/bin/waystation");
  const backupCli = join(dirname(cli), "waystation-backup");
  const openCodeConfig = join(configHome, "opencode/opencode.jsonc");
  const herdrHome = join(configHome, "herdr-app");
  const runtimeDir = join(dir, "run");
  const service = {
    unit: join(configHome, "systemd/user", unitName),
    unitSource: join(home, ".dotfiles/services", unitName),
    node: process.execPath, runtimeDir,
    store: join(home, wickDaily ? "custom-authority/data" : ".local/share/waystation/checkout/data"),
    socket: join(runtimeDir, "waystation/service.sock"), ingress: "local",
  };
  const wants = join(dirname(service.unit), "default.target.wants", unitName);
  const binPath = join(dir, "bin");
  for (const path of [receipt, cli, openCodeConfig, service.unit, service.unitSource, wants, join(binPath, "flock")]) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  mkdirSync(dirname(service.socket), { recursive: true, mode: 0o700 });
  symlinkSync("/usr/bin/flock", join(binPath, "flock"));
  writeArtifact(artifact, marker);
  if (wickDaily) writeWickPayload(write, app, marker);
  write(config, JSON.stringify({
    appDir: null, openCodeConfig, herdrHome,
    activation: { cli, ...(herdr ? { herdr } : {}), ...(backup ? { backupCli } : {}),
      ...(wickDaily ? { wickDaily } : {}) }, service,
    ...(waystationService === null ? {} : { waystationService }),
  }));
  if (existingConfig) write(openCodeConfig, originalJsonc);
  const untouched = [
    [join(dirname(openCodeConfig), "providers.json"), "independent provider state"],
    [join(service.store, "epoch"), "fixture store"],
    [join(dirname(service.store), ".git/config"), "independent Git metadata"],
    [join(runtimeDir, "waystation/local-note"), "keep the pre-existing private runtime directory"],
  ];
  for (const [path, bytes] of untouched) write(path, bytes);
  const env = { HOME: home, PATH: binPath, XDG_CONFIG_HOME: configHome, XDG_RUNTIME_DIR: runtimeDir };
  return { dir, config, receipt, artifact, app, cli, backupCli,
    openCodeConfig, herdrHome, service, wants, env, marker, untouched };
}

function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  const meta = [stat.mode, stat.ino, stat.mtimeNs, stat.ctimeNs];
  if (stat.isDirectory()) return [meta, readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))])];
  if (stat.isSymbolicLink()) return [meta, readlinkSync(path)];
  return [meta, createHash("sha256").update(readFileSync(path)).digest("hex")];
}

function run(f, args, input, expectedSignal = null) {
  const result = spawnSync(process.execPath, args, {
    cwd: f.dir, env: f.env, input, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL",
    stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
  });
  assert.ifError(result.error);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(secret), "installer must not expose fixture credentials");
  assert.equal(result.signal, expectedSignal);
  if (expectedSignal) return;
  let body;
  try { body = JSON.parse(result.stdout); } catch {
    assert.fail(`Expected installer JSON, exit ${result.status}, stderr ${JSON.stringify(result.stderr.slice(0, 500))}`);
  }
  return { status: result.status, body };
}

function plan(f) {
  const before = snapshot(f.dir);
  const { status, body } = run(f, [fileURLToPath(installer), "plan", "--config", f.config, "--artifact", f.artifact]);
  assert.equal(status, 0, JSON.stringify(body.errors));
  assert.deepEqual(snapshot(f.dir), before);
  assert.equal(body.activation.mode, "fresh");
  assert.equal(body.activation.current, null);
  assert.match(body.activation.digest, /^[a-f0-9]{64}$/);
  return body.activation;
}

function command(f, name, approve, {
  managerDrift = false, readinessFailure = false, crash = false, unsafeWick = false,
} = {}) {
  const argv = [name, "--config", f.config, "--receipt", f.receipt, "--approve", approve];
  if (name === "apply") argv.push("--artifact", f.artifact);
  return run(f, ["--input-type=module", "-"], `
    import assert from "node:assert/strict";
    import { lstatSync, readlinkSync } from "node:fs";
    import { runInstaller } from ${JSON.stringify(installer.href)};
    const calls = [];
    const unit = ${JSON.stringify(f.service.unit)};
    const source = ${JSON.stringify(f.service.unitSource)};
    const wants = ${JSON.stringify(f.wants)};
    const layout = ${JSON.stringify(join(f.herdrHome, "layouts/waystation.json"))};
    const absent = (path) => !lstatSync(path, { throwIfNoEntry: false });
    const runtime = {
      async inspectAbsentUserUnit(target) {
        calls.push(["absent", target]);
        assert.equal(absent(unit), true);
        assert.equal(absent(source), !target.allowExistingSource);
        if (${managerDrift}) throw Object.assign(new Error("fixture: manager drift"), { code: "runtime_unit_drift", path: unit });
      },
      async inspectWickDaily(target) {
        calls.push(["inspect-wick-daily", target]);
        assert.deepEqual(target, ${JSON.stringify({ servicePath: wickPaths(f).unit, timerPath: wickPaths(f).timer })});
        if (${unsafeWick}) throw Object.assign(new Error("fixture: Wick timer active"),
          { code: "runtime_unit_drift", path: target.timerPath });
      },
      async startFreshUserUnit(target) {
        calls.push(["start", target, absent(layout)]);
        assert.equal(readlinkSync(unit), source);
        assert.equal(readlinkSync(wants), unit);
        if (${crash}) process.kill(process.pid, "SIGKILL");
        if (${readinessFailure}) throw new Error("fixture: new service did not become ready");
      },
      async verifyUserUnit(target) { calls.push(["verify", target]); },
      async stopFreshUserUnit(target) {
        calls.push(["stop", target]);
        assert.equal(readlinkSync(unit), source);
        assert.ok(lstatSync(source).isFile());
      },
      async reloadAfterFreshRemoval(target) {
        calls.push(["reload-absent", target]);
        assert.ok(absent(unit) && absent(source) && absent(wants));
      },
    };
    try {
      const result = await runInstaller(${JSON.stringify(argv)}, { createRuntime: () => runtime });
      console.log(JSON.stringify({ result, calls }));
    } catch (error) {
      console.log(JSON.stringify({ error: { code: error.code, path: error.path }, calls }));
      process.exitCode = 1;
    }
  `, crash ? "SIGKILL" : null);
}

function assertUnmanaged(f) {
  for (const [path, bytes] of f.untouched) assert.equal(readFileSync(path, "utf8") === bytes, true);
  assert.equal(lstatSync(f.marker, { throwIfNoEntry: false }), undefined);
}

function assertRemoved(f) {
  for (const path of [f.cli, f.service.unit, f.service.unitSource, f.wants]) {
    assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `expected removal of ${path}`);
  }
  assertUnmanaged(f);
}

function expectedTarget(f) {
  const { unit, unitSource, node, socket } = f.service;
  return { unit, unitSource, node, entrypoint: join(f.app, "bin/waystation-service.mjs"), socket };
}

for (const existingConfig of [false, true]) {
  test(`fresh public lifecycle restores ${existingConfig ? "existing JSONC" : "absent config and Herdr files"}`, (t) => {
    const f = fixture(t, { existingConfig, herdr: !existingConfig });
    const { digest } = plan(f);
    const registration = { unit: f.service.unit, unitSource: f.service.unitSource };
    const layout = join(f.herdrHome, "layouts/waystation.json");
    const applied = command(f, "apply", digest);
    assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
    assert.deepEqual(applied.body.calls, [
      ["absent", registration], ["absent", registration], ["start", expectedTarget(f), true],
    ]);
    assert.equal(readlinkSync(f.cli), join(f.app, "bin/waystation.mjs"));
    assert.equal(lstatSync(f.backupCli, { throwIfNoEntry: false }), undefined, "fresh install must not create a retired CLI");
    assert.match(readFileSync(f.service.unitSource, "utf8"), /^RuntimeDirectoryPreserve=yes$/m);
    const text = readFileSync(f.openCodeConfig, "utf8");
    const registered = jsonc.parse(text).plugins.find(({ package: path }) => path === f.app);
    assert.deepEqual(registered, {
      package: f.app, options: { serviceUrl: desktopClient.url, project: desktopClient.project },
    });
    assert.ok(!text.includes(f.service.socket) && !text.includes(f.service.store));
    if (existingConfig) assert.equal(text.includes(secret) && text.includes("// Preserve unrelated entries"), true);
    else {
      assert.ok(lstatSync(layout).isFile(), "Herdr must publish after service readiness");
      const [upper, wick] = JSON.parse(readFileSync(layout, "utf8")).children[0].children;
      const [spaces, , observations] = upper.children;
      assert.deepEqual(spaces.content.props, {
        part: "spaces",
        waystationService: {
          command: f.service.node, args: [join(f.app, "bin/waystation-herdr.mjs")], ...desktopClient,
        },
      });
      assert.deepEqual(observations.content.props, { part: "observation-sidebar" });
      assert.deepEqual(wick.content.props, { part: "wick-sidebar" });
      const asset = join(f.herdrHome, "mods/waystation-chrome/fonts/IMFellEnglishSC-Regular.ttf");
      assert.equal(lstatSync(asset).nlink, 1, "a new published binary must have a single link");
      const icon = "mods/waystation-activity/icons/inbox.svg";
      assert.deepEqual(readFileSync(join(f.herdrHome, icon)), readFileSync(join(f.artifact, "herdr", icon)));
    }

    const installed = snapshot(f.dir);
    const verified = command(f, "verify", digest);
    assert.equal(verified.status, 0, JSON.stringify(verified.body.error));
    assert.equal(verified.body.result.status, "verified");
    assert.deepEqual(verified.body.calls, [["verify", expectedTarget(f)]]);
    const repeated = command(f, "apply", digest);
    assert.equal(repeated.status, 0);
    assert.equal(repeated.body.result.status, "unchanged");
    assert.deepEqual(repeated.body.calls, []);
    assert.deepEqual(snapshot(f.dir), installed, "verify and repeat must not write");

    const rolledBack = command(f, "rollback", digest);
    assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
    assert.deepEqual(rolledBack.body.calls, [["stop", expectedTarget(f)], ["reload-absent", registration]]);
    assertRemoved(f);
    if (existingConfig) assert.equal(readFileSync(f.openCodeConfig, "utf8") === originalJsonc, true);
    else {
      assert.equal(lstatSync(f.openCodeConfig, { throwIfNoEntry: false }), undefined);
      assert.equal(lstatSync(layout, { throwIfNoEntry: false }), undefined);
      assert.equal(lstatSync(join(f.herdrHome, "mods/waystation-activity/icons/inbox.svg"), { throwIfNoEntry: false }), undefined);
    }
  });
}

test("fresh Wick Daily is installed and removed by the approved Waystation lifecycle without scheduling", (t) => {
  const f = fixture(t, { herdr: true, wickDaily: true });
  const activation = plan(f);
  const { unit, timer, reader } = wickPaths(f);
  for (const path of [unit, timer, join(reader, "mod.json")]) {
    assert.ok(JSON.stringify(activation).includes(path), `preview must identify ${path}`);
  }
  const approve = activation.digest;
  const applied = command(f, "apply", approve);
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.ok(applied.body.calls.some(([op]) => op === "inspect-wick-daily"));
  assert.deepEqual(applied.body.calls.filter(([op]) => op === "start"), [["start", expectedTarget(f), true]]);
  assertWickInstalled(f, f.app);
  assertUnmanaged(f);
  assert.equal(JSON.parse(readFileSync(f.receipt, "utf8")).phase, "applied");

  const installed = snapshot(f.dir);
  const verified = command(f, "verify", approve);
  assert.equal(verified.status, 0, JSON.stringify(verified.body.error));
  assert.equal(verified.body.result.status, "verified");
  assert.deepEqual(snapshot(f.dir), installed, "verify must not write");

  const rolledBack = command(f, "rollback", approve);
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
  assert.deepEqual(rolledBack.body.calls.filter(([op]) => op === "stop"), [["stop", expectedTarget(f)]]);
  assertWickRemoved(f);
  assertRemoved(f);
});

test("fresh Wick Daily refuses an earlier approval and a foreign timer without writes", (t) => {
  const f = fixture(t, { herdr: true, wickDaily: true });
  const optedIn = readFileSync(f.config);
  const baseline = JSON.parse(optedIn);
  delete baseline.activation.wickDaily;
  write(f.config, JSON.stringify(baseline));
  const { digest: unapproved } = plan(f);
  write(f.config, optedIn);
  const { digest: approve } = plan(f);
  assert.notEqual(approve, unapproved, "approval must bind the Wick Daily opt-in");
  const absent = snapshot(f.dir);
  const stale = command(f, "apply", unapproved);
  assert.equal(stale.status, 1);
  assert.equal(stale.body.error.code, "approval_drift");
  assert.deepEqual(stale.body.calls, []);
  assert.deepEqual(snapshot(f.dir), absent, "unapproved Wick Daily must not change the host");

  const { timer } = wickPaths(f);
  write(timer, "[Timer]\nOnCalendar=daily\n");
  const collided = snapshot(f.dir);
  const preview = run(f, [fileURLToPath(installer), "plan", "--config", f.config, "--artifact", f.artifact]);
  assert.equal(preview.status, 1);
  assert.ok(preview.body.errors?.some(({ code, path }) => code === "target_drift" && path === timer),
    JSON.stringify(preview.body.errors));
  assert.equal(command(f, "apply", approve).status, 1);
  assert.deepEqual(snapshot(f.dir), collided, "neither preview nor apply may replace the foreign timer");
});

test("fresh Wick Daily refuses an active timer before writes and compensates a Waystation readiness failure", (t) => {
  const f = fixture(t, { herdr: true, wickDaily: true });
  const { digest } = plan(f);
  const before = snapshot(f.dir);
  const blocked = command(f, "apply", digest, { unsafeWick: true });
  assert.equal(blocked.status, 1);
  assert.deepEqual(blocked.body.error, { code: "runtime_unit_drift", path: wickPaths(f).timer });
  assert.ok(blocked.body.calls.some(([op]) => op === "inspect-wick-daily"));
  assert.ok(!blocked.body.calls.some(([op]) => op === "start"));
  assert.deepEqual(snapshot(f.dir), before, "unsafe manager state must block before writes");

  const failed = command(f, "apply", digest, { readinessFailure: true });
  assert.equal(failed.status, 1);
  assert.equal(failed.body.error.code, "activation_failed");
  assertWickRemoved(f);
  assertRemoved(f);
  assert.equal(lstatSync(f.openCodeConfig, { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(join(f.herdrHome, "layouts/waystation.json"), { throwIfNoEntry: false }), undefined);
});

test("fresh install tolerates an absent legacy backup target without creating a launcher", (t) => {
  const f = fixture(t, { backup: true, waystationService: null });
  const sibling = join(dirname(f.cli), "unrelated-cli");
  write(sibling, "fixture user-owned sibling\n", 0o700);
  const beforeSibling = snapshot(sibling);
  const { digest } = plan(f);
  assert.equal(lstatSync(f.backupCli, { throwIfNoEntry: false }), undefined);

  const applied = command(f, "apply", digest);
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.equal(readlinkSync(f.cli), join(f.app, "bin/waystation.mjs"));
  assert.equal(lstatSync(f.backupCli, { throwIfNoEntry: false }), undefined);
  const installed = snapshot(f.dir);
  const verified = command(f, "verify", digest);
  assert.equal(verified.status, 0, JSON.stringify(verified.body.error));
  assert.equal(verified.body.result.status, "verified");
  assert.deepEqual(snapshot(f.dir), installed);

  const rolledBack = command(f, "rollback", digest);
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
  assertRemoved(f);
  assert.equal(lstatSync(f.backupCli, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(snapshot(sibling), beforeSibling);
});

test("fresh install will not treat a wrapper at the legacy backup path as a managed launcher", (t) => {
  const f = fixture(t, { backup: true, waystationService: null });
  write(f.backupCli, "fixture pre-existing file\n", 0o700);
  const before = snapshot(f.dir);
  const { status, body } = run(f, [fileURLToPath(installer), "plan", "--config", f.config, "--artifact", f.artifact]);
  assert.equal(status, 1);
  assert.ok(body.errors.some(({ code, path }) => code === "target_drift" && path === f.backupCli));
  assert.deepEqual(snapshot(f.dir), before);
});

test("fresh daemon and local admin activation does not alter desktop clients without an origin", (t) => {
  const f = fixture(t, { existingConfig: true, waystationService: null });
  const { digest } = plan(f);
  const applied = command(f, "apply", digest);
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.deepEqual(applied.body.calls.at(-1), ["start", expectedTarget(f), true]);
  assert.equal(readlinkSync(f.cli), join(f.app, "bin/waystation.mjs"));
  assert.equal(readFileSync(f.openCodeConfig, "utf8"), originalJsonc);
  assert.equal(lstatSync(f.herdrHome, { throwIfNoEntry: false }), undefined);
  assert.equal(command(f, "rollback", digest).status, 0);
  assertRemoved(f);
  assert.equal(readFileSync(f.openCodeConfig, "utf8"), originalJsonc);
});

test("fresh desktop configuration requires an explicit HTTPS origin", async (t) => {
  for (const [name, waystationService] of [
    ["missing Herdr origin", null],
    ["HTTP", { url: "http://waystation.fixture.invalid" }],
    ["credentials", { url: "https://user@waystation.fixture.invalid" }],
    ["path", { url: "https://waystation.fixture.invalid/api" }],
    ["query", { url: "https://waystation.fixture.invalid/?key=value" }],
    ["fragment", { url: "https://waystation.fixture.invalid/#api" }],
  ]) {
    await t.test(name, (subtest) => {
      const f = fixture(subtest, { herdr: true, waystationService });
      const before = snapshot(f.dir);
      const { status, body } = run(f, [fileURLToPath(installer), "plan", "--config", f.config, "--artifact", f.artifact]);
      assert.notEqual(status, 0, JSON.stringify(body));
      assert.match(JSON.stringify(body.errors), /waystationService|HTTPS origin/i);
      assert.deepEqual(snapshot(f.dir), before);
    });
  }
});

test("fresh Herdr activation refuses a release missing its packaged client", (t) => {
  const f = fixture(t, { herdr: true });
  const entrypoint = join(f.app, "bin/waystation-herdr.mjs");
  unlinkSync(entrypoint);
  const before = snapshot(f.dir);
  const { status, body } = run(f, [fileURLToPath(installer), "plan", "--config", f.config, "--artifact", f.artifact]);
  assert.notEqual(status, 0, JSON.stringify(body));
  assert.ok(body.errors?.some((error) => error.path === entrypoint),
    "the installer must diagnose the missing packaged Herdr client");
  assert.deepEqual(snapshot(f.dir), before);
});

test("fresh manager drift blocks activation before lock or receipt writes", (t) => {
  const f = fixture(t);
  const { digest } = plan(f);
  const before = snapshot(f.dir);
  const applied = command(f, "apply", digest, { managerDrift: true });
  assert.equal(applied.status, 1);
  assert.equal(applied.body.error.code, "runtime_unit_drift");
  assert.deepEqual(applied.body.calls.map(([call]) => call), ["absent"]);
  assert.deepEqual(snapshot(f.dir), before);
});

test("fresh readiness failure compensates without writing Herdr", (t) => {
  const f = fixture(t, { existingConfig: true, herdr: true });
  const { digest } = plan(f);
  const applied = command(f, "apply", digest, { readinessFailure: true });
  assert.equal(applied.status, 1);
  assert.equal(applied.body.error.code, "activation_failed");
  assert.deepEqual(applied.body.calls.map(([call]) => call), ["absent", "absent", "start", "stop", "reload-absent"]);
  assert.equal(lstatSync(f.herdrHome, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(f.openCodeConfig, "utf8") === originalJsonc, true);
  assertRemoved(f);
});

test("pending fresh source-only recovery requires manager absence and never stops a foreign unit", (t) => {
  const f = fixture(t);
  const { digest } = plan(f);
  command(f, "apply", digest, { crash: true });
  // Recreate the earlier on-disk boundary deterministically, without touching
  // the interrupted receipt or racing the source and registration writes.
  unlinkSync(f.wants);
  unlinkSync(f.service.unit);
  assert.ok(lstatSync(f.service.unitSource).isFile());
  const before = snapshot(f.dir);
  const blocked = command(f, "rollback", digest, { managerDrift: true });
  assert.equal(blocked.status, 1);
  assert.deepEqual(blocked.body.calls.map(([call]) => call), ["absent"]);
  assert.deepEqual(snapshot(f.dir), before);

  const recovered = command(f, "rollback", digest);
  assert.equal(recovered.status, 0, JSON.stringify(recovered.body.error));
  const registration = { unit: f.service.unit, unitSource: f.service.unitSource };
  assert.deepEqual(recovered.body.calls, [
    ["absent", { ...registration, allowExistingSource: true }], ["absent", registration],
  ]);
  assertRemoved(f);
  assert.equal(lstatSync(f.openCodeConfig, { throwIfNoEntry: false }), undefined);
});

test("pending fresh rollback recognizes a newly published Herdr binary", (t) => {
  const f = fixture(t, { herdr: true });
  const { digest } = plan(f);
  command(f, "apply", digest, { crash: true });
  const asset = join(f.herdrHome, "mods/waystation-chrome/fonts/IMFellEnglishSC-Regular.ttf");
  const receipt = JSON.parse(readFileSync(f.receipt, "utf8"));
  assert.equal(receipt.phase, "applying");
  const planned = receipt.transaction.herdr.changes.find(({ path }) => path === asset);
  assert.equal(planned.before, null);
  // Model the next interruption boundary: the asset rename committed but
  // the remaining Herdr files and final receipt update did not.
  const temporary = join(dirname(asset), "fixture-pending-asset");
  write(temporary, Buffer.from(planned.after.bytes, "base64"), planned.after.mode);
  renameSync(temporary, asset);
  assert.equal(lstatSync(asset).nlink, 1);
  const rolledBack = command(f, "rollback", digest);
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
  assert.equal(lstatSync(asset, { throwIfNoEntry: false }), undefined);
  assertRemoved(f);
});
