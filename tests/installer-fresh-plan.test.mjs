import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import jsonc from "jsonc-parser";
import { freshCoreChangesMatch, planFreshCore } from "../scripts/waystation-fresh.mjs";

const unitName = "waystation-service.service";

function fixture(t) {
  const root = mkdtempSync("/tmp/opencode/ws-fresh-core-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "releases", "2.3.4");
  const app = join(directory, "app");
  const config = join(root, "deployment.json");
  const unit = join(root, "config", "systemd", "user", unitName);
  const wants = join(dirname(unit), "default.target.wants", unitName);
  const state = {
    appDir: null,
    openCodeConfig: join(root, "config", "opencode", "opencode.jsonc"),
    herdrHome: join(root, "config", "herdr"),
    waystationService: { url: "https://waystation.fixture.invalid:8443", project: "fixture" },
    activation: { cli: join(root, "bin", "waystation") },
    service: {
      unit,
      unitSource: join(root, "service", unitName),
      runtimeDir: join(root, "run"),
      store: join(root, "store"),
      socket: join(root, "run", "waystation", "service.sock"),
      ingress: "local",
      node: join(root, "tools", "node"),
    },
  };
  const { activation, openCodeConfig, service } = state;
  const cliTarget = join(app, "bin", "waystation.mjs");
  const entrypoint = join(app, "bin", "waystation-service.mjs");
  for (const path of [
    dirname(openCodeConfig), dirname(activation.cli), dirname(service.unitSource), dirname(wants),
    service.store, service.runtimeDir, dirname(service.node), dirname(cliTarget),
  ]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  for (const path of [service.node, cliTarget, entrypoint]) {
    writeFileSync(path, "#!/fixture-only\n", { mode: 0o700 });
  }
  writeFileSync(config, JSON.stringify(state), { mode: 0o600 });
  return { host: state, config, directory, app, cliTarget, entrypoint, wants };
}

test("fresh plan describes only its five publication targets and leaves the baseline untouched", (t) => {
  const input = fixture(t);
  const { host: { service, waystationService, openCodeConfig, activation }, app, cliTarget, entrypoint, wants } = input;
  const plan = planFreshCore(input);
  const { changes, readiness } = plan;
  assert.deepEqual(readiness, {
    unit: service.unit, unitSource: service.unitSource, node: service.node, entrypoint, socket: service.socket,
  });
  assert.deepEqual(changes.map(({ kind, path, before }) => [kind, path, before]), [
    ["file", openCodeConfig, null], ["link", activation.cli, null], ["file", service.unitSource, null],
    ["link", service.unit, null], ["link", wants, null],
  ]);
  assert.deepEqual(JSON.parse(changes[0].after.text), {
    plugins: [{ package: app, options: { serviceUrl: waystationService.url, project: waystationService.project } }],
  });
  assert.equal(changes[0].after.mode, 0o600);
  assert.equal(changes[1].after.target, cliTarget);
  assert.equal(changes[2].after.text.split("\n").find((line) => line.startsWith("ExecStart=")),
    `ExecStart=/usr/bin/env -i WAYSTATION_STORE=${service.store} WAYSTATION_SOCKET=${service.socket} ` +
      `WAYSTATION_INGRESS=local ${service.node} ${entrypoint}`);
  assert.match(changes[2].after.text, /^RuntimeDirectory=waystation\nRuntimeDirectoryMode=0700\nRuntimeDirectoryPreserve=yes$/m);
  assert.match(changes[2].after.text, /^UMask=0077$/m);
  assert.doesNotMatch(changes[2].after.text, /^EnvironmentFile=|tailscale/m);
  assert.equal(changes[3].after.target, service.unitSource);
  assert.equal(changes[4].after.target, service.unit);
  for (const path of [...changes.map((change) => change.path), dirname(service.socket)]) {
    assert.equal(existsSync(path), false);
  }
  assert.deepEqual(planFreshCore(input), plan);
  mkdirSync(dirname(service.socket), { mode: 0o700 });
  assert.deepEqual(planFreshCore(input), plan);
});

test("fresh OpenCode insertion preserves source bytes, permissions, and the original preimage", (t) => {
  const input = fixture(t);
  const { host: { openCodeConfig, waystationService }, app } = input;
  const source = "\uFEFF{\r\n\t// keep the original spelling\r\n\t\"plugins\": [\r\n\t\t\"other\", // tail\r\n\t],\r\n}\r\n";
  writeFileSync(openCodeConfig, source, { mode: 0o640 });
  chmodSync(openCodeConfig, 0o640);
  const { before, after } = planFreshCore(input).changes[0];
  const plugin = { package: app, options: { serviceUrl: waystationService.url, project: waystationService.project } };
  const addition = `  ${JSON.stringify(plugin)}\r\n\t`;
  assert.equal(after.text.replace(addition, ""), source);
  assert.deepEqual(jsonc.parse(after.text.slice(1), [], { allowTrailingComma: true }), { plugins: ["other", plugin] });
  assert.equal(before.text, source);
  assert.equal(after.mode, 0o640);
  assert.equal(after.uid, before.uid);
  assert.equal(after.gid, before.gid);
  assert.equal(readFileSync(openCodeConfig, "utf8"), source);

  for (const source of ['{ "model": "x" /* keep */ }', '{\n"plugins": ["other" // keep\n]\n}', '{ "plugins": [] }']) {
    writeFileSync(openCodeConfig, source);
    const { text } = planFreshCore(input).changes[0].after;
    const errors = [];
    const value = jsonc.parse(text, errors);
    assert.deepEqual(errors, []);
    assert.deepEqual(value.plugins.at(-1), plugin);
    assert.equal(text.includes("/* keep */"), source.includes("/* keep */"));
    assert.equal(text.includes("// keep"), source.includes("// keep"));
    if (source.includes("model")) assert.equal(value.model, "x");
  }
});

test("fresh config rejects competing package locators and detectable plugin declarations", (t) => {
  const input = fixture(t);
  const { host: { openCodeConfig }, app } = input;
  const competitors = [
    { plugins: ["the-waystation@latest"] },
    { plugins: ["-waystation"] },
    { plugins: [{ package: "git+https://example.test/ex/the-waystation.git#main", options: {} }] },
    { plugins: [pathToFileURL(join(app, "src", "server.mjs")).href] },
    { plugins: ["../../releases/2.3.4/app"] },
    { plugins: ["alias@npm:the-waystation@1"] },
    { plugin: [["npm:the-waystation", {}]] },
    { profiles: { dev: { plugins: [app] } } },
    { plugins: [{ options: {} }] },
    { plugins: "not an array" },
  ].map((value) => JSON.stringify(value));
  for (const source of [...competitors, '{"plugins":[],"plugins":[]}', '{"plugins":[', "[]"]) {
    writeFileSync(openCodeConfig, source, { mode: 0o600 });
    assert.throws(() => planFreshCore(input), { code: "target_drift", path: openCodeConfig }, source);
  }
});

test("fresh planning identifies disguised local Waystation packages without loading plugins", (t) => {
  const input = fixture(t);
  const { host: { openCodeConfig } } = input;
  const oldApp = join(dirname(openCodeConfig), "wick", "app");
  const manifest = join(oldApp, "package.json");
  mkdirSync(oldApp, { recursive: true });
  writeFileSync(manifest, JSON.stringify({ name: "the-waystation" }));
  for (const locator of [oldApp, "./wick/app", pathToFileURL(oldApp).href]) {
    writeFileSync(openCodeConfig, JSON.stringify({ plugins: [locator] }));
    assert.throws(() => planFreshCore(input), { code: "target_drift", path: openCodeConfig }, locator);
  }

  writeFileSync(manifest, JSON.stringify({ name: "fixture-unrelated", main: "./throws.mjs" }));
  writeFileSync(join(oldApp, "throws.mjs"), "throw new Error('plugin must not load during planning');");
  const { changes } = planFreshCore(input);
  writeFileSync(manifest, JSON.stringify({ name: "the-waystation" }));
  assert.equal(freshCoreChangesMatch({ ...input, changes }), true);
  rmSync(manifest);
  symlinkSync(join(oldApp, "throws.mjs"), manifest);
  assert.throws(() => planFreshCore(input), { code: "target_drift", path: manifest });
  assert.equal(freshCoreChangesMatch({ ...input, changes }), true);
});

test("fresh plan refuses occupied baseline paths including dangling links and unsafe parents", (t) => {
  const input = fixture(t);
  const { host: { activation, openCodeConfig, service }, wants } = input;
  mkdirSync(dirname(service.socket), { mode: 0o700 });
  for (const path of [activation.cli, service.unit, service.unitSource, wants, service.socket, openCodeConfig]) {
    for (const occupy of [
      () => writeFileSync(path, ""),
      () => mkdirSync(path),
      () => symlinkSync(`${path}.missing`, path),
    ]) {
      occupy();
      assert.throws(() => planFreshCore(input), { code: "target_drift", path });
      rmSync(path, { recursive: true, force: true });
    }
  }
  for (const path of [service.store, service.runtimeDir, dirname(wants), dirname(activation.cli), dirname(service.socket)]) {
    chmodSync(path, 0o777);
    assert.throws(() => planFreshCore(input), { code: "target_drift", path });
    chmodSync(path, 0o700);
  }
  for (const path of [dirname(wants), dirname(service.unitSource), service.store, service.runtimeDir]) {
    const elsewhere = `${path}.moved`;
    renameSync(path, elsewhere);
    assert.throws(() => planFreshCore(input), { code: "target_drift", path });
    symlinkSync(elsewhere, path);
    assert.throws(() => planFreshCore(input), { code: "target_drift", path });
    rmSync(path);
    renameSync(elsewhere, path);
  }
});

test("fresh plan rejects overlapping scope and unsupported service paths before publication", (t) => {
  const input = fixture(t);
  const { host, directory } = input;
  for (const service of [
    { ingress: "tailscale" },
    { unit: `${host.service.unit}.override` },
    { unitSource: join(dirname(host.service.unit), "source.service") },
    { socket: join(host.service.runtimeDir, "direct.sock") },
    { socket: join(host.service.runtimeDir, "waystation", "extra", "nested.sock") },
    { socket: join(host.service.runtimeDir, "waystation", "%t.sock") },
    { node: join(dirname(host.service.node), "tool=version", "node") },
  ]) {
    const modified = { ...host, service: { ...host.service, ...service } };
    assert.throws(() => planFreshCore({ ...input, host: modified }), { code: "activation_unsupported" }, JSON.stringify(service));
  }
  for (const modified of [
    { ...host, openCodeConfig: input.config },
    { ...host, service: { ...host.service, store: join(directory, "conflicting") } },
    { ...host, activation: { cli: join(host.herdrHome, "bin/waystation") } },
    { ...host, openCodeConfig: join(dirname(input.wants), "conflicting") },
  ]) {
    assert.throws(() => planFreshCore({ ...input, host: modified }), { code: "target_drift" });
  }
});

test("fresh receipt images are deterministic even after the candidate and targets disappear", (t) => {
  const input = fixture(t);
  const { directory, host: { openCodeConfig, service } } = input;
  for (const before of [null, '{"plugins":["unrelated"]}\n']) {
    if (before !== null) writeFileSync(openCodeConfig, before, { mode: 0o600 });
    const { changes } = planFreshCore(input);
    renameSync(directory, `${directory}.moved`);
    renameSync(service.node, `${service.node}.moved`);
    if (before !== null) rmSync(openCodeConfig);
    assert.equal(freshCoreChangesMatch({ ...input, changes: JSON.parse(JSON.stringify(changes)) }), true);
    for (const tamper of [
      (copy) => { copy[0].after.text = "{}"; },
      (copy) => { copy[0].before = { text: '{"plugins":["the-waystation"]}', mode: 0o600 }; },
      (copy) => { copy[1].before = copy[1].after; },
      (copy) => { copy[2].after.text += "EnvironmentFile=/tmp/extra\n"; },
      (copy) => { copy[3].after.target = "/tmp/another.service"; },
      (copy) => { copy[4].path = "/tmp/elsewhere.service"; },
      (copy) => { copy.reverse(); },
    ]) {
      const copy = structuredClone(changes);
      tamper(copy);
      assert.equal(freshCoreChangesMatch({ ...input, changes: copy }), false);
    }
    renameSync(`${directory}.moved`, directory);
    renameSync(`${service.node}.moved`, service.node);
  }
});
