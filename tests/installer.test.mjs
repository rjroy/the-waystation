import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const installer = fileURLToPath(new URL("../scripts/waystation-install.mjs", import.meta.url));
const version = "2.3.4";
const serviceSecret = "fixture-only-service-credential";
const openCodeSecret = "fixture-only-opencode-credential";
const modNames = ["waystation-activity", "waystation-chrome", "waystation-creations", "wick-dashboard"];

function write(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: mode ?? 0o600 });
}

function writeJson(path, value) {
  write(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writePackage(dir, packageVersion) {
  const bin = {
    waystation: "./bin/waystation.mjs",
    "waystation-service": "./bin/waystation-service.mjs",
    "waystation-backup": "./bin/waystation-backup.mjs",
    "waystation-migrate": "./bin/waystation-migrate.mjs",
    "waystation-herdr": "./bin/waystation-herdr.mjs",
  };
  const exports = { ".": "./src/server.mjs", "./tui": "./src/tui.tsx" };
  writeJson(join(dir, "package.json"), {
    name: "the-waystation", version: packageVersion, type: "module", bin, exports,
  });
  for (const path of [...Object.values(bin), ...Object.values(exports)]) {
    write(join(dir, path), [
      'import { writeFileSync } from "node:fs";',
      'writeFileSync(new URL("./unexpected-command", import.meta.url), "Waystation app executed during plan");',
      "process.exit(99);",
      "",
    ].join("\n"), 0o700);
  }
}

function writeInlineUnit(settings, overrides = {}) {
  const { appDir, service } = settings;
  const { store, socket, ingress, node } = {
    store: service.store,
    socket: "%t/waystation/service.sock",
    ingress: service.ingress,
    node: process.execPath,
    ...overrides,
  };
  write(service.unitSource, [
    "[Service]",
    [
      "ExecStart=/usr/bin/env -i",
      `WAYSTATION_STORE=${store}`,
      `WAYSTATION_SOCKET=${socket}`,
      `WAYSTATION_INGRESS=${ingress}`,
      "WAYSTATION_APPLICATION_WRITE=1",
      "WAYSTATION_OBSERVATION_WRITE=1",
      `FIXTURE_CREDENTIAL=${serviceSecret}`,
      node,
      join(appDir, "bin/waystation-service.mjs"),
    ].join(" "),
    "",
  ].join("\n"));
}

function fixture(t, ingress = "local", { inlineUnit = false } = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-installer-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const configHome = join(home, ".config");
  const dataHome = join(home, ".local/share");
  const runtime = join(dir, "run");
  const artifact = join(dir, `the-waystation-${version}`);
  const config = join(dir, "host.json");
  const settings = {
    appDir: join(dataHome, "waystation/app"),
    openCodeConfig: join(configHome, "opencode/opencode.json"),
    herdrHome: join(configHome, "herdr-app"),
    service: {
      unit: join(configHome, "systemd/user/waystation.service"),
      ...(inlineUnit ? {
        unitSource: join(home, ".dotfiles/systemd/user/waystation.service"),
        runtimeDir: runtime,
      } : { environmentFile: join(configHome, "waystation/service.env") }),
      store: join(dataHome, "waystation/checkout/data"),
      socket: join(runtime, "waystation/service.sock"),
      ingress,
    },
  };
  const { service } = settings;
  writeJson(config, settings);
  writePackage(join(artifact, "app"), version);
  writePackage(settings.appDir, "2.3.3");
  writeJson(join(artifact, "herdr/layouts/waystation.json"), { id: "root", type: "row", children: [] });
  for (const mod of modNames) {
    const path = join(artifact, "herdr/mods", mod);
    writeJson(join(path, "mod.json"), { place: "none" });
    write(join(path, "main.js"), "export {};\n");
  }
  writeJson(join(settings.herdrHome, "layouts/main.json"), { id: "stock-layout" });
  writeJson(settings.openCodeConfig, { plugins: ["fixture-unrelated-plugin"] });
  writeJson(join(dataHome, "opencode/auth.json"), { fixture: { key: openCodeSecret } });
  write(join(service.store, "epoch"), "fixture-store-epoch\n");
  if (inlineUnit) {
    writeInlineUnit(settings);
    mkdirSync(dirname(service.unit), { recursive: true, mode: 0o700 });
    symlinkSync(service.unitSource, service.unit);
  } else {
    write(service.environmentFile, [
      `WAYSTATION_STORE=${service.store}`,
      `WAYSTATION_SOCKET=${service.socket}`,
      `WAYSTATION_INGRESS=${service.ingress}`,
      `FIXTURE_CREDENTIAL=${serviceSecret}`,
      "",
    ].join("\n"));
    write(service.unit, [
      "[Service]",
      `EnvironmentFile=${service.environmentFile}`,
      `ExecStart=${process.execPath} ${join(settings.appDir, "bin/waystation-service.mjs")}`,
      "",
    ].join("\n"));
  }
  mkdirSync(dirname(service.socket), { recursive: true, mode: 0o700 });
  const path = join(dir, "fixture-bin");
  for (const command of ["curl", "gh", "npm", "opencode", "sudo", "systemctl", "tailscale", "wget"]) {
    write(join(path, command), `#!/bin/sh\nprintf '%s\\n' '${command}' >> '${dir}/unexpected-command'\nexit 99\n`, 0o700);
  }
  const tmp = join(dir, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  // The inline unit's %t belongs to the target user service, not the caller.
  const callerRuntime = inlineUnit ? join(dir, "caller-run") : runtime;
  if (inlineUnit) mkdirSync(callerRuntime, { mode: 0o700 });
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_RUNTIME_DIR: callerRuntime,
    HERDR_APP_HOME: settings.herdrHome,
    PATH: path,
    TMPDIR: tmp,
  };
  return { dir, artifact, config, settings, env };
}

function snapshot(path, { skip, payloadOnly = false } = {}) {
  const stat = lstatSync(path, { bigint: true });
  // Read access may move atime; changes to identity, metadata or bytes still count.
  const meta = payloadOnly
    ? [stat.mode & (stat.isFile() ? 0o170111n : 0o170000n)]
    : [stat.ino, stat.mode, stat.uid, stat.gid, stat.mtimeNs, stat.ctimeNs];
  if (stat.isDirectory()) {
    return [meta, readdirSync(path).sort().filter((name) => join(path, name) !== skip)
      .map((name) => [name, snapshot(join(path, name), { skip, payloadOnly })])];
  }
  if (stat.isSymbolicLink()) return [meta, readlinkSync(path)];
  if (!stat.isFile()) return [meta];
  return [meta, createHash("sha256").update(readFileSync(path)).digest("hex")];
}

function invokeInstaller(f, args) {
  assert.ok(statSync(installer, { throwIfNoEntry: false })?.isFile(),
    "Missing requested installer entrypoint: scripts/waystation-install.mjs");
  const result = spawnSync(process.execPath, [installer, ...args], {
    cwd: f.dir,
    env: f.env,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const leakedCredential = [result.stdout, result.stderr].some((output) =>
    [serviceSecret, openCodeSecret].some((secret) => output?.includes(secret)));
  assert.equal(leakedCredential, false, "installer must not echo fixture credentials");
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  let body;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    assert.fail(`installer ${args[0]} must emit a JSON document on stdout`);
  }
  return { status: result.status, body };
}

function plan(f, artifact = f.artifact) {
  const before = snapshot(f.dir);
  const result = invokeInstaller(f, ["plan", "--artifact", artifact, "--config", f.config]);
  assert.deepEqual(snapshot(f.dir), before, "preflight must not change the fixture or invoke host commands");
  return result;
}

function assertBlocked(result, code, path) {
  assert.ok(Number.isInteger(result.status) && result.status > 0, "blocked command must exit nonzero");
  assert.ok(Array.isArray(result.body.errors), "blocked command must report structured errors");
  assert.ok(result.body.errors.some((error) => error.code === code && error.path === path),
    `expected blocking error ${code} for ${path}`);
}

for (const ingress of ["local", "tailscale"]) {
  test(`installer preflight reports upgrade targets and preserves ${ingress} ingress without writes`, (t) => {
    const f = fixture(t, ingress);
    const { status, body } = plan(f);
    assert.equal(status, 0);
    assert.equal(body.artifact.directory, f.artifact);
    assert.equal(body.artifact.version, version);
    const { appDir, openCodeConfig, herdrHome, service } = f.settings;
    assert.equal(body.targets.appDir, appDir);
    assert.equal(body.targets.openCodeConfig, openCodeConfig);
    assert.equal(body.targets.herdrLayout, join(herdrHome, "layouts/waystation.json"));
    assert.deepEqual([...body.targets.herdrMods].sort(), modNames.map((mod) => join(herdrHome, "mods", mod)));
    assert.equal(body.targets.serviceUnit, service.unit);
    assert.equal(body.targets.serviceEnvironmentFile, service.environmentFile);
    assert.equal(body.targets.store, service.store);
    assert.equal(body.targets.socket, service.socket);
    assert.equal(body.ingress.existing, ingress);
    assert.equal(body.ingress.action, "preserve");
  });
}

test("installer preflight blocks a missing artifact", (t) => {
  const f = fixture(t);
  const absent = join(f.dir, "absent", `the-waystation-${version}`);
  assertBlocked(plan(f, absent), "artifact_missing", absent);
});

test("installer preflight blocks an incompatible application package", (t) => {
  const f = fixture(t);
  const packageJson = join(f.artifact, "app/package.json");
  const manifest = JSON.parse(readFileSync(packageJson, "utf8"));
  writeJson(packageJson, { ...manifest, name: "unrelated-package" });
  assertBlocked(plan(f), "artifact_incompatible", packageJson);
});

test("installer preflight blocks a symlink at the Herdr layout target", (t) => {
  const f = fixture(t);
  const target = join(f.settings.herdrHome, "layouts/waystation.json");
  symlinkSync("main.json", target);
  assertBlocked(plan(f), "target_drift", target);
});

test("installer preflight blocks a change from existing local ingress to tailscale", (t) => {
  const f = fixture(t);
  f.settings.service.ingress = "tailscale";
  writeJson(f.config, f.settings);
  assertBlocked(plan(f), "ingress_drift", f.settings.service.environmentFile);
});

test("installer preflight preserves inline settings from an explicitly approved linked unit", (t) => {
  const f = fixture(t, "tailscale", { inlineUnit: true });
  const { service } = f.settings;
  const { status, body } = plan(f);
  assert.equal(status, 0);
  assert.equal(body.targets.serviceUnit, service.unit);
  assert.equal(body.targets.serviceUnitSource, service.unitSource);
  assert.equal(body.targets.serviceEnvironmentFile, undefined);
  assert.equal(body.targets.store, service.store);
  assert.equal(body.targets.socket, join(service.runtimeDir, "waystation/service.sock"));
  assert.equal(body.ingress.existing, "tailscale");
  assert.equal(body.ingress.action, "preserve");
});

test("installer preflight blocks a user-unit link to an unapproved source", (t) => {
  const f = fixture(t, "tailscale", { inlineUnit: true });
  const { unit, unitSource } = f.settings.service;
  const unexpectedSource = join(dirname(unitSource), "other.service");
  write(unexpectedSource, readFileSync(unitSource));
  unlinkSync(unit);
  symlinkSync(unexpectedSource, unit);
  assertBlocked(plan(f), "target_drift", unit);
});

for (const type of ["directory", "symlink"]) {
  test(`installer preflight rejects a declared unit source that is a ${type}`, (t) => {
    const f = fixture(t, "tailscale", { inlineUnit: true });
    const { unitSource } = f.settings.service;
    const replacement = join(dirname(unitSource), "other.service");
    write(replacement, readFileSync(unitSource));
    unlinkSync(unitSource);
    if (type === "directory") mkdirSync(unitSource);
    else symlinkSync(replacement, unitSource);
    assertBlocked(plan(f), "target_drift", unitSource);
  });
}

for (const [label, overrides] of [
  ["variable launcher", { node: "${FIXTURE_NODE}" }],
  ["unsupported socket specifier", { socket: "%h/waystation/service.sock" }],
]) {
  test(`installer preflight rejects an inline unit with a ${label}`, (t) => {
    const f = fixture(t, "tailscale", { inlineUnit: true });
    f.env.FIXTURE_NODE = process.execPath;
    writeInlineUnit(f.settings, overrides);
    assertBlocked(plan(f), "unit_source_unsupported", f.settings.service.unitSource);
  });
}

for (const [field, code, value] of [
  ["store", "target_drift", (f) => join(f.dir, "other-store")],
  ["socket", "target_drift", () => "%t/waystation/other.sock"],
  ["ingress", "ingress_drift", () => "local"],
]) {
  test(`installer preflight detects ${field} drift recorded in the linked unit`, (t) => {
    const f = fixture(t, "tailscale", { inlineUnit: true });
    writeInlineUnit(f.settings, { [field]: value(f) });
    assertBlocked(plan(f), code, f.settings.service.unitSource);
  });
}

function stageFixture(t) {
  const f = fixture(t);
  const releaseDir = join(f.dir, "releases");
  const destination = join(releaseDir, `the-waystation-${version}`);
  mkdirSync(releaseDir, { mode: 0o700 });
  const activity = join(f.artifact, "herdr/mods/waystation-activity/activity.js");
  write(activity, "export const fixtureActivity = 'first';\n");
  write(join(dirname(activity), "cached-icons.js"), "Fixture file: cached-icons.js\n");
  for (const name of ["inbox", "play"]) {
    write(join(dirname(activity), "icons", `${name}.svg`), `<svg id="${name}"/>\n`);
  }
  const chrome = join(f.artifact, "herdr/mods/waystation-chrome");
  write(join(chrome, "approved-a5.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  for (const name of [
    "IMFellEnglishSC-Regular.ttf", "OFL-IMFellEnglishSC.txt", "OFL-SourceSans3.txt",
    "SourceSans3-Bold.ttf", "SourceSans3-Medium.ttf", "SourceSans3-Regular.ttf", "SourceSans3-SemiBold.ttf",
  ]) write(join(chrome, "fonts", name), Buffer.from([0, 0xff, 0x7f]));
  const creations = join(f.artifact, "herdr/mods/waystation-creations");
  for (const name of [
    "LICENSE", "PROVENANCE.md", "agents.js", "cached-icons.js", "creation-cli.js", "linked-projects.js",
    "menus.js", "observation-cli.js", "observation-sidebar.js", "observations.js",
    "project-icon.js", "sidebar.js", "spaces.js", "wick-cli.js", "wick-sidebar.js",
  ]) write(join(creations, name), `Fixture file: ${name}\n`);
  for (const name of ["cube", "binoculars", "compass-star", "wick-dashboard"]) {
    write(join(creations, "icons", `${name}.svg`), `<svg id="${name}"/>\n`);
  }
  const dependency = join(f.artifact, "app/node_modules/fixture-dep/bin/fixture.js");
  write(dependency, "#!/usr/bin/env node\nprocess.exit(99);\n", 0o700);
  const shim = join(f.artifact, "app/node_modules/.bin/fixture");
  mkdirSync(dirname(shim), { mode: 0o700 });
  symlinkSync(relative(dirname(shim), dependency), shim);
  return { ...f, activity, releaseDir, destination, shim };
}

function stage(f, { artifact = f.artifact, destination = f.destination } = {}) {
  const options = { skip: f.releaseDir };
  const before = snapshot(f.dir, options);
  const result = invokeInstaller(f, ["stage", "--artifact", artifact, "--destination", destination]);
  assert.deepEqual(snapshot(f.dir, options), before, "stage may only change the explicit release area");
  return result;
}

function assertParentComponentRejected(result, path) {
  assert.ok(Number.isInteger(result.status) && result.status > 0, "stage must reject the path with a nonzero exit");
  assert.ok(Array.isArray(result.body.errors), "stage must report structured errors");
  const diagnostic = result.body.errors.find((error) =>
    typeof error.code === "string" && error.code.trim() !== "" && error.path === path &&
    typeof error.message === "string" && /\.\.|parent|traversal|normaliz|canonical|clean|literal/i.test(error.message));
  assert.ok(diagnostic, `expected a diagnostic explaining why stage rejected the original path ${path}`);
}

function assertStaged(f) {
  const result = stage(f);
  assert.equal(result.status, 0, "stage must publish the complete candidate");
  assert.equal(result.body.status, "staged");
  assert.equal(result.body.artifact.directory, f.destination);
  assert.equal(result.body.artifact.version, version);
  assert.match(result.body.artifact.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(readdirSync(f.releaseDir), [relative(f.releaseDir, f.destination)]);
  assert.deepEqual(snapshot(f.destination, { payloadOnly: true }), snapshot(f.artifact, { payloadOnly: true }),
    "stage must copy the full app and Herdr trees, executable bits, and safe relative dependency links");
  return result.body.artifact;
}

test("installer stage rejects a parent component in the raw artifact path", (t) => {
  const f = stageFixture(t);
  // Do not use join(): the command must receive the unnormalized argument.
  const artifact = `${f.releaseDir}/../${basename(f.artifact)}`;
  assertParentComponentRejected(stage(f, { artifact }), artifact);
  assert.deepEqual(readdirSync(f.releaseDir), [], "a rejected source must not leave staging output");
});

test("installer stage rejects a parent component after a symlink in the raw destination path", (t) => {
  const f = stageFixture(t);
  const alternate = join(f.dir, "alternate-releases");
  const currentTarget = join(alternate, "previous-release");
  mkdirSync(currentTarget, { recursive: true, mode: 0o700 });
  const current = join(f.releaseDir, "current");
  symlinkSync(currentTarget, current);
  const destination = `${current}/../${basename(f.destination)}`;
  assertParentComponentRejected(stage(f, { destination }), destination);
  assert.deepEqual(readdirSync(f.releaseDir), ["current"],
    "no release or temporary sibling may remain at the lexically normalized destination");
  assert.deepEqual(readdirSync(alternate), ["previous-release"],
    "no release or temporary sibling may remain at the destination reached by following the symlink");
});

test("installer stages the complete payload and repeats without touching the published version", (t) => {
  const f = stageFixture(t);
  const artifact = assertStaged(f);
  const published = snapshot(f.releaseDir);
  const result = stage(f);
  assert.equal(result.status, 0);
  assert.equal(result.body.status, "unchanged");
  assert.deepEqual(result.body.artifact, artifact);
  assert.deepEqual(snapshot(f.releaseDir), published, "repeating stage must not rewrite the release");
});

test("installer rejects different auxiliary bytes at an existing release destination", (t) => {
  const f = stageFixture(t);
  assertStaged(f);
  const published = snapshot(f.destination);
  write(f.activity, "export const fixtureActivity = 'different';\n");
  assertBlocked(stage(f), "stage_conflict", f.destination);
  assert.deepEqual(snapshot(f.destination), published, "a conflict must not replace any staged bytes");
  assert.deepEqual(readdirSync(f.releaseDir), [relative(f.releaseDir, f.destination)]);
});

test("installer never publishes a release from an incomplete Herdr payload", (t) => {
  const f = stageFixture(t);
  unlinkSync(f.activity);
  assertBlocked(stage(f), "artifact_incompatible", f.activity);
  assert.deepEqual(readdirSync(f.releaseDir), [], "no incomplete release or temporary sibling may remain");
});

test("installer refuses a dependency shim that leaves the source payload", (t) => {
  const f = stageFixture(t);
  unlinkSync(f.shim);
  symlinkSync(relative(dirname(f.shim), f.config), f.shim);
  assertBlocked(stage(f), "artifact_unsafe_link", f.shim);
  assert.deepEqual(readdirSync(f.releaseDir), [], "no unsafe release or temporary sibling may remain");
});
