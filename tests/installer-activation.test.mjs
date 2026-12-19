import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import jsonc from "jsonc-parser";
import { assertWickInstalled, assertWickRemoved, wickPaths, writeWickPayload } from "./installer-wick-fixtures.mjs";

const installer = fileURLToPath(new URL("../scripts/waystation-install.mjs", import.meta.url));
const lifecycleModule = new URL("../scripts/waystation-lifecycle.mjs", import.meta.url);
const currentVersion = "2.3.3";
const nextVersion = "2.3.4";
const unitSecret = "fixture-only-inline-unit-credential";
const pluginSecret = "fixture-only-plugin-option";
const authSecret = "fixture-only-opencode-auth-credential";
const waystationService = { url: "https://waystation.fixture.invalid", project: "fixture" };

function write(path, contents, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, contents, { mode });
}

function writeJson(path, value) {
  write(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeApp(dir, version, marker, { magazineCli = false } = {}) {
  const bin = {
    waystation: "./bin/waystation.mjs",
    "waystation-service": "./bin/waystation-service.mjs",
    ...(version === nextVersion ? {} : { "waystation-backup": "./bin/waystation-backup.mjs" }),
    "waystation-migrate": "./bin/waystation-migrate.mjs",
    ...(version === nextVersion ? { "waystation-herdr": "./bin/waystation-herdr.mjs" } : {}),
    ...(magazineCli ? { "waystation-magazine": "./bin/waystation-magazine.mjs" } : {}),
  };
  const exports = { ".": "./src/server.mjs", "./tui": "./src/tui.tsx" };
  writeJson(join(dir, "package.json"), { name: "the-waystation", version, type: "module", bin, exports });
  const scripts = version === nextVersion ? ["scripts/waystation-nightly.mjs"] : [];
  for (const entry of [...Object.values(bin), ...Object.values(exports), ...scripts]) {
    write(join(dir, entry), `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "executed fixture app");
process.exit(99);
`, 0o700);
  }
}

function writeHerdrPayload(dir) {
  writeJson(join(dir, "layouts/waystation.json"), { id: "root", type: "row", children: [] });
  const assets = {
    "waystation-activity": ["activity.js", "cached-icons.js", "icons/inbox.svg", "icons/play.svg"],
    "waystation-chrome": [
      "approved-a5.svg", "fonts/IMFellEnglishSC-Regular.ttf", "fonts/OFL-IMFellEnglishSC.txt",
      "fonts/OFL-SourceSans3.txt", "fonts/SourceSans3-Bold.ttf", "fonts/SourceSans3-Medium.ttf",
      "fonts/SourceSans3-Regular.ttf", "fonts/SourceSans3-SemiBold.ttf",
    ],
    "waystation-creations": [
      "LICENSE", "PROVENANCE.md", "agents.js", "cached-icons.js", "creation-cli.js", "linked-projects.js", "menus.js",
      "observation-cli.js", "observation-sidebar.js", "observations.js", "project-icon.js", "sidebar.js", "spaces.js",
      "wick-cli.js", "wick-sidebar.js", "icons/cube.svg", "icons/binoculars.svg", "icons/compass-star.svg",
      "icons/book-open.svg",
    ],
    "wick-dashboard": [],
  };
  for (const [name, files] of Object.entries(assets)) {
    const mod = join(dir, "mods", name);
    writeJson(join(mod, "mod.json"), { place: "none" });
    write(join(mod, "main.js"), "export {};\n");
    for (const file of files) write(join(mod, file), `Fixture: ${file}\n`);
  }
}

function writeOpenCodeConfig(path, ...plugins) {
  write(path, `{
  // Keep the unrelated entry, comments, options, and trailing commas.
  "plugins": [
    "fixture-unrelated-plugin",
    ${plugins.join(",\n    ")},
  ],
}
`);
}

function fixture(t, form = "string", { magazineCli = false } = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-activation-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const configHome = join(home, ".config");
  const dataHome = join(home, ".local/share");
  const runtimeDir = join(dir, "run");
  const artifact = join(dir, "releases", `the-waystation-${nextVersion}`);
  const config = join(dir, "host.json");
  const appDir = join(dataHome, "waystation/app");
  const nextAppDir = join(artifact, "app");
  const openCodeConfig = join(configHome, "explicit/opencode.jsonc");
  const herdrHome = join(configHome, "herdr-app");
  const cli = join(home, ".local/bin/waystation");
  const currentCli = join(appDir, "bin/waystation.mjs");
  const service = {
    unit: join(configHome, "systemd/user/waystation.service"),
    unitSource: join(home, ".dotfiles/systemd/user/waystation.service"),
    runtimeDir,
    store: join(dataHome, "waystation/checkout/data"),
    socket: join(runtimeDir, "waystation/service.sock"),
    ingress: "tailscale",
  };
  writeJson(config, { appDir, openCodeConfig, herdrHome, service, activation: { cli }, waystationService });

  const marker = join(dir, "unexpected-command");
  writeApp(appDir, currentVersion, marker);
  writeApp(nextAppDir, nextVersion, marker, { magazineCli });
  writeHerdrPayload(join(artifact, "herdr"));
  writeJson(join(herdrHome, "layouts/main.json"), { id: "stock-layout" });

  const packagePath = JSON.stringify(appDir);
  const legacyTransport = `"store": ${JSON.stringify(service.store)}, "serviceSocket": ${JSON.stringify(service.socket)}`;
  const managedEntry = form === "object"
    ? `{ "package": ${packagePath}, "options": { "token": "${pluginSecret}", "enabled": true, ${legacyTransport}, }, }`
    : packagePath;
  writeOpenCodeConfig(openCodeConfig, managedEntry);
  // Discovery of the default config must not override the explicit host setting.
  const defaultConfig = join(configHome, "opencode/opencode.jsonc");
  const auth = join(dataHome, "opencode/auth.json");
  writeOpenCodeConfig(defaultConfig, '"the-waystation@2.3.3"');
  writeJson(auth, { fixture: { key: authSecret } });

  write(service.unitSource, [
    "[Service]",
    [
      "ExecStart=/usr/bin/env -i",
      `WAYSTATION_STORE=${service.store}`,
      "WAYSTATION_SOCKET=%t/waystation/service.sock",
      `WAYSTATION_INGRESS=${service.ingress}`,
      "WAYSTATION_APPLICATION_WRITE=1",
      "WAYSTATION_OBSERVATION_WRITE=1",
      `FIXTURE_CREDENTIAL=${unitSecret}`,
      process.execPath,
      join(appDir, "bin/waystation-service.mjs"),
    ].join(" "),
    "",
  ].join("\n"));
  mkdirSync(dirname(service.unit), { recursive: true, mode: 0o700 });
  symlinkSync(service.unitSource, service.unit);
  mkdirSync(dirname(service.socket), { recursive: true, mode: 0o700 });
  write(join(service.store, "epoch"), "fixture-store-epoch\n");
  mkdirSync(dirname(cli), { recursive: true, mode: 0o700 });
  symlinkSync(currentCli, cli);

  const path = join(dir, "fixture-bin");
  for (const command of ["curl", "gh", "herdr", "npm", "opencode", "sudo", "systemctl", "tailscale", "wget"]) {
    write(join(path, command), `#!/bin/sh\nprintf '%s\\n' '${command}' >> '${marker}'\nexit 99\n`, 0o700);
  }
  symlinkSync("/usr/bin/flock", join(path, "flock"));
  const tmp = join(dir, "tmp");
  const callerRuntime = join(dir, "caller-run");
  mkdirSync(tmp, { mode: 0o700 });
  mkdirSync(callerRuntime, { mode: 0o700 });
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_RUNTIME_DIR: callerRuntime,
    HERDR_APP_HOME: herdrHome,
    PATH: path,
    TMPDIR: tmp,
  };
  return { dir, artifact, config, env, appDir, nextAppDir, openCodeConfig, cli, service, auth, defaultConfig, herdrHome };
}

function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  // Ignore atime so inspection itself is not mistaken for a write.
  const meta = [stat.ino, stat.mode, stat.uid, stat.gid, stat.mtimeNs, stat.ctimeNs];
  if (stat.isDirectory()) {
    return [meta, readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))])];
  }
  if (stat.isSymbolicLink()) return [meta, readlinkSync(path)];
  return [meta, createHash("sha256").update(readFileSync(path)).digest("hex")];
}

function assertNoCredentials(...output) {
  const leakedCredential = output.some((stream) =>
    [unitSecret, pluginSecret, authSecret].some((secret) => stream?.includes(secret)));
  assert.equal(leakedCredential, false, "installer must not echo credentials or plugin options");
}

function fixtureNode(f, args, input) {
  const result = spawnSync(process.execPath, args, {
    cwd: f.dir,
    env: f.env,
    input,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  assertNoCredentials(result.stdout, result.stderr);
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  let body;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    assert.fail(`installer must emit JSON on stdout (status ${result.status}, stderr ${JSON.stringify(result.stderr.slice(0, 500))})`);
  }
  return { status: result.status, body };
}

function plan(f) {
  const before = snapshot(f.dir);
  const result = fixtureNode(f, [installer, "plan", "--artifact", f.artifact, "--config", f.config]);
  assert.deepEqual(snapshot(f.dir), before, "preview must not change the fixture or run host commands");
  return result;
}

function assertDrift({ status, body }, path) {
  assert.ok(Number.isInteger(status) && status > 0, "drift must block the preview");
  assert.ok(Array.isArray(body.errors), "blocked preview must report structured errors");
  assert.ok(body.errors.some((error) => error.code === "target_drift" && error.path === path),
    `expected target_drift for ${path}`);
}

function existingBackup(f) {
  const path = join(dirname(f.cli), "waystation-backup");
  const rawTarget = "../lib/node_modules/the-waystation/bin/waystation-backup.mjs";
  const packageLink = join(f.env.HOME, ".local/lib/node_modules/the-waystation");
  const previousApp = join(f.dir, "releases/the-waystation-2.3.2/app");
  const previousEntry = join(previousApp, "bin/waystation-backup.mjs");
  writeApp(previousApp, "2.3.2", join(f.dir, "unexpected-command"));
  mkdirSync(dirname(packageLink), { recursive: true, mode: 0o700 });
  symlinkSync(previousApp, packageLink);
  symlinkSync(rawTarget, path);
  return { path, rawTarget, packageLink, previousApp, previousEntry };
}

function optInBackup(f, path) {
  const host = JSON.parse(readFileSync(f.config, "utf8"));
  writeJson(f.config, { ...host, activation: { ...host.activation, backupCli: path } });
}

for (const form of ["string", "object"]) {
  test(`activation preview identifies the linked upgrade from a ${form} OpenCode plugin entry`, (t) => {
    const f = fixture(t, form);
    const { status, body } = plan(f);
    assert.equal(status, 0);
    assert.equal(body.activation.current.appDir, f.appDir);
    assert.equal(body.activation.current.version, currentVersion);
    assert.equal(body.activation.next.appDir, f.nextAppDir);
    assert.equal(body.activation.next.version, nextVersion);
    assert.ok(Array.isArray(body.activation.components));
    for (const component of ["service", "cli", "opencode"]) {
      assert.ok(body.activation.components.includes(component), `preview must list ${component}`);
    }
  });
}

test("activation refuses to update an existing managed client without an approved origin", (t) => {
  const f = fixture(t);
  const host = JSON.parse(readFileSync(f.config, "utf8"));
  delete host.waystationService;
  writeJson(f.config, host);
  const { status, body } = plan(f);
  assert.notEqual(status, 0, JSON.stringify(body));
  assert.match(JSON.stringify(body.errors), /waystationService|HTTPS origin/i);
});

test("upgrade without an origin can still update the daemon and local admin CLI alone", (t) => {
  const f = lifecycleFixture(t);
  const host = JSON.parse(readFileSync(f.config, "utf8"));
  delete host.waystationService;
  writeJson(f.config, host);
  const unrelated = '{ "plugins": ["fixture-unrelated-plugin"] }\n';
  write(f.openCodeConfig, unrelated);
  const { status, body } = plan(f);
  assert.equal(status, 0, JSON.stringify(body.errors));
  assert.ok(!body.activation.components.includes("opencode"));
  const approve = body.activation.digest;
  const applied = lifecycle(f, "apply", { approve, publicCommand: true });
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.equal(readlinkSync(f.cli), join(f.nextAppDir, "bin/waystation.mjs"));
  assert.equal(readFileSync(f.openCodeConfig, "utf8"), unrelated);
  assert.equal(lifecycle(f, "rollback", { approve, publicCommand: true }).status, 0);
  assert.equal(readlinkSync(f.cli), f.before.cli);
  assert.equal(readFileSync(f.openCodeConfig, "utf8"), unrelated);
});

test("activation digest binds the explicit desktop origin and project", (t) => {
  const f = fixture(t);
  const initial = approvedDigest(f);
  const host = JSON.parse(readFileSync(f.config, "utf8"));
  for (const override of [{ url: "https://other.fixture.invalid" }, { project: "other" }]) {
    writeJson(f.config, { ...host, waystationService: { ...waystationService, ...override } });
    assert.notEqual(approvedDigest(f), initial);
  }
});

test("activation preview rejects duplicate managed OpenCode plugin entries", (t) => {
  const f = fixture(t);
  const packagePath = JSON.stringify(f.appDir);
  writeOpenCodeConfig(f.openCodeConfig, packagePath, `{ "package": ${packagePath} }`);
  assertDrift(plan(f), f.openCodeConfig);
});

test("activation preview rejects a foreign Waystation OpenCode plugin entry", (t) => {
  const f = fixture(t);
  writeOpenCodeConfig(f.openCodeConfig, JSON.stringify(f.appDir), '"the-waystation@2.3.3"');
  assertDrift(plan(f), f.openCodeConfig);
});

test("activation preview rejects an explicit OpenCode Waystation disable marker", (t) => {
  const f = fixture(t);
  writeOpenCodeConfig(f.openCodeConfig, JSON.stringify(f.appDir), '"-waystation"');
  assertDrift(plan(f), f.openCodeConfig);
});

for (const kind of ["wrapper", "foreign symlink"]) {
  test(`activation preview rejects a CLI ${kind}`, (t) => {
    const f = fixture(t);
    unlinkSync(f.cli);
    if (kind === "wrapper") {
      write(f.cli, `#!/bin/sh\nexec '${join(f.appDir, "bin/waystation.mjs")}' "$@"\n`, 0o700);
    } else {
      const foreignBin = join(f.dir, "foreign/waystation");
      write(foreignBin, "#!/bin/sh\nexit 99\n", 0o700);
      symlinkSync(foreignBin, f.cli);
    }
    assertDrift(plan(f), f.cli);
  });
}

function optInMagazine(f, magazineSocket) {
  const host = JSON.parse(readFileSync(f.config, "utf8"));
  writeJson(f.config, { ...host, service: { ...host.service, magazineSocket } });
}

function lifecycleFixture(t, { herdr = false, backup = false, magazine = false, wickDaily = false } = {}) {
  const f = fixture(t, "object", { magazineCli: magazine });
  const herdrActivation = herdr ? configureHerdrActivation(f) : undefined;
  if (wickDaily) {
    const host = JSON.parse(readFileSync(f.config, "utf8"));
    writeJson(f.config, { ...host, activation: { ...host.activation, wickDaily } });
    writeWickPayload(write, f.nextAppDir, join(f.dir, "unexpected-command"));
  }
  const backupActivation = backup ? existingBackup(f) : undefined;
  if (backupActivation) optInBackup(f, backupActivation.path);
  const magazineSocket = magazine ? join(dirname(f.service.socket), "magazine.sock") : undefined;
  if (magazine) optInMagazine(f, magazineSocket);
  const receipt = join(f.env.XDG_STATE_HOME, "waystation/receipts/upgrade.json");
  mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 });
  const before = {
    unit: readFileSync(f.service.unitSource),
    unitLink: snapshot(f.service.unit),
    openCode: readFileSync(f.openCodeConfig),
    cli: readlinkSync(f.cli),
  };
  const untouched = [
    f.config, f.auth, f.defaultConfig, ...(herdrActivation?.unrelated ?? [f.herdrHome]),
    f.service.store, f.artifact, f.appDir, f.env.TMPDIR,
    ...(backupActivation ? [backupActivation.packageLink, backupActivation.previousApp] : []),
  ].map((path) => [path, snapshot(path)]);
  return { ...f, receipt, before, untouched, herdrActivation, backupActivation, magazineSocket };
}

function approvedDigest(f) {
  const { status, body } = plan(f);
  assert.equal(status, 0, "a read-only activation preview must succeed before apply");
  assert.match(body.activation.digest, /^[0-9a-f]{64}$/);
  return body.activation.digest;
}

const restartEdit = "// User edit while the injected runtime was restarting\n";

function lifecycleDriver(f, command, {
  approve, failRestart = false, editDuringRestart = false, pauseAtRestart = false, failReadiness = false,
  publicCommand = false, failPreflight = false, activationFailures = [], editDuringVerify = false,
  deploymentPins = [], failDeploymentPins = false, unsafeWick = false,
} = {}) {
  assert.ok(lstatSync(lifecycleModule, { throwIfNoEntry: false })?.isFile(),
    "Missing installer upgrade transaction boundary: scripts/waystation-lifecycle.mjs");
  const args = { config: f.config, receipt: f.receipt, approve };
  if (command === "apply") args.artifact = f.artifact;
  const argv = [command, "--config", f.config, "--receipt", f.receipt, "--approve", approve];
  if (command === "apply") argv.push("--artifact", f.artifact);
  const observesHerdr = f.herdrActivation !== undefined;
  return `
    import assert from "node:assert/strict";
    import { spawnSync } from "node:child_process";
    import { createHash } from "node:crypto";
    import { appendFileSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
    import { join } from "node:path";
    import { applyUpgrade, rollbackUpgrade } from ${JSON.stringify(lifecycleModule.href)};
    import { PlanError, runInstaller, serviceUpgradeLock } from ${JSON.stringify(pathToFileURL(installer).href)};
    ${snapshot.toString()}
    ${snapshotToken.toString()}
    const herdrUnchanged = () =>
      snapshotToken(${JSON.stringify(f.herdrHome)}) === ${JSON.stringify(f.herdrActivation?.beforeToken)};
    const operations = [];
    const rotation = ${JSON.stringify(f.rotation ?? null)};
    const rotationChecks = [];
    let restarts = 0;
    let readinessChecks = 0;
    let activations = 0;
    let activated = false;
    const activationFailures = ${JSON.stringify(activationFailures)};
    const runtime = {
      ${publicCommand ? `
      async inspectUserUnit(target) { operations.push(["inspect", target]); },
      async inspectWickDaily(target, { allowScheduled } = {}) {
        operations.push(["inspect-wick-daily", target]);
        assert.deepEqual(target, ${JSON.stringify({ servicePath: wickPaths(f).unit, timerPath: wickPaths(f).timer })});
        if (${unsafeWick}) throw new PlanError("runtime_unit_drift", target.timerPath, "fixture: Wick timer active");
        if (allowScheduled === true) return { scheduled: false };
      },
      async verifyUserUnit(target) {
        operations.push(["verify", target]);
        await Promise.resolve();
        if (${failPreflight}) {
          throw Object.assign(new Error("fixture: old service not ready"),
            { code: "runtime_service_unverified", path: target.unit });
        }
        if (${editDuringVerify}) {
          appendFileSync(${JSON.stringify(f.openCodeConfig)}, ${JSON.stringify(restartEdit)});
        }
      },
      async activateUserUnit(target) {
        operations.push(["activate", target, readlinkSync(${JSON.stringify(f.cli)})]);
        const code = activationFailures[activations++];
        if (code) {
          throw new PlanError(code, ${JSON.stringify(`/fixture/${authSecret}`)},
            ${JSON.stringify(`fixture: unverified service argv contains ${unitSecret}`)});
        }
        activated = true;
      },
      async deploymentPins() {
        if (rotation !== null) {
          const lock = serviceUpgradeLock(${JSON.stringify(f.service.unitSource)});
          const { status } = spawnSync("flock", ["-n", "-E", "73", lock, "/usr/bin/true"]);
          rotationChecks.push({
            activated, lockStatus: status,
            phase: JSON.parse(readFileSync(${JSON.stringify(f.receipt)}, "utf8")).phase,
            oldPairPresent: rotation.every((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined),
          });
        }
        if (${failDeploymentPins}) throw new Error("fixture: nightly deployment pin unavailable");
        return ${JSON.stringify(deploymentPins)};
      },
      ` : ""}
      reloadUserManager() { operations.push(["reload"]); },
      async restartUserUnit(unit) {
        const target = readlinkSync(${JSON.stringify(f.cli)});
        operations.push(["restart", unit, target, ...(${observesHerdr} ? [herdrUnchanged()] : [])]);
        await Promise.resolve();
        if (${pauseAtRestart}) {
          await new Promise(() => {
            process.on("message", () => {});
            process.send({ event: "restart", target });
          });
        }
        if (${editDuringRestart}) {
          appendFileSync(${JSON.stringify(f.openCodeConfig)}, ${JSON.stringify(restartEdit)});
        }
        if (++restarts === 1 && ${failRestart}) throw new Error("fixture: restart failed");
      },
      ${observesHerdr && !publicCommand ? `
      async verifyUserUnit({ unit, unitSource, node, entrypoint, socket }) {
        const check = ++readinessChecks;
        await new Promise((resolve) => setImmediate(resolve));
        operations.push(["verify", { unit, unitSource, node, entrypoint, socket }, herdrUnchanged()]);
        if (check === 1 && ${failReadiness}) throw new Error("fixture: service not ready");
      },
      ` : ""}
    };
    try {
      const run = ${command === "apply" ? "applyUpgrade" : "rollbackUpgrade"};
      const result = ${publicCommand ? `await runInstaller(${JSON.stringify(argv)}, { createRuntime: () => runtime })`
        : `await run(${JSON.stringify(args)}, runtime)`};
      console.log(JSON.stringify({ result, operations, ...(rotation === null ? {} : { rotationChecks }) }));
    } catch (error) {
      console.log(JSON.stringify({
        error: { code: error.code, path: error.path, message: error.message }, operations,
        ...(rotation === null ? {} : { rotationChecks }),
      }));
      process.exitCode = 1;
    }
  `;
}

function lifecycle(f, command, options) {
  // Import and inject at the module boundary inside the fixture's isolated environment.
  return fixtureNode(f, ["--input-type=module", "-"], lifecycleDriver(f, command, options));
}

async function killPublisherAtRestart(f, approve) {
  const input = lifecycleDriver(f, "apply", { approve, pauseAtRestart: true });
  const child = spawn(process.execPath, ["--input-type=module", "-"], {
    cwd: f.dir,
    env: f.env,
    timeout: 5000,
    killSignal: "SIGKILL",
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  let marker;
  let killedAtRestart = false;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
  child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdin.once("error", reject);
    child.once("message", (message) => {
      marker = message;
      killedAtRestart = child.kill("SIGKILL");
    });
    child.once("close", (status, signal) => resolve({ status, signal }));
  });
  child.stdin.end(input);
  const { status, signal } = await closed;
  assertNoCredentials(stdout, stderr, marker?.target);
  assert.ok(killedAtRestart, `expected runtime restart marker before exit (status ${status}, signal ${signal})`);
  assert.equal(signal, "SIGKILL");
  assert.equal(marker.event, "restart");
  assert.equal(marker.target, join(f.nextAppDir, "bin/waystation.mjs"),
    "the disposable child must reach restart with the new CLI before being killed");
}

function assertUnrelatedState(f) {
  for (const [path, before] of f.untouched) {
    assert.deepEqual(snapshot(path), before, `upgrade must not change ${path}`);
  }
  assert.deepEqual(snapshot(f.service.unit), f.before.unitLink, "unit registration link must not be replaced");
  assert.equal(lstatSync(join(f.dir, "unexpected-command"), { throwIfNoEntry: false }), undefined,
    "lifecycle must not call real host commands or launch the fixture application");
}

function assertRestored(f) {
  assert.equal(readFileSync(f.service.unitSource).equals(f.before.unit), true, "restore original unit bytes");
  assert.equal(readFileSync(f.openCodeConfig).equals(f.before.openCode), true, "restore original JSONC bytes");
  assert.equal(readlinkSync(f.cli), f.before.cli);
  assertUnrelatedState(f);
}

function restartProtocol(f, cliTarget) {
  return [["reload"], ["restart", basename(f.service.unit), cliTarget]];
}

test("installer applies and rolls back only the approved linked upgrade", (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  const applied = lifecycle(f, "apply", { approve });
  assert.equal(applied.status, 0);
  const nextCli = join(f.nextAppDir, "bin/waystation.mjs");
  assert.deepEqual(applied.body.operations, restartProtocol(f, nextCli));
  assert.equal(readlinkSync(f.cli), nextCli);
  const entry = "bin/waystation-service.mjs";
  const expectedUnit = f.before.unit.toString("utf8").replace(join(f.appDir, entry), join(f.nextAppDir, entry));
  assert.equal(readFileSync(f.service.unitSource).equals(Buffer.from(expectedUnit)), true,
    "change only the service entrypoint, preserving settings, credentials, and all other unit bytes");
  const config = readFileSync(f.openCodeConfig, "utf8");
  assert.match(config, /\/\/ Keep the unrelated entry, comments, options, and trailing commas\./);
  assert.deepEqual(jsonc.parse(config), {
    plugins: ["fixture-unrelated-plugin", {
      package: f.nextAppDir,
      options: { token: pluginSecret, enabled: true, serviceUrl: waystationService.url, project: waystationService.project },
    }],
  });
  assertUnrelatedState(f);
  const receipt = lstatSync(f.receipt);
  assert.ok(receipt.isFile() && (receipt.mode & 0o077) === 0, "receipt must be a private regular file");

  const rolledBack = lifecycle(f, "rollback", { approve });
  assert.equal(rolledBack.status, 0);
  assert.deepEqual(rolledBack.body.operations, restartProtocol(f, f.before.cli));
  assertRestored(f);
});

test("installer refuses rollback with an approval other than the original preview digest", (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  assert.equal(lifecycle(f, "apply", { approve }).status, 0);
  const wrongApproval = (approve[0] === "0" ? "1" : "0") + approve.slice(1);
  const before = snapshot(f.dir);

  const rolledBack = lifecycle(f, "rollback", { approve: wrongApproval });
  assert.equal(rolledBack.status, 1);
  assert.equal(rolledBack.body.error.code, "approval_drift");
  assert.deepEqual(rolledBack.body.operations, []);
  assert.deepEqual(snapshot(f.dir), before, "a wrong approval must not change targets or the receipt");
});

test("installer refuses rollback after an intervening OpenCode configuration edit", (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  assert.equal(lifecycle(f, "apply", { approve }).status, 0);
  const edited = Buffer.concat([readFileSync(f.openCodeConfig), Buffer.from("// User edit after activation\n")]);
  write(f.openCodeConfig, edited);
  const before = snapshot(f.dir);
  const rolledBack = lifecycle(f, "rollback", { approve });
  assert.equal(rolledBack.status, 1);
  assert.equal(rolledBack.body.error.code, "target_drift");
  assert.equal(rolledBack.body.error.path, f.openCodeConfig);
  assert.deepEqual(rolledBack.body.operations, []);
  assert.deepEqual(snapshot(f.dir), before, "rollback drift must not change any component or its receipt");
});

test("installer restores the previous linked upgrade state if service restart fails", (t) => {
  const f = lifecycleFixture(t);
  const applied = lifecycle(f, "apply", { approve: approvedDigest(f), failRestart: true });
  assert.equal(applied.status, 1);
  assert.equal(applied.body.error.code, "activation_failed");
  assert.deepEqual(applied.body.operations, [
    ...restartProtocol(f, join(f.nextAppDir, "bin/waystation.mjs")),
    ...restartProtocol(f, f.before.cli),
  ]);
  assertRestored(f);
});

test("installer recovers a pending upgrade receipt after publisher process death", async (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  await killPublisherAtRestart(f, approve);
  assert.ok(lstatSync(f.receipt).isFile(), "the process must leave a recovery receipt");

  const rolledBack = lifecycle(f, "rollback", { approve });
  assert.equal(rolledBack.status, 0, "a dead publisher must not block rollback of its receipt");
  assert.deepEqual(rolledBack.body.operations, restartProtocol(f, f.before.cli));
  assertRestored(f);
});

test("installer refuses rollback when only the recorded upgrade phase is changed", (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  assert.equal(lifecycle(f, "apply", { approve }).status, 0);
  const receipt = JSON.parse(readFileSync(f.receipt, "utf8"));
  assert.equal(receipt.phase, "applied");
  receipt.phase = "rolling_back";
  writeJson(f.receipt, receipt);
  const before = snapshot(f.dir);

  const rolledBack = lifecycle(f, "rollback", { approve });
  assert.equal(rolledBack.status, 1);
  assert.equal(rolledBack.body.error.code, "receipt_invalid");
  assert.equal(rolledBack.body.error.path, f.receipt);
  assert.deepEqual(rolledBack.body.operations, []);
  assert.deepEqual(snapshot(f.dir), before, "phase corruption must block before writes");
});

for (const kind of ["missing", "replaced"]) {
  test(`installer refuses rollback when the previous release is ${kind}`, (t) => {
    const f = lifecycleFixture(t);
    const approve = approvedDigest(f);
    assert.equal(lifecycle(f, "apply", { approve }).status, 0);
    if (kind === "missing") renameSync(f.appDir, join(f.dir, "retired-release"));
    else write(f.before.cli, "#!/usr/bin/env node\nprocess.exit(98);\n");
    const before = snapshot(f.dir);

    const rolledBack = lifecycle(f, "rollback", { approve });
    assert.equal(rolledBack.status, 1, "rollback must not point targets at an unverified previous release");
    assert.equal(rolledBack.body.error.code, "target_drift");
    assert.ok(rolledBack.body.error.path === f.appDir || rolledBack.body.error.path?.startsWith(`${f.appDir}/`),
      "drift must identify the previous release");
    assert.deepEqual(rolledBack.body.operations, []);
    assert.deepEqual(snapshot(f.dir), before, "previous-release drift must block before writes");
  });
}

for (const command of ["apply", "rollback"]) {
  test(`installer ${command} does not report success after drift during restart`, (t) => {
    const f = lifecycleFixture(t);
    const approve = approvedDigest(f);
    if (command === "rollback") assert.equal(lifecycle(f, "apply", { approve }).status, 0);
    const result = lifecycle(f, command, { approve, editDuringRestart: true });

    assert.equal(result.status, 1, "a returning runtime callback is not proof that the targets still match");
    assert.equal(result.body.error.code, command === "apply" ? "activation_failed" : "rollback_failed");
    assert.deepEqual(result.body.operations,
      restartProtocol(f, command === "apply" ? join(f.nextAppDir, "bin/waystation.mjs") : f.before.cli));
    assert.equal(readFileSync(f.openCodeConfig, "utf8").endsWith(restartEdit), true,
      "do not overwrite the intervening edit while compensating");
    assert.ok(lstatSync(f.receipt).isFile(), "partial state must keep a recoverable receipt");
    assertUnrelatedState(f);
  });
}

for (const side of ["old", "staged"]) {
  test(`activation preview rejects a non-executable ${side} CLI`, (t) => {
    const f = fixture(t);
    const cliEntry = join(side === "old" ? f.appDir : f.nextAppDir, "bin/waystation.mjs");
    chmodSync(cliEntry, 0o600);
    const { status, body } = plan(f);
    assert.ok(status > 0, "a regular but non-executable CLI cannot be activated or restored");
    assert.ok(body.errors?.some((error) =>
      ["target_drift", "artifact_incompatible"].includes(error.code) && error.path === cliEntry),
    `expected a blocking diagnostic at ${cliEntry}`);
  });
}

test("installer repeats an approved upgrade to the same artifact without writes or runtime calls", (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  assert.equal(lifecycle(f, "apply", { approve }).status, 0);
  const before = snapshot(f.dir);
  const repeated = lifecycle(f, "apply", { approve });
  assert.equal(repeated.status, 0, "repeating the approved receipt must recognize the active release");
  assert.equal(repeated.body.result.status, "unchanged");
  assert.deepEqual(repeated.body.operations, []);
  assert.deepEqual(snapshot(f.dir), before, "a repeat must leave the receipt and host targets unchanged");
});

test("installer refuses to repeat an approved upgrade after the staged application changes", (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  assert.equal(lifecycle(f, "apply", { approve }).status, 0);
  const manifest = join(f.nextAppDir, "package.json");
  write(manifest, `${readFileSync(manifest, "utf8")}\n`);
  const before = snapshot(f.dir);

  const repeated = lifecycle(f, "apply", { approve });
  assert.equal(repeated.status, 1);
  assert.equal(repeated.body.error.code, "target_drift");
  assert.equal(repeated.body.error.path, f.artifact);
  assert.deepEqual(repeated.body.operations, []);
  assert.deepEqual(snapshot(f.dir), before, "staged application drift must block before writes");
});

function snapshotToken(path) {
  return JSON.stringify(snapshot(path), (_, value) => typeof value === "bigint" ? value.toString() : value);
}

function configureHerdrActivation(f) {
  writeJson(f.config, {
    ...JSON.parse(readFileSync(f.config, "utf8")),
    activation: { cli: f.cli, herdr: true },
  });
  const block = (id, part, size) => ({
    id, type: "block", size, content: { mod: "waystation-creations", props: { part } },
  });
  const wick = block("wick", "wick-sidebar", { px: 32 });
  const upper = {
    id: "sidebar-upper", type: "column", size: { weight: 1 },
    children: [
      block("spaces", "spaces", { weight: 1 }),
      { id: "agents", type: "block", size: { weight: 1 }, content: { mod: "waystation-activity" } },
      block("observations", "observation-sidebar", { px: 168 }),
    ],
  };
  const packaged = {
    id: "root", type: "row", children: [{
      id: "sidebar-lists", type: "column",
      children: [upper, wick],
    }],
  };
  const payload = join(f.artifact, "herdr");
  const layoutPath = "layouts/waystation.json";
  writeJson(join(payload, layoutPath), packaged);
  const installed = structuredClone(packaged);
  installed.title = "Local layout";
  const list = installed.children[0];
  const entries = list.children[0].children;
  list.children = entries;
  Object.assign(entries[0].content.props, {
    localLabel: "Local spaces",
    creationCli: f.cli,
    creationStore: f.service.store,
    wickSocket: f.service.socket,
    observationService: { command: f.cli, args: [], url: "https://old.fixture.invalid" },
  });
  entries.push({ id: "local-note", type: "block", content: { mod: "local" } });
  const oldLayout = Buffer.from(JSON.stringify(installed));
  const layout = join(f.herdrHome, layoutPath);
  write(layout, oldLayout);
  const expectedLayout = structuredClone(installed);
  const expectedChildren = expectedLayout.children[0].children;
  expectedChildren[0].content.props = {
    part: "spaces",
    localLabel: "Local spaces",
    waystationService: {
      command: process.execPath, args: [join(f.nextAppDir, "bin/waystation-herdr.mjs")], ...waystationService,
    },
  };
  expectedChildren.splice(0, 3, { ...upper, children: expectedChildren.slice(0, 3) }, wick);

  const modPath = "mods/waystation-chrome/fonts/IMFellEnglishSC-Regular.ttf";
  const mod = join(f.herdrHome, modPath);
  const oldMod = Buffer.from([0x00, 0xff, 0x01]);
  const nextMod = Buffer.from([0x00, 0xfe, 0x02]);
  write(mod, oldMod, 0o640);
  write(join(payload, modPath), nextMod);

  const wickPath = "mods/waystation-creations/wick-sidebar.js";
  const wickModule = join(f.herdrHome, wickPath);
  const localNote = join(f.herdrHome, "mods/waystation-creations/local-note.txt");
  write(localNote, "User notes inside a managed mod directory\n");
  return {
    layout, oldLayout, expectedLayout, mod, oldMod, nextMod, wickModule,
    nextWickModule: readFileSync(join(payload, wickPath)),
    unrelated: [join(f.herdrHome, "layouts/main.json"), localNote],
    beforeToken: snapshotToken(f.herdrHome),
  };
}

function herdrReadinessProtocol(f) {
  const nextCli = join(f.nextAppDir, "bin/waystation.mjs");
  return [
    ["reload"],
    ["restart", basename(f.service.unit), nextCli, true],
    ["verify", {
      unit: f.service.unit,
      unitSource: f.service.unitSource,
      node: process.execPath,
      entrypoint: join(f.nextAppDir, "bin/waystation-service.mjs"),
      socket: f.service.socket,
    }, true],
  ];
}

test("activation preview lists Herdr actions and binds their inputs into the digest without writes", (t) => {
  const f = lifecycleFixture(t, { herdr: true });
  const { status, body } = plan(f);
  assert.equal(status, 0, JSON.stringify(body.errors));
  assert.ok(body.activation.components.includes("herdr"));
  for (const path of [f.herdrActivation.layout, f.herdrActivation.mod, f.herdrActivation.wickModule]) {
    assert.ok(body.activation.herdrActions.some((action) => action.path === path),
      `preview must list a managed Herdr action for ${path}`);
  }
  assert.match(body.activation.digest, /^[0-9a-f]{64}$/);
  write(f.herdrActivation.mod, Buffer.from([0x00, 0xfd, 0x03]));
  assert.notEqual(approvedDigest(f), body.activation.digest, "approval must bind the installed Herdr bytes");
});

test("Herdr is published only after targeted restart and service readiness, and restored by rollback", (t) => {
  const f = lifecycleFixture(t, { herdr: true });
  const herdr = f.herdrActivation;
  const approve = approvedDigest(f);
  const applied = lifecycle(f, "apply", { approve });
  assert.equal(applied.status, 0, JSON.stringify(applied.body));
  assert.deepEqual(applied.body.operations, herdrReadinessProtocol(f));
  assert.deepEqual(readFileSync(herdr.mod), herdr.nextMod);
  assert.deepEqual(readFileSync(herdr.wickModule), herdr.nextWickModule);
  assert.deepEqual(JSON.parse(readFileSync(herdr.layout, "utf8")), herdr.expectedLayout);
  assertUnrelatedState(f);

  const rolledBack = lifecycle(f, "rollback", { approve });
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body));
  assert.deepEqual(readFileSync(herdr.layout), herdr.oldLayout);
  assert.deepEqual(readFileSync(herdr.mod), herdr.oldMod);
  assert.equal(lstatSync(herdr.mod).mode & 0o777, 0o640);
  assert.equal(lstatSync(herdr.wickModule, { throwIfNoEntry: false }), undefined);
  assertRestored(f);
});

test("readiness failure restores the earlier upgrade components without writing Herdr", (t) => {
  const f = lifecycleFixture(t, { herdr: true });
  const result = lifecycle(f, "apply", { approve: approvedDigest(f), failReadiness: true });
  assert.equal(result.status, 1);
  assert.equal(result.body.error.code, "activation_failed");
  assert.deepEqual(result.body.operations.slice(0, 5), [
    ...herdrReadinessProtocol(f),
    ["reload"],
    ["restart", basename(f.service.unit), f.before.cli, true],
  ]);
  assert.equal(snapshotToken(f.herdrHome), f.herdrActivation.beforeToken);
  assertRestored(f);
});

function publicCommand(f, command, options) {
  return lifecycle(f, command, { ...options, publicCommand: true });
}

function readinessTarget(f, appDir) {
  return { unit: f.service.unit, unitSource: f.service.unitSource, node: process.execPath,
    entrypoint: join(appDir, "bin/waystation-service.mjs"), socket: f.service.socket };
}

for (const dependency of ["Wants=wick-daily.timer", "Requires=wick-daily.service"]) {
  test(`linked Wick Daily plan rejects daemon ${dependency} before any writes`, (t) => {
    const f = lifecycleFixture(t, { herdr: true, wickDaily: true });
    const approve = approvedDigest(f);
    write(f.service.unitSource, `[Unit]\n${dependency}\n\n${f.before.unit.toString("utf8")}`);
    const before = snapshot(f.dir);

    const preview = plan(f);
    assert.equal(preview.status, 1, "the daemon restart must not pull in Wick Daily");
    assert.ok(preview.body.errors?.some(({ path }) => [f.service.unit, f.service.unitSource].includes(path)),
      JSON.stringify(preview.body.errors));
    const applied = publicCommand(f, "apply", { approve });
    assert.equal(applied.status, 1);
    assert.deepEqual(applied.body.operations, [], "rejection must precede manager inspection and restart");
    assert.deepEqual(snapshot(f.dir), before, "rejection must leave the receipt and all deployment targets unchanged");
  });
}

test("linked upgrade installs Wick Daily and refuses verify and rollback after a timer edit", (t) => {
  const f = lifecycleFixture(t, { herdr: true, wickDaily: true });
  const approve = approvedDigest(f);
  const applied = publicCommand(f, "apply", { approve });
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.ok(applied.body.operations.some(([op]) => op === "inspect-wick-daily"));
  assert.deepEqual(applied.body.operations.filter(([op]) => op === "activate"),
    [["activate", readinessTarget(f, f.nextAppDir), join(f.nextAppDir, "bin/waystation.mjs")]]);
  assertWickInstalled(f, f.nextAppDir);
  assertUnrelatedState(f);

  const active = snapshot(f.dir);
  const verified = publicCommand(f, "verify", { approve });
  assert.equal(verified.status, 0, JSON.stringify(verified.body.error));
  assert.equal(verified.body.result.status, "verified");
  assert.deepEqual(snapshot(f.dir), active);

  const { timer } = wickPaths(f);
  const installed = readFileSync(timer);
  write(timer, Buffer.concat([installed, Buffer.from("\n# Operator modification\n")]));
  const changed = snapshot(f.dir);
  for (const name of ["verify", "rollback"]) {
    const result = publicCommand(f, name, { approve });
    assert.equal(result.status, 1);
    assert.equal(result.body.error.code, "target_drift");
    assert.equal(result.body.error.path, timer);
    assert.ok(!result.body.operations.some(([op]) => op === "activate"));
    assert.deepEqual(snapshot(f.dir), changed, `${name} must preserve the drift and receipt`);
  }
  write(timer, installed);
  const recovered = publicCommand(f, "rollback", { approve });
  assert.equal(recovered.status, 0, JSON.stringify(recovered.body.error));
  assertWickRemoved(f);
  assertRestored(f);
  assert.deepEqual(readFileSync(f.herdrActivation.layout), f.herdrActivation.oldLayout);
});

test("managed Wick Daily verify, upgrade and rollback preserve Herdr-generated reader files", async (t) => {
  const previous = lifecycleFixture(t, { herdr: true, wickDaily: true });
  const firstApproval = approvedDigest(previous);
  const first = publicCommand(previous, "apply", { approve: firstApproval });
  assert.equal(first.status, 0, JSON.stringify(first.body.error));
  assertWickInstalled(previous, previous.nextAppDir);

  const { unit, timer, reader } = wickPaths(previous);
  // Herdr check writes these beside the installed reader, not into the release.
  const generated = [
    [join(reader, "gpui-kit.d.ts"), Buffer.from("// Herdr-generated declarations\nexport {};\n")],
    [join(reader, "jsconfig.json"), Buffer.from('{\n  "compilerOptions": { "checkJs": true }\n}\n')],
  ];
  for (const [path, bytes] of generated) write(path, bytes, 0o644);
  const assertGeneratedPreserved = () => {
    for (const [path, bytes] of generated) {
      assert.ok(lstatSync(path).isFile(), `keep ${path} as a regular file`);
      assert.deepEqual(readFileSync(path), bytes, `preserve generated bytes at ${path}`);
    }
  };
  const installed = snapshot(previous.dir);
  const verified = publicCommand(previous, "verify", { approve: firstApproval });
  assert.equal(verified.status, 0, JSON.stringify(verified.body.error));
  assert.equal(verified.body.result.status, "verified");
  assertGeneratedPreserved();
  assert.deepEqual(snapshot(previous.dir), installed, "verify must not write");

  const artifact = join(previous.dir, "releases/next-wick-release");
  const nextAppDir = join(artifact, "app");
  cpSync(previous.artifact, artifact, { recursive: true });
  write(join(nextAppDir, "wick-daily/wick-reader/main.js"), "// updated fixture Wick reader\nexport {};\n");
  const config = join(previous.dir, "next-host.json");
  const host = JSON.parse(readFileSync(previous.config, "utf8"));
  writeJson(config, { ...host, appDir: previous.nextAppDir });
  const f = {
    ...previous, config, artifact, nextAppDir, appDir: previous.nextAppDir,
    receipt: join(dirname(previous.receipt), "next-upgrade.json"),
  };
  const unknown = join(reader, "unrecognized.d.ts");
  for (const [name, path, contents] of [
    ["rejects an unknown reader file", unknown, null],
    ...generated.map(([path, bytes]) => [`rejects a symlink at ${basename(path)}`, path, bytes]),
  ]) {
    await t.test(name, () => {
      const outside = join(f.dir, "generated-reader-link-target");
      if (contents) {
        write(outside, contents, 0o644);
        unlinkSync(path);
        symlinkSync(outside, path);
      } else {
        write(path, "export {};\n");
      }
      try {
        const changed = snapshot(f.dir);
        const isReaderDrift = (error) => error?.code === "target_drift" &&
          (error.path === path || error.path === reader);
        const preview = plan(f);
        assert.equal(preview.status, 1);
        assert.ok(preview.body.errors?.some(isReaderDrift), JSON.stringify(preview.body.errors));
        for (const command of ["verify", "rollback"]) {
          const result = publicCommand(previous, command, { approve: firstApproval });
          assert.equal(result.status, 1);
          assert.ok(isReaderDrift(result.body.error), JSON.stringify(result.body.error));
          assert.deepEqual(result.body.operations, []);
          assert.deepEqual(snapshot(f.dir), changed, `${command} must preserve the unsafe entry and receipt`);
        }
      } finally {
        rmSync(path, { force: true });
        if (contents) {
          unlinkSync(outside);
          write(path, contents, 0o644);
        }
      }
    });
  }
  const approve = approvedDigest(f);
  const tracked = [unit, timer, join(reader, "mod.json"), join(reader, "main.js"),
    f.service.unitSource, f.openCodeConfig, f.herdrActivation.layout];
  const before = tracked.map((path) => readFileSync(path));
  const safeState = snapshot(f.dir);
  const blocked = publicCommand(f, "apply", { approve, unsafeWick: true });
  assert.equal(blocked.status, 1);
  assert.equal(blocked.body.error.code, "runtime_unit_drift");
  assert.equal(blocked.body.error.path, timer);
  assert.ok(blocked.body.operations.some(([op]) => op === "inspect-wick-daily"));
  assert.ok(!blocked.body.operations.some(([op]) => op === "activate"));
  assert.deepEqual(snapshot(f.dir), safeState, "active managed Wick must not be replaced");

  const applied = publicCommand(f, "apply", { approve });
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.deepEqual(applied.body.operations.filter(([op]) => op === "activate"),
    [["activate", readinessTarget(f, f.nextAppDir), join(f.nextAppDir, "bin/waystation.mjs")]]);
  assertWickInstalled(f, f.nextAppDir);
  assertGeneratedPreserved();
  assert.equal(readlinkSync(f.cli), join(f.nextAppDir, "bin/waystation.mjs"));

  const rolledBack = publicCommand(f, "rollback", { approve });
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
  assertWickInstalled(f, previous.nextAppDir);
  assertGeneratedPreserved();
  assert.deepEqual(tracked.map((path) => readFileSync(path)), before);
  assert.equal(readlinkSync(f.cli), join(previous.nextAppDir, "bin/waystation.mjs"));
  assertUnrelatedState(previous);
});

test("linked magazine opt-in is planned, activated, verified and rolled back", (t) => {
  const f = lifecycleFixture(t, { magazine: true });
  const { status, body } = plan(f);
  assert.equal(status, 0, JSON.stringify(body.errors));
  assert.ok(JSON.stringify(body).includes(f.magazineSocket), "preview must identify the opted-in socket");
  const approve = body.activation.digest;
  const registration = { unit: f.service.unit, unitSource: f.service.unitSource };
  const oldTarget = readinessTarget(f, f.appDir);
  const newTarget = { ...readinessTarget(f, f.nextAppDir), magazineSocket: f.magazineSocket };
  const applied = publicCommand(f, "apply", { approve });
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.deepEqual(applied.body.operations, [
    ["inspect", registration], ["verify", oldTarget], ["activate", newTarget, join(f.nextAppDir, "bin/waystation.mjs")],
  ]);

  const unit = readFileSync(f.service.unitSource, "utf8");
  const assignments = [...unit.matchAll(/ WAYSTATION_MAGAZINE_SOCKET=(\S+)/g)];
  assert.equal(assignments.length, 1, "the inline ExecStart must assign the magazine socket once");
  assert.equal(assignments[0][1].replace(/^%t(?=\/)/, f.service.runtimeDir), f.magazineSocket);
  assert.equal(unit.replace(assignments[0][0], ""), f.before.unit.toString("utf8")
    .replace(oldTarget.entrypoint, newTarget.entrypoint), "preserve the other unit bytes");
  assert.ok(!readFileSync(f.openCodeConfig, "utf8").includes(f.magazineSocket), "keep the operator socket out of client configuration");
  assertUnrelatedState(f);

  const active = snapshot(f.dir);
  const verified = publicCommand(f, "verify", { approve });
  assert.equal(verified.status, 0, JSON.stringify(verified.body.error));
  assert.equal(verified.body.result.status, "verified");
  assert.deepEqual(verified.body.operations, [["verify", newTarget]]);
  assert.deepEqual(snapshot(f.dir), active, "verify must not write");

  const rolledBack = publicCommand(f, "rollback", { approve });
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
  assert.deepEqual(rolledBack.body.operations, [["inspect", registration], ["activate", oldTarget, f.before.cli]]);
  assertRestored(f);
});

test("linked magazine socket must be an absolute, distinct sibling in a private directory", (t) => {
  const f = fixture(t, "string", { magazineCli: true });
  const cases = [
    ["relative", "magazine.sock"],
    ["same as the service socket", f.service.socket],
    ["in another directory", join(f.service.runtimeDir, "magazine.sock")],
    ["in a non-private directory", join(dirname(f.service.socket), "magazine.sock")],
  ];
  for (const [name, socket] of cases) {
    if (name === "in a non-private directory") chmodSync(dirname(f.service.socket), 0o755);
    optInMagazine(f, socket);
    const { status, body } = plan(f);
    assert.equal(status, 1, `plan accepted a magazine socket ${name}`);
    assert.ok(body.errors?.some(({ code }) => ["config_invalid", "target_drift"].includes(code)),
      JSON.stringify(body.errors));
  }
});

test("linked magazine opt-in refuses a candidate without the packaged magazine CLI", (t) => {
  const f = fixture(t);
  const manifest = join(f.nextAppDir, "package.json");
  const cli = join(f.nextAppDir, "bin/waystation-magazine.mjs");
  assert.equal(JSON.parse(readFileSync(manifest, "utf8")).bin["waystation-magazine"], undefined);
  assert.equal(lstatSync(cli, { throwIfNoEntry: false }), undefined);
  assert.equal(plan(f).status, 0, "the same candidate remains compatible without the opt-in");

  optInMagazine(f, join(dirname(f.service.socket), "magazine.sock"));
  for (const state of ["missing CLI", "unlisted executable"]) {
    if (state === "unlisted executable") {
      write(cli, readFileSync(join(f.nextAppDir, "bin/waystation.mjs")), 0o700);
    }
    const { status, body } = plan(f);
    assert.equal(status, 1, `a candidate with ${state} must not receive an approved plan`);
    assert.ok(body.errors?.some(({ code, path }) => code === "artifact_incompatible" &&
      [manifest, cli].includes(path)), JSON.stringify(body.errors));
  }
});

test("linked magazine plan rejects a different socket already recorded in the unit", (t) => {
  const f = lifecycleFixture(t, { magazine: true });
  const otherSocket = join(dirname(f.service.socket), "other-magazine.sock");
  write(f.service.unitSource, f.before.unit.toString("utf8")
    .replace("WAYSTATION_INGRESS=", `WAYSTATION_MAGAZINE_SOCKET=${otherSocket} WAYSTATION_INGRESS=`));
  assertDrift(plan(f), f.service.unitSource);
});

test("upgrade retires a configured managed backup launcher and rollback restores its exact raw link", (t) => {
  const f = lifecycleFixture(t, { backup: true });
  const backup = f.backupActivation;
  const units = dirname(f.service.unit);
  const backupService = join(units, "waystation-backup.service");
  const backupTimer = join(units, "waystation-backup.timer");
  write(backupService, "[Service]\nType=oneshot\n");
  write(backupTimer, "[Timer]\nOnCalendar=*-*-* 03:00:00\nPersistent=true\n");
  f.untouched.push(...[backupService, backupTimer].map((path) => [path, snapshot(path)]));
  assert.equal(readlinkSync(backup.path), backup.rawTarget);
  assert.equal(realpathSync(backup.path), backup.previousEntry);
  assert.notEqual(backup.previousApp, f.appDir);

  const { status, body } = plan(f);
  assert.equal(status, 0, JSON.stringify(body.errors));
  assert.ok(body.activation.components.some((component) => /backup/i.test(component)));
  assert.ok(JSON.stringify(body).includes(backup.path), "preview must identify the opted-in link");
  const approve = body.activation.digest;
  assert.match(approve, /^[0-9a-f]{64}$/);

  const applied = publicCommand(f, "apply", { approve });
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.deepEqual(applied.body.operations, [
    ["inspect", { unit: f.service.unit, unitSource: f.service.unitSource }],
    ["verify", readinessTarget(f, f.appDir)],
    ["activate", readinessTarget(f, f.nextAppDir), join(f.nextAppDir, "bin/waystation.mjs")],
  ], "activation must leave scheduled units to the operator");
  assert.equal(readlinkSync(f.cli), join(f.nextAppDir, "bin/waystation.mjs"));
  assert.equal(lstatSync(backup.path, { throwIfNoEntry: false }), undefined);
  assertUnrelatedState(f);

  const active = snapshot(f.dir);
  const verified = publicCommand(f, "verify", { approve });
  assert.equal(verified.status, 0, JSON.stringify(verified.body.error));
  assert.equal(verified.body.result.status, "verified");
  assert.deepEqual(snapshot(f.dir), active, "verify must not write");

  const rolledBack = publicCommand(f, "rollback", { approve });
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
  assert.equal(readlinkSync(backup.path), backup.rawTarget, "restore the relative link, not its resolved path");
  assert.equal(realpathSync(backup.path), backup.previousEntry);
  assertRestored(f);
});

test("backup CLI approval binds both the raw symlink and the resolved old executable", (t) => {
  const f = lifecycleFixture(t, { backup: true });
  const backup = f.backupActivation;
  const approve = approvedDigest(f);
  unlinkSync(backup.path);
  symlinkSync(backup.previousEntry, backup.path);
  assert.equal(realpathSync(backup.path), backup.previousEntry);
  assert.notEqual(approvedDigest(f), approve, "an equivalent but differently spelled link needs new approval");
  unlinkSync(backup.path);
  symlinkSync(backup.rawTarget, backup.path);

  const beforeEdit = approvedDigest(f);
  write(backup.previousEntry, `${readFileSync(backup.previousEntry, "utf8")}\n// Changed old executable\n`);
  assert.notEqual(approvedDigest(f), beforeEdit, "the same raw link with different executable bytes needs new approval");
  const changed = snapshot(f.dir);
  const applied = publicCommand(f, "apply", { approve: beforeEdit });
  assert.equal(applied.status, 1);
  assert.equal(applied.body.error.code, "approval_drift");
  assert.deepEqual(applied.body.operations, []);
  assert.deepEqual(snapshot(f.dir), changed, "stale approval must not change targets or create a receipt");
});

test("backup retirement verify and rollback reject a recreated launcher without touching other targets", (t) => {
  const f = lifecycleFixture(t, { backup: true });
  const backup = f.backupActivation;
  const approve = approvedDigest(f);
  assert.equal(publicCommand(f, "apply", { approve }).status, 0);
  symlinkSync(backup.rawTarget, backup.path);
  const changed = snapshot(f.dir);
  for (const command of ["verify", "rollback"]) {
    const result = publicCommand(f, command, { approve });
    assert.equal(result.status, 1);
    assert.equal(result.body.error.code, "target_drift");
    assert.equal(result.body.error.path, backup.path);
    assert.deepEqual(result.body.operations, []);
    assert.deepEqual(snapshot(f.dir), changed, `blocked ${command} must preserve all targets and the receipt`);
  }
});

test("backup retirement rollback rejects a retargeted previous package alias", (t) => {
  const f = lifecycleFixture(t, { backup: true });
  const backup = f.backupActivation;
  const approve = approvedDigest(f);
  assert.equal(publicCommand(f, "apply", { approve }).status, 0);
  unlinkSync(backup.packageLink);
  symlinkSync(f.appDir, backup.packageLink);
  assert.equal(lstatSync(backup.path, { throwIfNoEntry: false }), undefined);
  const changed = snapshot(f.dir);
  const result = publicCommand(f, "rollback", { approve });
  assert.equal(result.status, 1);
  assert.equal(result.body.error.code, "target_drift");
  assert.deepEqual(result.body.operations, []);
  assert.deepEqual(snapshot(f.dir), changed, "rollback must not restore a raw link that now resolves elsewhere");
});

for (const entry of ["regular wrapper", "unrelated package link", "dangling link"]) {
  test(`backup CLI plan refuses a ${entry}`, (t) => {
    const f = lifecycleFixture(t, { backup: true });
    const backup = f.backupActivation;
    if (entry === "regular wrapper") {
      unlinkSync(backup.path);
      write(backup.path, `#!/bin/sh\nexec '${backup.previousEntry}' "$@"\n`, 0o700);
    } else if (entry === "unrelated package link") {
      const manifest = join(backup.previousApp, "package.json");
      writeJson(manifest, { ...JSON.parse(readFileSync(manifest, "utf8")), name: "unrelated-package" });
    } else {
      unlinkSync(backup.path);
      symlinkSync(join(f.dir, "missing", "backup"), backup.path);
    }
    const { status, body } = plan(f);
    assert.equal(status, 1);
    assert.ok(body.errors.some((error) => error.code === "target_drift" &&
      (error.path === backup.path || error.path === backup.previousApp || error.path?.startsWith(`${backup.previousApp}/`))),
    `expected backup CLI drift, got ${JSON.stringify(body.errors)}`);
  });
}

test("backup CLI must be a clean absolute target distinct from the main CLI", (t) => {
  const f = fixture(t);
  optInBackup(f, "waystation-backup");
  let result = plan(f);
  assert.equal(result.status, 1);
  assert.ok(result.body.errors.some(({ code, path }) => code === "config_invalid" && path === f.config));
  optInBackup(f, f.cli);
  result = plan(f);
  assert.equal(result.status, 1);
  assert.ok(result.body.errors.some(({ code }) => code === "config_invalid" || code === "target_drift"));
});

function priorUpgradeReceipt(path) {
  // Recreate the prior receipt contract independently of the current writer.
  const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const { phase, transaction: { config, configHash, registration, unit, artifact, previousApp, changes, readiness } } =
    JSON.parse(readFileSync(path, "utf8"));
  const digest = hash(["waystation-upgrade-approval-v4", config, configHash, registration, unit,
    artifact, previousApp, changes, readiness, null]);
  const transaction = { config, configHash, registration, unit, artifact, previousApp, changes, readiness, digest };
  const data = { format: 2, phase, transaction, images: changes.map(({ before, after }) => [hash(before), hash(after)]) };
  return { ...data, checksum: hash(data) };
}

function rotationFixture(t, {
  unmanagedClient, switchClientAfterA = false, moveCliAfterA = false, wickReaderInA = false,
} = {}) {
  const f = fixture(t, "object");
  const root = join(f.env.HOME, ".local/lib/waystation-service");
  const baseline = JSON.parse(readFileSync(f.config, "utf8"));
  if (switchClientAfterA) {
    baseline.openCodeConfig = join(dirname(f.openCodeConfig), "old-profile.jsonc");
    renameSync(f.openCodeConfig, baseline.openCodeConfig);
  }
  function prepare(releaseName, transactionName, appDir, host = baseline, includeWick = false) {
    const artifact = join(root, releaseName);
    const transaction = join(root, transactionName);
    const config = join(transaction, "host.json");
    const receipt = join(transaction, "receipt.json");
    const nextAppDir = join(artifact, "app");
    const marker = join(f.dir, "unexpected-command");
    writeApp(nextAppDir, nextVersion, marker);
    if (includeWick) writeWickPayload(write, nextAppDir, marker);
    writeHerdrPayload(join(artifact, "herdr"));
    writeJson(config, { ...host, appDir });
    const next = { ...f, artifact, appDir, config, receipt, nextAppDir, transaction,
      openCodeConfig: host.openCodeConfig, cli: host.activation.cli };
    const approve = approvedDigest(next);
    write(join(transaction, "activation.digest"), `${approve}\n`);
    writeJson(join(transaction, "plan.json"), { activation: { digest: approve } });
    return { ...next, approve };
  }
  function apply(next) {
    const applied = publicCommand(next, "apply", { approve: next.approve });
    assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
    assert.equal(applied.body.result.status, "applied");
  }
  const a = prepare(`a1b2c3d-${nextVersion}-a1b2c3d4e5f6`, "a1b2c3d-transaction.ABcdexFg",
    f.appDir, baseline, wickReaderInA);
  apply(a);
  const host = { ...baseline };
  if (switchClientAfterA) {
    host.openCodeConfig = join(dirname(a.openCodeConfig), "new-profile.jsonc");
    write(host.openCodeConfig, readFileSync(a.openCodeConfig));
  }
  if (moveCliAfterA) {
    const bin = join(dirname(dirname(a.cli)), "alternate-bin");
    const cli = join(bin, basename(a.cli));
    mkdirSync(bin, { mode: 0o700 });
    symlinkSync(join(a.nextAppDir, "bin/waystation.mjs"), cli);
    host.activation = { ...host.activation, cli };
  }
  const b = prepare("ws-2ft-BCdEfGhI", "ws-2ft-transaction.BCdEfGhI", a.nextAppDir, host);
  apply(b);
  if (unmanagedClient) {
    delete host.waystationService;
    host.openCodeConfig = join(dirname(baseline.openCodeConfig), "site-profile.jsonc");
    writeJson(host.openCodeConfig, unmanagedClient === "relative plugin" ? {
      plugins: [relative(dirname(host.openCodeConfig), join(a.nextAppDir, "src/server.mjs"))],
    } : {
      plugins: ["fixture-unrelated-plugin"],
      instructions: [join(a.nextAppDir, "package.json")],
    });
  }
  const c = prepare("ws-7w6-3JK8M2NP", "ws-7w6-transaction.3JK8M2NP", b.nextAppDir, host);
  return { root, a, b, c: { ...c, rotation: [a.artifact, a.transaction] } };
}

function appliedRotation(f, options = {}) {
  const applied = publicCommand(f, "apply", { approve: f.approve, ...options });
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.equal(applied.body.result.status, "applied");
  return applied.body;
}

test("a verified B-to-C apply retires only A and its ordinary transaction under the upgrade lock", (t) => {
  const { root, a, b, c } = rotationFixture(t);
  const unknown = join(root, "agent-final-backup-20300102T030405Z-1234567");
  write(join(unknown, "keep"), "operator backup\n");
  const unrelatedRelease = join(root, `f6e5d4c-${nextVersion}-f6e5d4c3b2a1`);
  writeApp(join(unrelatedRelease, "app"), nextVersion, join(c.dir, "unexpected-command"));
  writeHerdrPayload(join(unrelatedRelease, "herdr"));
  const preserved = [unknown, unrelatedRelease, a.appDir, b.artifact, b.transaction, c.artifact, c.config]
    .map((path) => [path, snapshot(path)]);

  const { rotationChecks } = appliedRotation(c);
  assert.deepEqual(rotationChecks, [
    { activated: true, lockStatus: 73, phase: "applied", oldPairPresent: true },
  ], "retention pin discovery runs under the existing lock after checked activation and the durable receipt");
  for (const path of [a.artifact, a.transaction]) {
    assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `retire ${path}`);
  }
  for (const [path, before] of preserved) assert.deepEqual(snapshot(path), before, `keep ${path}`);
  const receipt = JSON.parse(readFileSync(c.receipt, "utf8"));
  assert.equal(receipt.phase, "applied");
  assert.equal(receipt.transaction.previousApp.directory, b.nextAppDir);

  const rolledBack = publicCommand(c, "rollback", { approve: c.approve });
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
  assert.equal(rolledBack.body.result.status, "rolled_back");
  assert.equal(readlinkSync(c.cli), join(b.nextAppDir, "bin/waystation.mjs"));
});

test("failed activation of C leaves A and its transaction untouched", (t) => {
  const { a, b, c } = rotationFixture(t);
  const before = [snapshot(a.artifact), snapshot(a.transaction)];
  const applied = publicCommand(c, "apply", {
    approve: c.approve, activationFailures: ["runtime_service_unverified"],
  });
  assert.equal(applied.status, 1);
  assert.equal(applied.body.error.code, "activation_failed");
  assert.deepEqual(applied.body.rotationChecks, [], "no cleanup probe on failed activation");
  assert.deepEqual([snapshot(a.artifact), snapshot(a.transaction)], before);
  assert.equal(readlinkSync(c.cli), join(b.nextAppDir, "bin/waystation.mjs"));
});

test("a Wick daily pin retains A, and verify and repeated apply do not retire A after unpinning", (t) => {
  const { a, c } = rotationFixture(t);
  const dailyApp = join(c.env.HOME, ".local/lib/wick-daily/app");
  mkdirSync(dirname(dailyApp), { mode: 0o700 });
  symlinkSync(a.nextAppDir, dailyApp);
  const before = [snapshot(a.artifact), snapshot(a.transaction), snapshot(dailyApp)];
  appliedRotation(c);
  assert.deepEqual([snapshot(a.artifact), snapshot(a.transaction), snapshot(dailyApp)], before);

  unlinkSync(dailyApp);
  const unpinned = snapshot(c.dir);
  for (const [command, expected] of [["verify", "verified"], ["apply", "unchanged"]]) {
    const checked = publicCommand(c, command, { approve: c.approve });
    assert.equal(checked.status, 0, JSON.stringify(checked.body.error));
    assert.equal(checked.body.result.status, expected);
    assert.deepEqual(checked.body.rotationChecks, [], `${command} is not a retention trigger`);
    assert.deepEqual(snapshot(c.dir), unpinned);
  }
});

test("rotation keeps A when an unmanaged Herdr Wick reader links directly into it", (t) => {
  const { a, c } = rotationFixture(t, { wickReaderInA: true });
  const reader = join(c.herdrHome, "mods/wick-reader");
  const target = join(a.nextAppDir, "wick-daily/wick-reader");
  mkdirSync(dirname(reader), { mode: 0o700 });
  symlinkSync(target, reader);
  const preserved = [a.artifact, a.transaction, reader];
  const before = preserved.map(snapshot);

  appliedRotation(c);

  assert.deepEqual(preserved.map(snapshot), before);
  assert.equal(realpathSync(reader), target, "the unmanaged Herdr reader must remain usable");
});

test("rotation keeps A when its transaction contains an unrelated archive and checksum", (t) => {
  const { a, c } = rotationFixture(t);
  const archiveName = `the-waystation-${nextVersion}.tar.gz`;
  const archive = join(a.transaction, archiveName);
  const foreign = join(c.dir, "other-checkout");
  writeApp(join(foreign, "app"), nextVersion, join(c.dir, "other-checkout-marker"));
  writeHerdrPayload(join(foreign, "herdr"));
  const packed = spawnSync("/usr/bin/tar", [
    "--use-compress-program=/usr/bin/gzip", "-cf", archive, "-C", foreign, "app", "herdr",
  ], { env: c.env, encoding: "utf8", timeout: 5000 });
  assert.ifError(packed.error);
  assert.equal(packed.status, 0, packed.stderr);
  chmodSync(archive, 0o600);
  const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
  write(`${archive}.sha256`, `${sha}  ${archiveName}\n`);
  const before = [snapshot(a.artifact), snapshot(a.transaction)];

  appliedRotation(c);

  assert.deepEqual([snapshot(a.artifact), snapshot(a.transaction)], before);
});

for (const locator of ["absolute path", "literal $HOME path"]) {
  test(`rotation keeps A when a symlinked Waystation launcher outside the release uses a ${locator}`, (t) => {
    const { a, c } = rotationFixture(t);
    const wrapper = join(c.env.HOME, "operator-tools/run-retained-waystation");
    const link = join(dirname(c.cli), "waystation-extra");
    const entrypoint = join(a.nextAppDir, "bin/waystation.mjs");
    const reference = locator === "literal $HOME path"
      ? `$HOME/${relative(c.env.HOME, entrypoint)}` : entrypoint;
    write(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${reference}" "$@"\n`, 0o700);
    symlinkSync(wrapper, link);
    const preserved = [a.artifact, a.transaction, wrapper, link];
    const before = preserved.map(snapshot);

    appliedRotation(c);

    assert.deepEqual(preserved.map(snapshot), before);
  });
}

for (const locator of ["absolute instruction", "relative plugin"]) {
  test(`rotation keeps A when the unmanaged custom OpenCode config uses a ${locator} locator`, (t) => {
    const { a, c } = rotationFixture(t, { unmanagedClient: locator });
    const preserved = [a.artifact, a.transaction, c.openCodeConfig];
    const before = preserved.map(snapshot);

    appliedRotation(c);

    const { transaction } = JSON.parse(readFileSync(c.receipt, "utf8"));
    assert.ok(!transaction.changes.some(({ path }) => path === c.openCodeConfig),
      "the explicit OpenCode file must be unmanaged by C");
    assert.deepEqual(preserved.map(snapshot), before);
  });
}

test("rotation keeps A when its recorded OpenCode profile differs from B and C", (t) => {
  const { a, b, c } = rotationFixture(t, { switchClientAfterA: true });
  assert.notEqual(a.openCodeConfig, b.openCodeConfig);
  assert.equal(b.openCodeConfig, c.openCodeConfig);
  const preserved = [a.artifact, a.transaction, a.openCodeConfig];
  const before = preserved.map(snapshot);

  appliedRotation(c);

  assert.deepEqual(preserved.map(snapshot), before);
});

test("rotation keeps A when its old CLI still points to A outside the current CLI directory", (t) => {
  const { a, b, c } = rotationFixture(t, { moveCliAfterA: true });
  assert.notEqual(dirname(a.cli), dirname(b.cli));
  assert.equal(b.cli, c.cli);
  const preserved = [a.artifact, a.transaction, a.cli];
  const before = preserved.map(snapshot);

  appliedRotation(c);

  assert.deepEqual(preserved.map(snapshot), before);
  assert.equal(realpathSync(a.cli), join(a.nextAppDir, "bin/waystation.mjs"));
  assert.equal(realpathSync(c.cli), join(c.nextAppDir, "bin/waystation.mjs"));
});

for (const reason of ["nightly pin", "unavailable pin data", "missing A receipt", "extra backup", "ambiguous B receipt"]) {
  test(`a successful C apply does not retire A with ${reason}`, (t) => {
    const { root, a, b, c } = rotationFixture(t);
    const preserved = [a.artifact, a.transaction, b.transaction];
    let options;
    if (reason === "nightly pin") {
      options = { deploymentPins: [join(a.nextAppDir, "scripts/waystation-nightly.mjs")] };
    } else if (reason === "unavailable pin data") {
      options = { failDeploymentPins: true };
    } else if (reason === "missing A receipt") {
      unlinkSync(a.receipt);
    } else if (reason === "extra backup") {
      write(join(a.transaction, "dashboard-pre-migration-checkout", "keep"), "operator backup\n");
    } else {
      const duplicate = join(root, "ws-2ft-transaction.JkLMn4PQ");
      const config = join(duplicate, "host.json");
      const receipt = join(duplicate, "receipt.json");
      write(config, readFileSync(b.config));
      const record = JSON.parse(readFileSync(b.receipt, "utf8"));
      record.transaction.config = config;
      writeJson(receipt, record);
      const revised = priorUpgradeReceipt(receipt);
      writeJson(receipt, revised);
      write(join(duplicate, "activation.digest"), `${revised.transaction.digest}\n`);
      preserved.push(duplicate);
    }
    const before = preserved.map(snapshot);
    appliedRotation(c, options);
    assert.deepEqual(preserved.map(snapshot), before);
  });
}

test("public upgrade commands dispatch to approved service targets and verify without writes", (t) => {
  const f = lifecycleFixture(t);
  const unmanaged = existingBackup(f);
  const unmanagedBefore = snapshot(unmanaged.path);
  const approve = approvedDigest(f);
  const registration = { unit: f.service.unit, unitSource: f.service.unitSource };
  const oldTarget = readinessTarget(f, f.appDir);
  const newTarget = readinessTarget(f, f.nextAppDir);
  const applied = publicCommand(f, "apply", { approve });
  assert.equal(applied.status, 0, JSON.stringify(applied.body.error));
  assert.deepEqual(applied.body.operations, [
    ["inspect", registration], ["verify", oldTarget], ["activate", newTarget, join(f.nextAppDir, "bin/waystation.mjs")],
  ]);
  assert.doesNotMatch(readFileSync(f.service.unitSource, "utf8"), /WAYSTATION_MAGAZINE_SOCKET=/,
    "omitting service.magazineSocket must not enable the operator socket");
  assert.deepEqual(snapshot(unmanaged.path), unmanagedBefore, "an unconfigured sibling must be left alone");
  const prior = priorUpgradeReceipt(f.receipt);
  assert.equal(prior.transaction.digest, approve, "no opt-in means existing approvals retain their meaning");
  assert.deepEqual(prior.transaction.changes.map(({ path }) => path), [f.service.unitSource, f.openCodeConfig, f.cli]);
  write(f.receipt, JSON.stringify(prior));

  const before = snapshot(f.dir);
  const verified = publicCommand(f, "verify", { approve });
  assert.equal(verified.status, 0, JSON.stringify(verified.body.error));
  assert.equal(verified.body.result.status, "verified");
  assert.deepEqual(verified.body.operations, [["verify", newTarget]]);
  const repeated = publicCommand(f, "apply", { approve });
  assert.equal(repeated.status, 0, JSON.stringify(repeated.body.error));
  assert.equal(repeated.body.result.status, "unchanged");
  assert.deepEqual(repeated.body.operations, []);
  assert.deepEqual(snapshot(f.dir), before, "verify and repeat must not write to the fixture");

  const rolledBack = publicCommand(f, "rollback", { approve });
  assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.body.error));
  assert.deepEqual(rolledBack.body.operations, [["inspect", registration], ["activate", oldTarget, f.before.cli]]);
  assert.deepEqual(snapshot(unmanaged.path), unmanagedBefore, "a prior receipt cannot authorize touching the backup CLI");
  assertRestored(f);
});

test("public apply rejects an unverified old service before writing anything", (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  const before = snapshot(f.dir);
  const applied = publicCommand(f, "apply", { approve, failPreflight: true });
  assert.equal(applied.status, 1);
  assert.equal(applied.body.error.code, "runtime_service_unverified");
  assert.deepEqual(applied.body.operations, [
    ["inspect", { unit: f.service.unit, unitSource: f.service.unitSource }],
    ["verify", readinessTarget(f, f.appDir)],
  ]);
  assert.deepEqual(snapshot(f.dir), before, "a failed running-service preflight must not create a lock or receipt");
});

test("public apply restores the service and reports only the safe runtime failure code", (t) => {
  const f = lifecycleFixture(t);
  const applied = publicCommand(f, "apply", {
    approve: approvedDigest(f), activationFailures: ["runtime_service_unverified"],
  });
  assert.equal(applied.status, 1);
  assert.equal(applied.body.error.code, "activation_failed");
  assert.equal(applied.body.error.path, f.service.unit);
  assert.match(applied.body.error.message, /\bruntime_service_unverified\b/);
  assert.deepEqual(applied.body.operations.slice(2), [
    ["activate", readinessTarget(f, f.nextAppDir), join(f.nextAppDir, "bin/waystation.mjs")],
    ["activate", readinessTarget(f, f.appDir), f.before.cli],
  ]);
  assertRestored(f);
});

test("public apply reports both safe cause codes when activation and recovery fail", (t) => {
  const f = lifecycleFixture(t);
  const applied = publicCommand(f, "apply", {
    approve: approvedDigest(f),
    activationFailures: ["runtime_service_unverified", "runtime_socket_unverified"],
  });

  assert.equal(applied.status, 1);
  assert.equal(applied.body.error.code, "activation_failed");
  assert.equal(applied.body.error.path, f.receipt);
  assert.match(applied.body.error.message, /\bruntime_service_unverified\b/);
  assert.match(applied.body.error.message, /\bruntime_socket_unverified\b/);
  assert.deepEqual(applied.body.operations.slice(2), [
    ["activate", readinessTarget(f, f.nextAppDir), join(f.nextAppDir, "bin/waystation.mjs")],
    ["activate", readinessTarget(f, f.appDir), f.before.cli],
  ]);
  assert.equal(JSON.parse(readFileSync(f.receipt, "utf8")).phase, "recovery_required");
});

test("public rollback reports only allowlisted runtime failure codes and retains the recovery receipt", async (t) => {
  const cases = [
    { name: "allowlisted code", code: "runtime_manager_failed", reported: true },
    { name: "unrecognized code", code: "runtime_fixture_unknown", reported: false },
  ];
  for (const { name, code, reported } of cases) {
    await t.test(name, (subtest) => {
      const f = lifecycleFixture(subtest);
      const approve = approvedDigest(f);
      assert.equal(publicCommand(f, "apply", { approve }).status, 0);
      const rolledBack = publicCommand(f, "rollback", { approve, activationFailures: [code] });

      assert.equal(rolledBack.status, 1);
      assert.equal(rolledBack.body.error.code, "rollback_failed");
      assert.equal(rolledBack.body.error.path, f.receipt);
      assert.equal(rolledBack.body.error.message.includes(code), reported);
      assert.deepEqual(rolledBack.body.operations, [
        ["inspect", { unit: f.service.unit, unitSource: f.service.unitSource }],
        ["activate", readinessTarget(f, f.appDir), f.before.cli],
      ]);
      assert.equal(JSON.parse(readFileSync(f.receipt, "utf8")).phase, "recovery_required");
    });
  }
});

test("public verify rejects target drift during its awaited service check", (t) => {
  const f = lifecycleFixture(t);
  const approve = approvedDigest(f);
  assert.equal(publicCommand(f, "apply", { approve }).status, 0);
  const verified = publicCommand(f, "verify", { approve, editDuringVerify: true });
  assert.equal(verified.status, 1);
  assert.equal(verified.body.error.code, "target_drift");
  assert.equal(verified.body.error.path, f.openCodeConfig);
  assert.deepEqual(verified.body.operations, [["verify", readinessTarget(f, f.nextAppDir)]]);
  assert.equal(readFileSync(f.openCodeConfig, "utf8").endsWith(restartEdit), true);
});
