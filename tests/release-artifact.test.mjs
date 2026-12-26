import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { managedFile, managedMods, planHerdrLayout } from "../scripts/waystation-herdr.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const entrypoint = "scripts/waystation-release.mjs";
const herdrClient = "bin/waystation-herdr.mjs";
const nightlyScript = "scripts/waystation-nightly.mjs";
const manifest = {
  name: "the-waystation",
  version: "3.7.4",
  type: "module",
  bin: {
    waystation: "./bin/waystation.mjs",
    "waystation-service": "./bin/waystation-service.mjs",
    "waystation-migrate": "./bin/waystation-migrate.mjs",
    "waystation-herdr": `./${herdrClient}`,
  },
  exports: { ".": "./src/server.mjs", "./tui": "./src/tui.tsx" },
  files: ["bin/waystation.mjs", "bin/waystation-service.mjs",
    "bin/waystation-migrate.mjs", herdrClient, "src/server.mjs", "src/tui.tsx"],
  dependencies: { "release-fixture-prod": "^1.0.0" },
  devDependencies: { "release-fixture-dev": "^1.0.0" },
};
const archiveName = `${manifest.name}-${manifest.version}.tar.gz`;
const font = "herdr/mods/waystation-chrome/fonts/IMFellEnglishSC-Regular.ttf";
const sectionIcons = [
  "herdr/mods/waystation-activity/icons/inbox.svg",
  "herdr/mods/waystation-activity/icons/play.svg",
  "herdr/mods/waystation-creations/icons/cube.svg",
  "herdr/mods/waystation-creations/icons/binoculars.svg",
  "herdr/mods/waystation-creations/icons/compass-star.svg",
  "herdr/mods/waystation-creations/icons/book-open.svg",
];
const wickModFiles = ["mods/wick-dashboard/mod.json", "mods/wick-dashboard/main.js"];
const wickIcon = "mods/waystation-creations/icons/book-open.svg";
const oldWickIcon = "mods/waystation-creations/icons/wick-dashboard.svg";
const oldHerdrMods = ["waystation-activity", "waystation-chrome", "waystation-creations"];
const wickSidebar = "mods/waystation-creations/wick-sidebar.js";
const herdrLayout = "layouts/waystation.json";

function write(path, data, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { mode });
}

function writeJson(path, value) {
  write(path, `${JSON.stringify(value, null, 2)}\n`);
}

function json(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function workBottom(layout) {
  const work = layout.children.find(({ id }) => id === "work");
  assert.ok(work, "the work column must be separate from the sidebar");
  assert.notEqual(work.hidden, true);
  const bottom = work.children.find(({ id }) => id === "work-bottom");
  assert.ok(bottom, "the work column must contain the bottom spacer");
  return bottom;
}

function hash(path, algorithm, encoding) {
  return createHash(algorithm).update(readFileSync(path)).digest(encoding);
}

// The old whole-profile planner was removed with the installer; rebuild the
// same change list from the remaining exports: managedFile for source/target
// bytes and planHerdrLayout for the layout bytes (no waystationService here).
function planHerdrChanges(artifact, herdrHome) {
  const payload = join(artifact, "herdr");
  const sourcePath = join(payload, herdrLayout);
  const path = join(herdrHome, herdrLayout);
  const source = managedFile(sourcePath);
  const before = managedFile(path, herdrHome);
  const nextBytes = planHerdrLayout({ source: source.bytes, sourcePath, before: before?.bytes, path });
  const changes = [];
  for (const modFile of managedMods) {
    const targetPath = join(herdrHome, modFile);
    const targetBefore = managedFile(targetPath, herdrHome);
    const targetAfter = managedFile(join(payload, modFile));
    if (targetBefore?.bytes !== targetAfter.bytes) {
      changes.push({ path: targetPath, before: targetBefore, after: targetAfter });
    }
  }
  if (before?.bytes !== nextBytes) {
    const { mode, uid, gid } = before ?? source;
    changes.push({ path, before, after: { bytes: nextBytes, mode, uid, gid } });
  }
  return changes;
}

function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-release-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const tools = join(dir, "tools");
  const marker = join(dir, "unexpected-service-manager");
  const env = {
    HOME: home, TMPDIR: join(dir, "tmp"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_RUNTIME_DIR: join(dir, "run"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(dir, "no-session-bus")}`,
    PATH: `${tools}:${dirname(process.execPath)}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    npm_config_offline: "true", npm_config_registry: "https://release-fixture.invalid/",
    npm_config_cache: join(dir, "npm-cache"), npm_config_userconfig: join(dir, "empty-user-npmrc"),
    npm_config_globalconfig: join(dir, "empty-global-npmrc"),
  };
  for (const path of [home, env.TMPDIR, env.XDG_RUNTIME_DIR]) mkdirSync(path, { mode: 0o700 });
  for (const command of ["systemctl", "systemd-run", "busctl"]) {
    write(join(tools, command), `#!/bin/sh\nprintf '%s\\n' '${command}' >> '${marker}'\nexit 99\n`, 0o755);
  }
  return { dir, marker, env };
}

function run(f, command, args, cwd = f.dir) {
  const result = spawnSync(command, args, {
    cwd, env: f.env, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return { status: result.status, stdout: result.stdout, output: `${result.stdout}\n${result.stderr}` };
}

function requireSuccess(result) {
  assert.equal(result.status, 0, result.output);
}

function release(f, checkout, args) {
  const script = join(checkout, entrypoint);
  assert.ok(existsSync(script), `Missing requested release entrypoint: ${entrypoint}`);
  const result = run(f, process.execPath, [script, ...args], checkout);
  assert.equal(existsSync(f.marker), false, "release commands must not call a live service manager");
  return result;
}

function writeApp(app) {
  writeJson(join(app, "package.json"), manifest);
  for (const path of manifest.files) {
    write(join(app, path), "#!/usr/bin/env node\nexport {};\n", path.startsWith("bin/") ? 0o755 : 0o644);
  }
}

function copyHerdr(herdr) {
  for (const tree of ["layouts", "mods"]) cpSync(join(repo, "herdr", tree), join(herdr, tree), { recursive: true });
}

function writeDependency(path, name) {
  const pkg = { name, version: "1.7.0", bin: { [name]: "bin.mjs" } };
  writeJson(join(path, "package.json"), pkg);
  write(join(path, "bin.mjs"), "#!/usr/bin/env node\nexport {};\n", 0o755);
  return pkg;
}

function buildCheckout(f) {
  assert.ok(existsSync(join(repo, entrypoint)), `Missing requested release entrypoint: ${entrypoint}`);
  const checkout = join(f.dir, "checkout");
  writeApp(checkout);
  copyHerdr(join(checkout, "herdr"));
  cpSync(join(repo, "scripts"), join(checkout, "scripts"), { recursive: true });
  write(join(checkout, "source-only.txt"), "excluded by npm's package files list\n");
  const { name, version, dependencies, devDependencies } = manifest;
  const packages = { "": { name, version, dependencies, devDependencies } };
  // The manifest has ranges; only the lock points at the local tarballs. A
  // build that resolves afresh against a registry cannot install this fixture.
  for (const [names, flags] of [[dependencies, {}], [devDependencies, { dev: true }]]) {
    for (const dep of Object.keys(names)) {
      const source = join(f.dir, dep);
      const { version, bin } = writeDependency(join(source, "package"), dep);
      const tarball = join(f.dir, `${dep}.tgz`);
      requireSuccess(run(f, "tar", ["-czf", tarball, "-C", source, "package"]));
      packages[`node_modules/${dep}`] = {
        version, resolved: `file:${tarball}`, integrity: `sha512-${hash(tarball, "sha512", "base64")}`, bin,
        ...flags,
      };
    }
  }
  writeJson(join(checkout, "package-lock.json"), { name, version, lockfileVersion: 3, requires: true, packages });
  requireSuccess(run(f, "git", ["init", "--quiet"], checkout));
  requireSuccess(run(f, "git", ["add", "--all"], checkout));
  requireSuccess(run(f, "git", ["-c", "user.name=Release Fixture", "-c", "user.email=release@example.invalid",
    "commit", "--quiet", "-m", "Release fixture"], checkout));
  return checkout;
}

function validate(f, archive, checksum, checkout = repo) {
  return release(f, checkout, ["validate", "--archive", archive, "--checksum", checksum]);
}

function uploadedPair(f, kind) {
  const archive = join(f.dir, archiveName);
  const checksum = `${archive}.sha256`;
  if (kind === "wrong-checksum" || kind === "invalid-gzip") {
    write(archive, "not a gzip archive\n");
    const digest = kind === "wrong-checksum" ? "0".repeat(64) : hash(archive, "sha256", "hex");
    write(checksum, `${digest}  ${basename(archive)}\n`);
    return { archive, checksum };
  }
  const payload = join(f.dir, "payload");
  const app = join(payload, "app");
  const dep = "release-fixture-prod";
  writeApp(app);
  writeDependency(join(app, "node_modules", dep), dep);
  mkdirSync(join(app, "node_modules/.bin"));
  symlinkSync(`../${dep}/bin.mjs`, join(app, "node_modules/.bin", dep));
  copyHerdr(join(payload, "herdr"));
  const roots = ["app", "herdr"];
  if (kind === "extra-root") {
    write(join(payload, "unexpected.txt"), "not part of the deployment payload\n");
    roots.push("unexpected.txt");
  }
  if (kind === "missing-font") unlinkSync(join(payload, font));
  if (kind === "missing-icon") unlinkSync(join(payload, sectionIcons[0]));
  if (kind === "missing-herdr-client") unlinkSync(join(app, herdrClient));
  if (kind === "missing-wick-mod") unlinkSync(join(payload, "herdr", wickModFiles[0]));
  requireSuccess(run(f, "tar", ["--format=ustar", "-czf", archive, "-C", payload, ...roots]));
  write(checksum, `${hash(archive, "sha256", "hex")}  ${basename(archive)}\n`);
  return { archive, checksum };
}

test("the source package ships the Herdr client and standalone installer", (t) => {
  const f = fixture(t);
  const result = run(f, "npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], repo);
  requireSuccess(result);
  const [pack] = JSON.parse(result.stdout);
  for (const entry of [herdrClient, "scripts/install.sh"]) {
    assert.ok(pack.files.some(({ path }) => path === entry), `npm pack must include ${entry}`);
  }
});

test("the source package excludes the retired backup entrypoint and nightly script", (t) => {
  const f = fixture(t);
  const result = run(f, "npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], repo);
  requireSuccess(result);
  const [pack] = JSON.parse(result.stdout);
  assert.ok(!pack.files.some(({ path }) => path === "bin/waystation-backup.mjs"));
  assert.ok(!pack.files.some(({ path }) => path === nightlyScript),
    `npm pack must not include ${nightlyScript}`);
});

test("build packages the versioned npm app, locked dependencies, and Wick Magazine for clean and upgraded Herdr profiles", (t) => {
  const f = fixture(t);
  const checkout = buildCheckout(f);
  const output = join(f.dir, "output");
  mkdirSync(output);
  requireSuccess(release(f, checkout, ["build", "--output", output]));

  const archive = join(output, archiveName);
  const companion = readdirSync(output).find((name) =>
    name === `${manifest.name}-${manifest.version}.sha256` || name === `${archiveName}.sha256`);
  assert.ok(companion, "expected versioned SHA-256 companion");
  const checksum = join(output, companion);
  assert.equal(readFileSync(checksum, "utf8").trim().split(/\s+/)[0], hash(archive, "sha256", "hex"));

  const expanded = join(f.dir, "expanded");
  mkdirSync(expanded);
  requireSuccess(run(f, "tar", ["-xzf", archive, "-C", expanded]));
  assert.deepEqual(readdirSync(expanded).sort(), ["app", "herdr"]);
  const app = join(expanded, "app");
  const dep = "release-fixture-prod";
  assert.equal(json(join(app, "package.json")).version, manifest.version);
  for (const path of manifest.files) {
    assert.deepEqual(readFileSync(join(app, path)), readFileSync(join(checkout, path)), path);
  }
  assert.equal(existsSync(join(app, "source-only.txt")), false, "app should follow npm pack's file selection");
  assert.equal(json(join(app, "node_modules", dep, "package.json")).version, "1.7.0");
  assert.equal(readlinkSync(join(app, "node_modules/.bin", dep)), `../${dep}/bin.mjs`);
  assert.equal(existsSync(join(app, "node_modules/release-fixture-dev")), false);
  for (const path of [`herdr/${herdrLayout}`, "herdr/mods/waystation-activity/activity.js",
    "herdr/mods/waystation-creations/agents.js", font, ...sectionIcons]) {
    assert.deepEqual(readFileSync(join(expanded, path)), readFileSync(join(checkout, path)), path);
  }
  assert.equal(existsSync(join(expanded, "herdr", oldWickIcon)), false, "the release must not ship the old Dashboard icon");
  for (const path of wickModFiles) {
    const packaged = join(expanded, "herdr", path);
    assert.ok(existsSync(packaged), `the release archive must include ${path}`);
    assert.deepEqual(readFileSync(packaged), readFileSync(join(repo, "herdr", path)), path);
  }
  const packagedLayout = json(join(expanded, "herdr", herdrLayout));
  const packagedBottom = workBottom(packagedLayout);
  assert.equal(packagedBottom.type, "row");
  assert.deepEqual(packagedBottom.size, { px: 8 });
  assert.notEqual(packagedBottom.hidden, true);
  assert.equal(packagedBottom.children.length, 1);
  const [observer] = packagedBottom.children;
  assert.equal(observer.id, "wick-dashboard-observer", "preserve the native Magazine fallback handshake ID");
  assert.equal(observer.type, "block");
  assert.notEqual(observer.hidden, true);
  assert.deepEqual(observer.content, { mod: "wick-dashboard", props: { observer: true } });
  requireSuccess(validate(f, archive, checksum, checkout));

  function assertPlansWick(herdrHome) {
    const changes = planHerdrChanges(expanded, herdrHome);
    for (const path of [...wickModFiles, wickIcon]) {
      const change = changes.find(entry => entry.path === join(herdrHome, path));
      assert.ok(change, `the Herdr installer must plan ${path} for ${basename(herdrHome)}`);
      assert.equal(change.before, null);
      assert.deepEqual(Buffer.from(change.after.bytes, "base64"), readFileSync(join(expanded, "herdr", path)));
    }
    assert.ok(!changes.some(({ path }) => path === join(herdrHome, oldWickIcon)));
    return changes;
  }
  const fresh = join(f.dir, "fresh-profile");
  const freshLayout = assertPlansWick(fresh).find(({ path }) => path === join(fresh, herdrLayout));
  assert.ok(freshLayout, "a fresh profile must receive the packaged layout with the Wick observer");
  assert.deepEqual(workBottom(JSON.parse(Buffer.from(freshLayout.after.bytes, "base64"))), packagedBottom);

  const upgraded = join(f.dir, "three-mod-profile");
  for (const mod of oldHerdrMods) {
    cpSync(join(expanded, "herdr/mods", mod), join(upgraded, "mods", mod), { recursive: true });
  }
  unlinkSync(join(upgraded, wickIcon));
  write(join(upgraded, oldWickIcon), "<svg/>\n");
  const localLayout = structuredClone(packagedLayout);
  localLayout.title = "My local Waystation";
  localLayout.children.find(({ id }) => id === "work").children.unshift({
    id: "local-work-note", type: "block", content: { mod: "my-notes" },
  });
  const localSettings = { layouts: { waystation: { space_marks: "letter" } } };
  const oldSidebar = "// Previously installed Wick sidebar\n";
  writeJson(join(upgraded, herdrLayout), localLayout);
  writeJson(join(upgraded, "settings.json"), localSettings);
  write(join(upgraded, wickSidebar), oldSidebar);
  const settingsBefore = readFileSync(join(upgraded, "settings.json"));

  const upgradedLayout = join(upgraded, herdrLayout);
  assert.ok(!assertPlansWick(upgraded).some(({ path }) => path === upgradedLayout),
    "upgrade leaves a working Wick observer and local layout in place");
  const layoutWithoutObserver = structuredClone(localLayout);
  workBottom(layoutWithoutObserver).children = [];
  writeJson(upgradedLayout, layoutWithoutObserver);

  const changes = assertPlansWick(upgraded);
  assert.ok(changes.some(({ path }) => path === upgradedLayout),
    "upgrade fills the stock empty spacer with the Wick observer");
  const sidebar = changes.find(change => change.path === join(upgraded, wickSidebar));
  assert.ok(sidebar, "upgrade replaces the old Wick sidebar");
  assert.equal(Buffer.from(sidebar.before.bytes, "base64").toString("utf8"), oldSidebar);
  assert.deepEqual(Buffer.from(sidebar.after.bytes, "base64"), readFileSync(join(expanded, "herdr", wickSidebar)));
  for (const change of changes) write(change.path, Buffer.from(change.after.bytes, "base64"));
  assert.deepEqual(json(upgradedLayout), localLayout);
  assert.deepEqual(readFileSync(join(upgraded, "settings.json")), settingsBefore);
  assert.deepEqual(planHerdrChanges(expanded, upgraded), []);

  workBottom(localLayout).children = [{
    id: "local-footer", type: "block", content: { mod: "my-notes", props: { text: "Keep me" } },
  }];
  writeJson(upgradedLayout, localLayout);
  assert.deepEqual(planHerdrChanges(expanded, upgraded), [],
    "an occupied work-bottom spacer must be left alone");
});

test("validate accepts an independently assembled, stageable upload", (t) => {
  const f = fixture(t);
  const { archive, checksum } = uploadedPair(f, "complete");
  requireSuccess(validate(f, archive, checksum));
});

test("validate rejects an otherwise stageable upload without the Herdr client", (t) => {
  const f = fixture(t);
  const { archive, checksum } = uploadedPair(f, "missing-herdr-client");
  const result = validate(f, archive, checksum);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /waystation-herdr\.mjs/);
});

test("validate rejects an otherwise stageable upload without the Wick mod manifest", (t) => {
  const f = fixture(t);
  const { archive, checksum } = uploadedPair(f, "missing-wick-mod");
  const result = validate(f, archive, checksum);
  assert.notEqual(result.status, 0, "a release without the Wick mod manifest must not be stageable");
  assert.match(result.output, /wick-dashboard\/mod\.json/);
});

test("validate rejects a checksum mismatch before treating invalid gzip bytes as an archive", (t) => {
  const f = fixture(t);
  const { archive, checksum } = uploadedPair(f, "wrong-checksum");
  const result = validate(f, archive, checksum);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output.replaceAll(basename(checksum), "<companion>"), /checksum|sha-?256/i);
});

for (const [kind, description] of [
  ["invalid-gzip", "that is not a gzip archive"],
  ["extra-root", "with an extra archive root entry"],
  ["missing-font", "missing a required installer payload file"],
  ["missing-icon", "missing a required sidebar icon"],
]) {
  test(`validate rejects a matching-checksum upload ${description}`, (t) => {
    const f = fixture(t);
    const { archive, checksum } = uploadedPair(f, kind);
    const result = validate(f, archive, checksum);
    assert.notEqual(result.status, 0, result.output);
  });
}
