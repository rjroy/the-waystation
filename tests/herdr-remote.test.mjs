import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startHttpsFixture } from "./https-fixture.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/waystation-herdr-remote.mjs", import.meta.url));
const repository = fileURLToPath(new URL("../", import.meta.url));
const packaged = fileURLToPath(new URL("../herdr/", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/herdr-remote/", import.meta.url));
const machine = {
  id: "connected-fixture-1", name: "test-desktop", host: "192.0.2.44", state: "connected",
  target: "herdr-user@192.0.2.44", version: "0.19.0",
};
const url = "https://waystation.fixture.invalid:8443";
const overrideUrl = "https://profile-waystation.fixture.invalid:9443";
const preferencePath = "waystation-local-service.json";
// Save writes the compact tuple with no trailing newline.
const preference = (origin, sequence) =>
  JSON.stringify([origin, `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`]);
const layoutPath = "layouts/waystation.json";
const wickMod = "mods/wick-dashboard";
const modulePath = `${wickMod}/main.js`;
const manifestPath = `${wickMod}/mod.json`;
const wickIconPath = "mods/waystation-creations/icons/book-open.svg";
const legacyIconPath = "mods/waystation-creations/icons/wick-dashboard.svg";
const wickSidebarPath = "mods/waystation-creations/wick-sidebar.js";
const adapterPath = "app/bin/waystation-herdr.mjs";
const adapterDependencyPath = "app/src/service-client.mjs";

function write(path, bytes, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, bytes, { mode });
}

const json = value => `${JSON.stringify(value, null, 2)}\n`;
const text = path => readFileSync(path, "utf8");
const find = (node, id) => node.id === id ? node : node.children?.map(child => find(child, id)).find(Boolean);
const route = layout => find(layout, "spaces").content.props.waystationService;

function profileEnv(root) {
  const env = {
    HOME: join(root, "home"), TMPDIR: join(root, "tmp"),
    XDG_CONFIG_HOME: join(root, "home/.config"), XDG_CACHE_HOME: join(root, "home/.cache"),
    XDG_DATA_HOME: join(root, "home/.local/share"), XDG_STATE_HOME: join(root, "home/.local/state"),
    XDG_RUNTIME_DIR: join(root, "run"),
  };
  for (const path of Object.values(env)) mkdirSync(path, { recursive: true, mode: 0o700 });
  return env;
}

function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  // Atime is allowed to change on reads. Detect even same-content replacements.
  const identity = [stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs];
  return [identity, stat.isDirectory()
    ? readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])
    : readFileSync(path)];
}

function stopPublishedWorker() {
  const fs = require("node:fs");
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (!to.endsWith("/receipt.json")) return;
    if (JSON.parse(fs.readFileSync(to, "utf8")).phase === "published") process.exit(73);
  };
}

function scratch(t) {
  const root = mkdtempSync("/tmp/opencode/ws-");
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false, `fixture not removed: ${root}`);
  });
  return root;
}

function fixture(t, {
  rolloutDependencies = false, adapterDependency = false, realAdapter = false, stopBeforeVerify = false,
  probeUrls, installerUrl = url, caFile, root = scratch(t),
} = {}) {
  const path = join(root, "bin");
  for (const name of ["hc", "herdr-app"]) {
    write(join(path, name), `#!/usr/bin/env node\n${text(join(fixtures, `${name}.mjs`))}`, 0o700);
  }
  // Extensionless command files still need to be recognized as ES modules.
  write(join(path, "package.json"), json({ type: "module" }));
  symlinkSync(process.execPath, join(path, "node"));

  const localEnv = profileEnv(join(root, "local"));
  const remoteEnv = profileEnv(join(root, "remote"));
  if (caFile) remoteEnv.NODE_EXTRA_CA_CERTS = caFile;
  const profile = join(remoteEnv.XDG_CONFIG_HOME, "herdr-app");
  remoteEnv.HERDR_APP_HOME = profile;
  const artifact = join(root, "the-waystation-2.3.4");
  const adapter = join(artifact, adapterPath);
  const previous = join(remoteEnv.XDG_DATA_HOME, "waystation/releases/2.3.3", adapterPath);
  const layout = join(profile, layoutPath);
  const module = join(profile, modulePath);
  const manifest = join(profile, manifestPath);
  const icon = join(profile, wickIconPath);
  const sidebar = join(profile, wickSidebarPath);
  const state = join(profile, "layouts/.state/waystation.json");
  const settings = join(profile, "settings.json");
  const journal = join(root, "journal.jsonl");
  const mode = join(root, "fault");
  const control = join(root, "fixture.json");
  const interruptHook = stopBeforeVerify ? join(root, "stop-published-worker.cjs")
    : join(fixtures, "interrupt-after-rename.cjs");
  if (stopBeforeVerify) write(interruptHook, `(${stopPublishedWorker})();\n`);
  const originalSettings = json({ layout: "waystation", options: { pane_gaps: "8" } });
  const initialState = json({ generation: 1, window: "fixture-window" });
  const rewrittenState = json({ generation: 2, window: "fixture-window" });
  const sessions = join(profile, "sessions.json");
  const generated = ["gpui-kit.d.ts", "jsconfig.json"].map(name => join(profile, wickMod, name));
  const legacyIcon = join(profile, legacyIconPath);

  const adapterSource = text(join(fixtures, "adapter.mjs"));
  write(previous, adapterSource);
  if (realAdapter) {
    write(adapter, readFileSync(join(repository, "bin", "waystation-herdr.mjs")));
    cpSync(join(repository, "src"), join(artifact, "app", "src"), { recursive: true });
  } else {
    write(adapter, adapterDependency ? `import "../src/service-client.mjs";\n${adapterSource}` : adapterSource);
    if (adapterDependency) write(join(artifact, adapterDependencyPath), "export {};\n");
  }
  write(join(artifact, "app/package.json"), json({ name: "the-waystation", version: "2.3.4", type: "module" }));
  write(join(artifact, "herdr", layoutPath), text(join(packaged, layoutPath)));
  cpSync(join(packaged, "mods"), join(artifact, "herdr/mods"), { recursive: true });
  cpSync(join(artifact, "herdr/mods"), join(profile, "mods"), { recursive: true });
  unlinkSync(module);
  unlinkSync(manifest);
  if (rolloutDependencies) {
    unlinkSync(icon);
    write(legacyIcon, "<svg/>\n");
    write(sidebar, `// Previous sidebar\n${text(sidebar)}`);
  }
  write(generated[0], "// generated by the running Herdr app; leave alone\n");
  write(generated[1], json({ compilerOptions: { checkJs: true } }));
  write(settings, originalSettings);
  write(state, initialState);
  write(sessions, json({ terminals: [{ id: "terminal-1", name: "Existing shell" }] }));

  const localLayout = JSON.parse(text(join(artifact, "herdr", layoutPath)));
  find(localLayout, "sidebar").size = { px: 317 };
  find(localLayout, "work").children.push({ id: "local-pane", type: "block", content: { mod: "sheet-tabs" } });
  find(localLayout, "spaces").content.props.waystationService = {
    command: process.execPath, args: [previous], url: installerUrl, project: "ws",
  };
  const initialLayout = json(localLayout);
  write(layout, initialLayout);
  write(control, json({
    profile, layout, module, manifest, state, initialLayout, rewrittenState, settings, originalSettings,
    journal, mode, remoteEnv, machine, url: installerUrl, previous, probeUrls,
    additionalWatches: rolloutDependencies ? [icon, sidebar] : [],
    interruptHook,
  }));
  const env = { ...localEnv, PATH: path, WS_HERDR_REMOTE_FIXTURE: control };
  const options = { cwd: localEnv.HOME, env, encoding: "utf8", timeout: 20_000 };
  function invoke(args) {
    const result = spawnSync(process.execPath, [cli, ...args], options);
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }
  const target = ["--machine", machine.name, "--profile", profile];
  const release = staged => [...target, "--artifact", staged];
  const applyArgs = (digest, staged = artifact) => ["apply", ...release(staged), "--approve", digest];
  const publicationRoot = join(remoteEnv.HOME, ".waystation-herdr-remote", createHash("sha256").update(profile).digest("hex"));
  return {
    profile, artifact, adapter, previous, layout, module, manifest, icon, sidebar, state, initialLayout, rewrittenState,
    expectedModule: text(join(artifact, "herdr", modulePath)),
    expectedManifest: text(join(artifact, "herdr", manifestPath)),
    originals: [settings, sessions, ...generated, ...(rolloutDependencies ? [legacyIcon] : [])]
      .map(file => [file, snapshot(file)]),
    setFault: fault => write(mode, fault),
    events: () => existsSync(journal) ? text(journal).trim().split("\n").map(line => JSON.parse(line)) : [],
    receiptFile: receipt => join(publicationRoot, "receipts", receipt, "receipt.json"),
    lock: join(publicationRoot, "publication.lock"),
    watch(paths) {
      const current = JSON.parse(text(control));
      current.additionalWatches.push(...paths);
      write(control, json(current));
    },
    nextRelease() {
      const next = join(root, "the-waystation-2.3.5");
      cpSync(artifact, next, { recursive: true });
      write(join(next, "app/package.json"), json({ name: "the-waystation", version: "2.3.5", type: "module" }));
      write(join(next, "herdr", modulePath), `${text(join(next, "herdr", modulePath))}\n// Next release\n`);
      return next;
    },
    plan: (staged = artifact) => invoke(["plan", ...release(staged)]),
    apply: (digest, staged) => invoke(applyArgs(digest, staged)),
    async applyWithService(digest) {
      // The HTTPS fixture runs on the test process's event loop.
      const { stdout } = await exec(process.execPath, [cli, ...applyArgs(digest)], options);
      return JSON.parse(stdout);
    },
    verify: (receipt, { explicit = true } = {}) => invoke([
      "verify", ...(explicit ? target : ["--machine", machine.name]), "--receipt", receipt,
    ]),
    rollback: receipt => invoke(["rollback", ...target, "--receipt", receipt]),
  };
}

function succeeded(result, operation) {
  assert.equal(result.status, 0, `${operation}: ${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

function rejected(result, operation) {
  assert.ok(result.status > 0, `${operation} must fail closed: ${result.stdout}\n${result.stderr}`);
}

function planChanges(f) {
  const before = snapshot(f.profile);
  const artifact = snapshot(f.artifact);
  const plan = succeeded(f.plan(), "remote plan");
  assert.deepEqual(snapshot(f.profile), before, "planning must not write in the watched profile");
  assert.deepEqual(snapshot(f.artifact), artifact, "planning must not change the staged release input");
  assert.ok(f.events().some(({ event }) => event === "discover"), "plan must discover the existing hc connection");
  assert.ok(f.events().some(({ event, machine: target }) =>
    event === "exec" && [machine.name, machine.id].includes(target)), "plan must use that hc connection");
  assert.equal(typeof plan.digest, "string");
  assert.ok(plan.digest.length > 0);
  assert.equal(typeof plan.receipt, "string");
  assert.ok(plan.receipt.length > 0);
  for (const path of [f.module, f.manifest, f.layout]) {
    assert.ok(plan.changes.some(change => change.path === path), `plan should include managed action for ${path}`);
  }
  assert.ok(!plan.changes.some(({ path }) => f.originals.some(([file]) => file === path) || path === f.state),
    "plan must not manage editor metadata, state, settings or sessions");
  return plan;
}

function assertPreserved(f) {
  for (const [path, before] of f.originals) {
    assert.deepEqual(snapshot(path), before, `preserve ${path}`);
  }
  assert.equal(text(f.state), f.rewrittenState, "keep Herdr's newer state, not the preimage");
}

function assertPublishedOnce(f) {
  const events = f.events();
  const writes = events.filter(({ event }) => event === "layout-write");
  assert.equal(writes.length, 1, "publish the layout once, without retries or rollback");
  assert.equal(writes[0].method, "rename", "publish atomically");
  const cutover = events.indexOf(writes[0]);
  for (const path of [f.module, f.manifest]) {
    const modWrites = events.filter(({ event, name }) => event === "mod-write" && name === basename(path));
    assert.equal(modWrites.length, 1, `publish ${path} once`);
    assert.equal(modWrites[0].method, "rename", `publish ${path} atomically`);
    assert.ok(events.indexOf(modWrites[0]) < cutover, `publish ${path} before layout cutover`);
  }
  assert.equal(writes[0].module, f.expectedModule, "new module must be installed before layout cutover");
  assert.equal(writes[0].manifest, f.expectedManifest, "new manifest must be installed before layout cutover");
  assert.equal(writes[0].current, text(f.layout));
}

test("remote client cutover preserves Herdr rewrites and local layout; repeat plan/apply is a no-op", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  const result = succeeded(f.apply(plan.digest), "approved remote apply");
  assert.equal(result.receipt, plan.receipt);
  assertPublishedOnce(f);
  assertPreserved(f);

  const installedLayout = JSON.parse(text(f.layout));
  const routing = route(installedLayout);
  assert.equal(routing.command, process.execPath);
  assert.equal(routing.url, url);
  assert.equal(routing.project, "ws");
  assert.equal(routing.args.length, 1);
  assert.ok(isAbsolute(routing.args[0]));
  assert.notEqual(routing.args[0], route(JSON.parse(f.initialLayout)).args[0], "use the new release's adapter");
  assert.equal(text(routing.args[0]), text(f.adapter), "the installed adapter must remain callable after the worker exits");
  const expectedLayout = JSON.parse(f.initialLayout);
  route(expectedLayout).args = routing.args;
  assert.deepEqual(installedLayout, expectedLayout, "preserve custom layout dimensions and blocks");

  const beforeVerify = f.events().length;
  succeeded(f.verify(plan.receipt, { explicit: false }), "verify from the remote default profile");
  const verification = f.events().slice(beforeVerify);
  for (const event of ["status", "topology", "terminals"]) {
    assert.ok(verification.some(item => item.event === event), `verify must inspect native ${event}`);
  }
  assert.ok(verification.some(item => item.event === "adapter" && item.script === routing.args[0] && item.published),
    "verify must read through the installed adapter");
  assert.ok(f.events().some(item => item.event === "check" && !item.published),
    "run native mod checks off-profile before publishing");
  assert.ok(f.events().some(item => item.event === "adapter" && !item.published),
    "test the read-only staged adapter before publishing");

  const beforeRepeat = snapshot(f.profile);
  const repeat = succeeded(f.plan(), "repeat remote plan");
  assert.deepEqual(repeat.changes, [], "already installed release must be a no-op");
  succeeded(f.apply(repeat.digest), "approved no-op apply");
  assert.deepEqual(snapshot(f.profile), beforeRepeat, "repeat run must not write into the profile");
  assertPublishedOnce(f);
});

test("apply rejects approval bound to an older managed preimage before writing", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  write(f.module, "// a concurrent managed edit between plan and apply\n");
  const before = snapshot(f.profile);
  rejected(f.apply(plan.digest), "stale remote apply");
  assert.deepEqual(snapshot(f.profile), before);
  assert.ok(!f.events().some(({ event }) => event === "layout-write"));
});

test("remote client probes the profile URL override without managing it or replacing the layout default", (t) => {
  const f = fixture(t, { probeUrls: [url, overrideUrl] });
  const setting = join(f.profile, preferencePath);
  write(setting, preference(overrideUrl, 1));
  const before = snapshot(setting);
  const plan = planChanges(f);
  assert.ok(!plan.changes.some(change => change.path === setting), "the profile preference is not a managed write");

  succeeded(f.apply(plan.digest), "apply with a profile override");
  const installed = route(JSON.parse(text(f.layout)));
  assert.equal(installed.url, url, "the installer-owned layout URL stays the default");
  assert.deepEqual(snapshot(setting), before, "apply must not replace the preference file");
  const applied = f.events().filter(({ event }) => event === "adapter");
  assert.ok(applied.some(({ published, script, operation }) =>
    !published && script === f.previous && operation === "projects.list"), "exercise the baseline adapter");
  assert.ok(applied.some(({ published, script }) => !published && script !== f.previous), "exercise the staged adapter");
  assert.ok(applied.some(({ published, script }) => published && script === installed.args[0]), "exercise cutover health");

  const beforeVerify = f.events().length;
  succeeded(f.verify(plan.receipt), "verify with a profile override");
  const verified = f.events().slice(beforeVerify).filter(({ event }) => event === "adapter");
  assert.ok(verified.some(({ script }) => script === installed.args[0]), "exercise the published adapter");

  f.setFault("reload-error");
  const beforeRollback = f.events().length;
  succeeded(f.rollback(plan.receipt), "rollback with a profile override");
  const rolledBack = f.events().slice(beforeRollback).filter(({ event }) => event === "adapter");
  assert.ok(rolledBack.some(({ script, operation }) => script === f.previous && operation === "projects.list"),
    "exercise the restored adapter");
  assert.equal(text(f.layout), f.initialLayout);
  assert.deepEqual(snapshot(setting), before, "verify and rollback must leave the preference untouched");
  assert.deepEqual([...new Set([...applied, ...verified, ...rolledBack].map(probe => probe.url))], [overrideUrl],
    "baseline, rehearsal, cutover, verification and recovery must probe the same URL the app uses");
});

test("remote client invalidates an approved plan when the unmanaged profile URL override changes", (t) => {
  const f = fixture(t);
  const setting = join(f.profile, preferencePath);
  write(setting, preference(overrideUrl, 1));
  const original = planChanges(f);
  write(setting, preference("https://replacement-waystation.fixture.invalid", 2));
  const before = snapshot(f.profile);
  const updated = succeeded(f.plan(), "replan after a profile URL edit");
  assert.deepEqual(updated.changes, original.changes, "only probe authority changed, not the planned writes");
  assert.ok(!updated.changes.some(change => change.path === setting));
  const beforeApply = f.events().length;
  const stale = f.apply(original.digest);
  assert.notEqual(updated.digest, original.digest, "approval must bind the effective profile origin");
  rejected(stale, "apply approved before the profile URL edit");
  assert.deepEqual(snapshot(f.profile), before, "stale approval cannot write either managed files or the preference");
  assert.ok(!f.events().slice(beforeApply).some(({ event }) => event === "adapter" || event === "layout-write"),
    "reject stale approval before a probe or cutover");
});

for (const [name, installerUrl, savesPreference] of [
  ["unchanged-save preference with a null revision: standard port spelling", url, true],
  ["unchanged-save preference with a null revision: zero-padded port", "https://waystation.fixture.invalid:000443", true],
  ["installed HTTPS fallback: zero-padded port", "https://waystation.fixture.invalid:000443", false],
  ["installed HTTPS fallback: empty port", "https://waystation.fixture.invalid:", false],
]) {
  test(`remote client accepts the ${name}`, (t) => {
    const f = fixture(t, { installerUrl });
    const setting = join(f.profile, preferencePath);
    const implicit = planChanges(f);
    let approved = implicit;
    let before;
    if (savesPreference) {
      write(setting, JSON.stringify([installerUrl, null]));
      before = snapshot(setting);
      approved = planChanges(f);
      assert.notEqual(approved.digest, implicit.digest, "the plan binds the saved preference even at the same origin");
      assert.deepEqual(approved.changes, implicit.changes, "saving the installer origin does not change the managed files");
    }
    assert.ok(!approved.changes.some(change => change.path === setting), "the preference file is not managed");

    succeeded(f.apply(approved.digest), `apply with ${name}`);
    succeeded(f.verify(approved.receipt), `verify with ${name}`);
    const probes = f.events().filter(({ event }) => event === "adapter");
    assert.deepEqual([...new Set(probes.map(probe => probe.url))], [installerUrl], "the unchanged origin remains usable");
    assert.equal(route(JSON.parse(text(f.layout))).url, installerUrl);
    if (savesPreference) assert.deepEqual(snapshot(setting), before, "apply and verify must leave the preference untouched");
    else assert.equal(existsSync(setting), false, "apply and verify must not create a preference for the installed fallback");
  });
}

test("remote client rejects a malformed saved origin before any adapter probe", (t) => {
  const malformed = "https://xn--a.test";
  // Allow both origins in the fake adapter so any erroneous probe is recorded,
  // whether the command uses the malformed preference or falls back to layout.
  const f = fixture(t, { probeUrls: [url, malformed] });
  const original = planChanges(f);
  write(join(f.profile, preferencePath), preference(malformed, 1));
  const before = snapshot(f.profile);
  const beforeCommands = f.events().length;
  const plan = f.plan();
  const apply = f.apply(original.digest);
  rejected(plan, "plan with a malformed saved origin");
  rejected(apply, "previously approved apply with a malformed saved origin");
  assert.deepEqual(snapshot(f.profile), before, "neither command may rewrite the profile");
  assert.ok(!f.events().slice(beforeCommands).some(({ event }) => event === "adapter" || event === "layout-write"),
    "reject the malformed preference before probing or writing");
});

test("native mod check failure stops before any publication", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  const before = snapshot(f.profile);
  const checksBefore = f.events().filter(({ event }) => event === "check").length;
  f.setFault("check-error");
  rejected(f.apply(plan.digest), "apply rejected by herdr-app check");
  assert.ok(f.events().filter(({ event }) => event === "check").length > checksBefore,
    "apply must run the native rehearsal that reports the failure");
  assert.deepEqual(snapshot(f.profile), before);
  assert.ok(!f.events().some(({ event }) => event === "layout-write"));
});

test("incomplete hc stdin transport fails without cutting over", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  const before = snapshot(f.profile);
  f.setFault("truncate-stdin");
  rejected(f.apply(plan.digest), "apply with truncated hc stdin");
  assert.ok(f.events().some(({ event }) => event === "stdin-truncated"), "exercise truncation of real transport bytes");
  assert.deepEqual(snapshot(f.profile), before);
  assert.ok(!f.events().some(({ event }) => event === "layout-write"));
});

test("native reload errors fail verification; explicit rollback restores only managed preimages", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  f.setFault("reload-error");
  const applied = f.apply(plan.digest);
  if (applied.status === 0) assert.equal(succeeded(applied, "remote apply").receipt, plan.receipt);
  assertPublishedOnce(f);
  rejected(f.verify(plan.receipt), "verification of a published native load error");
  assertPreserved(f);
  assert.ok(f.events().some(({ event, published }) => event === "status" && published),
    "verify must observe the running app after publication");

  succeeded(f.rollback(plan.receipt), "explicit remote rollback");
  assert.equal(text(f.layout), f.initialLayout, "restore the exact original managed layout");
  assert.equal(existsSync(f.module), false, "remove the entry created by this upgrade");
  assert.equal(existsSync(f.manifest), false, "remove the manifest created by this upgrade");
  assertPreserved(f);
});

test("verification and rollback refuse managed drift after publication", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  assert.equal(succeeded(f.apply(plan.digest), "remote apply").receipt, plan.receipt);
  write(f.module, "// subsequent operator edit\n");
  const before = snapshot(f.profile);
  rejected(f.verify(plan.receipt), "verify with a changed managed file");
  rejected(f.rollback(plan.receipt), "rollback with a changed managed file");
  assert.deepEqual(snapshot(f.profile), before, "refuse rollback without overwriting the edit or partially reverting");
});

test("remote client verifies and recovers a legacy receipt without a profile preference", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  succeeded(f.apply(plan.digest), "publish files and preimages for the legacy receipt fixture");
  const currentFile = f.receiptFile(plan.receipt);
  const receipt = JSON.parse(text(currentFile));
  assert.equal(receipt.plan.intent.preference, null, "the current receipt records an absent preference");
  assert.ok(Object.hasOwn(receipt.plan.intent, "preference"));
  delete receipt.plan.intent.preference;
  const originalIntent = structuredClone(receipt.plan.intent);
  const legacyId = createHash("sha256").update(JSON.stringify(originalIntent)).digest("hex");
  assert.notEqual(legacyId, plan.receipt);
  receipt.plan.digest = legacyId;
  const legacyFile = f.receiptFile(legacyId);
  renameSync(dirname(currentFile), dirname(legacyFile)); // Keep the original rollback preimages.
  const legacyBytes = json(receipt);

  const published = snapshot(f.profile);
  const tampered = structuredClone(receipt);
  tampered.plan.intent.service.project = "unapproved";
  write(legacyFile, json(tampered));
  const beforeTamper = f.events().length;
  rejected(f.verify(legacyId), "verify a legacy receipt whose intent no longer matches its digest");
  assert.ok(!f.events().slice(beforeTamper).some(({ event }) => event === "adapter"), "reject tampered intent before probing");
  assert.deepEqual(snapshot(f.profile), published);

  write(legacyFile, legacyBytes);
  const beforeVerify = f.events().length;
  assert.equal(succeeded(f.verify(legacyId), "verify the original legacy receipt").phase, "verified");
  assert.ok(f.events().slice(beforeVerify).some(({ event, operation }) =>
    event === "adapter" && operation === "magazine.manifest"), "verify through the published adapter");
  assert.equal(text(legacyFile), legacyBytes, "verification is read-only and cannot add a preference to the intent");

  f.setFault("reload-error");
  const beforeRollback = f.events().length;
  assert.equal(succeeded(f.rollback(legacyId), "restore the legacy preimages").phase, "rolled-back");
  assert.equal(text(f.layout), f.initialLayout);
  assert.equal(existsSync(f.module), false);
  assert.equal(existsSync(f.manifest), false);
  assert.equal(existsSync(join(f.profile, preferencePath)), false);
  const recovered = JSON.parse(text(legacyFile));
  assert.deepEqual(recovered.plan, { digest: legacyId, intent: originalIntent }, "rollback preserves the digest-bound intent");
  assert.equal(succeeded(f.verify(legacyId), "verify recovery using the same legacy receipt").phase, "rolled-back");
  const recoveryProbes = f.events().slice(beforeRollback).filter(({ event }) => event === "adapter");
  assert.ok(recoveryProbes.length >= 2, "rollback and subsequent verification both probe the restored adapter");
  for (const probe of recoveryProbes) {
    assert.equal(probe.script, f.previous);
    assert.equal(probe.operation, "projects.list");
    assert.equal(probe.url, url);
  }
});

test("lost apply acknowledgment is recoverable by the preknown receipt without a second cutover", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  f.setFault("drop-reply");
  const applied = f.apply(plan.digest);
  assert.ok(f.events().some(({ event }) => event === "reply-dropped"), "exercise a lost worker acknowledgment");
  if (applied.status === 0) assert.equal(succeeded(applied, "reconciled remote apply").receipt, plan.receipt);
  const published = snapshot(f.profile);
  succeeded(f.verify(plan.receipt), "recover published result with read-only verification by receipt");
  assert.deepEqual(snapshot(f.profile), published);
  assertPublishedOnce(f);
  assertPreserved(f);
});

test("HCR-01: discovers an hc user@IP target and plans on its native worker", (t) => {
  const f = fixture(t);
  planChanges(f);
});

test("remote client rehearses and publishes the real Herdr adapter with its transitive PNG module", async (t) => {
  const root = scratch(t);
  const reads = [];
  let f;
  const { url: installerUrl, caFile } = await startHttpsFixture(t, root, {
    async handler(req, res) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      reads.push({
        method: req.method, path: req.url, body: Buffer.concat(chunks).toString("utf8"),
        published: text(f.layout) !== f.initialLayout,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        scope: { projects: ["ws"], project: "ws" }, manifest: null,
      }));
    },
  });
  f = fixture(t, { root, realAdapter: true, installerUrl, caFile });
  const plan = planChanges(f);
  const pngPath = "app/src/magazine-png.mjs";
  for (const relative of [adapterPath, adapterDependencyPath, "app/src/wick-model.mjs", pngPath]) {
    const expected = createHash("sha256").update(readFileSync(join(f.artifact, relative))).digest("hex");
    assert.ok(plan.changes.some(({ path, before, after }) =>
      path.endsWith(`/${relative}`) && before === null && after === expected),
    `the plan includes the actual staged bytes for ${relative}`);
  }
  assert.ok(!f.events().some(({ event }) => ["adapter", "check", "layout-write"].includes(event)),
    "planning inspects the actual dependency graph without executing it or publishing to the disposable profile");

  assert.equal((await f.applyWithService(plan.digest)).phase, "verified");
  assert.deepEqual(reads, [false, true].map(published => ({
    method: "POST", path: "/v1/wick/magazine/manifest", body: JSON.stringify({ project: "ws" }), published,
  })), "the worker must load the actual adapter off-profile before cutover and from the published release after it");
  const installedPng = plan.changes.find(({ path }) => path.endsWith(`/${pngPath}`)).path;
  assert.deepEqual(readFileSync(installedPng), readFileSync(join(f.artifact, pngPath)));
});

test("HCR-02: recovery reads projects.list from the older installed adapter", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  f.setFault("reload-error");
  rejected(f.apply(plan.digest), "native load failure on the newly published client");
  assertPublishedOnce(f);

  succeeded(f.rollback(plan.receipt), "rollback to adapter without magazine.manifest");
  assert.equal(text(f.layout), f.initialLayout);
  const operations = f.events().filter(item => item.event === "adapter" && item.script === f.previous)
    .map(item => item.operation);
  assert.ok(operations.includes("projects.list"), "recovery must exercise a read on the restored adapter");
  assert.ok(!operations.includes("magazine.manifest"), "recovery must not require the Magazine operation");
  assertPreserved(f);
});

test("HCR-03: altered receipt changes reject rollback before any managed write", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  f.setFault("reload-error");
  rejected(f.apply(plan.digest), "native load failure before receipt tampering");
  assertPublishedOnce(f);
  const path = f.receiptFile(plan.receipt);
  const receipt = JSON.parse(text(path));
  const layout = receipt.changes.find(change => change.relative === layoutPath);
  assert.equal(typeof layout.before, "string", "the approved layout had a preimage");
  layout.before = null;
  write(path, json(receipt));

  const alteredReceipt = snapshot(path);
  const before = plan.changes.map(({ path }) => [path, snapshot(path)]);
  const result = f.rollback(plan.receipt);
  for (const [path, original] of before) {
    assert.ok(existsSync(path), `rollback touched ${path} before rejecting the altered receipt`);
    assert.deepEqual(snapshot(path), original, `rollback wrote ${path} before rejecting the altered receipt`);
  }
  assert.deepEqual(snapshot(path), alteredReceipt, "reject the altered receipt without advancing its phase");
  rejected(result, "rollback with altered receipt.changes");
});

function checkInterruptedPrefix(t, { installedIcon }) {
  const f = fixture(t, { rolloutDependencies: true });
  const initialState = snapshot(f.state);
  if (installedIcon) write(f.icon, "<svg><!-- Previously installed book icon --></svg>\n");
  const plan = planChanges(f);
  const iconChange = plan.changes.find(({ path }) => path === f.icon);
  assert.ok(iconChange, "the icon must be part of the interrupted publication");
  assert.equal(iconChange.before === null, !installedIcon);
  const previous = plan.changes.map(({ path }) => [path, existsSync(path) ? readFileSync(path) : null]);
  f.setFault("interrupt-publication");
  rejected(f.apply(plan.digest), "publication interrupted after native rename");
  assert.ok(f.events().some(item => item.event === "interrupted-after-rename" && item.destination === f.manifest));
  assert.deepEqual(readFileSync(f.icon), readFileSync(join(f.artifact, "herdr", wickIconPath)),
    "the earlier publication of the icon took effect");
  assert.equal(text(f.manifest), f.expectedManifest, "the interrupted rename must have taken effect");
  assert.equal(text(f.module), f.expectedModule, "an earlier publication step took effect");
  assert.equal(text(f.layout), f.initialLayout, "the interrupted prefix must not reach the layout");
  const receipt = JSON.parse(text(f.receiptFile(plan.receipt)));
  assert.equal(receipt.phase, "publishing");
  assert.ok(receipt.published > 0, "exercise a prefix with recorded progress");
  assert.equal(receipt.changes[receipt.published].relative, manifestPath,
    "the manifest rename is the first unrecorded publication");

  const interrupted = snapshot(f.profile);
  rejected(f.verify(plan.receipt), "read-only verification of interrupted publication");
  assert.deepEqual(snapshot(f.profile), interrupted);
  succeeded(f.rollback(plan.receipt), "explicit recovery of a drift-free interrupted prefix");
  for (const [path, bytes] of previous) {
    if (bytes === null) assert.equal(existsSync(path), false, `remove the transaction's addition ${path}`);
    else assert.deepEqual(readFileSync(path), bytes, `restore ${path}`);
  }
  assert.deepEqual(snapshot(f.state), initialState);
  for (const [path, original] of f.originals) assert.deepEqual(snapshot(path), original);
  assert.ok(!f.events().some(item => item.event === "layout-write"), "do not replay or replace the untouched layout");
}

for (const [label, installedIcon] of [["a new icon", false], ["a pre-existing icon", true]]) {
  test(`HCR-04: explicitly restores an interrupted prefix including an unrecorded rename (${label})`, (t) => {
    checkInterruptedPrefix(t, { installedIcon });
  });
}

test("HCR-05: installs the new Wick icon and Magazine mod before replacing existing sidebar code", (t) => {
  const f = fixture(t, { rolloutDependencies: true });
  const plan = planChanges(f);
  for (const path of [f.icon, f.sidebar]) {
    assert.ok(plan.changes.some(change => change.path === path), `expected changed managed file ${path}`);
  }
  succeeded(f.apply(plan.digest), "apply changed Wick sidebar and its new dependencies");
  assertPublishedOnce(f);
  const events = f.events();
  function renameIndex(predicate) {
    const matches = events.filter(item => predicate(item));
    assert.equal(matches.length, 1, "expected exactly one native file event");
    assert.equal(matches[0].method, "rename");
    return events.indexOf(matches[0]);
  }
  const icon = renameIndex(item => item.event === "dependency-write" && item.path === f.icon);
  const sidebar = renameIndex(item => item.event === "dependency-write" && item.path === f.sidebar);
  const module = renameIndex(item => item.event === "mod-write" && item.name === basename(f.module));
  const manifest = renameIndex(item => item.event === "mod-write" && item.name === basename(f.manifest));
  const layout = renameIndex(item => item.event === "layout-write");
  assert.ok(icon < sidebar, "install the icon before its sidebar consumer");
  assert.ok(module < sidebar && manifest < sidebar, "publish the complete Magazine mod before the sidebar");
  assert.ok(sidebar < layout, "layout publication must be last");
  assert.deepEqual(readFileSync(f.icon), readFileSync(join(f.artifact, "herdr", wickIconPath)));
  assertPreserved(f);
});

test("HCR-06: rejects a terminal inventory with an unrecognized shape before publication", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  const before = snapshot(f.profile);
  f.setFault("bad-inventory");
  const applied = f.apply(plan.digest);
  assert.ok(f.events().some(item => item.event === "terminals" && item.fault === "bad-inventory"));
  rejected(applied, "apply with unrecognized terminal inventory");
  assert.deepEqual(snapshot(f.profile), before);
  assert.ok(!f.events().some(item => item.event === "layout-write"));
});

test("HCR-06: tracks the native Herdr terminal address even when its pane survives", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  succeeded(f.apply(plan.digest), "apply with native terminal records");
  f.setFault("pane-terminal-replaced");
  rejected(f.verify(plan.receipt), "verify after a terminal was replaced in the same pane");
});

test("HCR-06: detects the disappearance of a live hc terminal address even when the count is unchanged", (t) => {
  const f = fixture(t);
  const plan = planChanges(f);
  succeeded(f.apply(plan.digest), "apply with valid native inventory");
  const before = snapshot(f.profile);
  f.setFault("terminal-gone");
  const verified = f.verify(plan.receipt);
  assert.ok(f.events().some(item => item.event === "terminals" && item.fault === "terminal-gone"));
  rejected(verified, "verify after the prior live terminal address disappeared");
  assert.deepEqual(snapshot(f.profile), before, "do not roll back or alter user sessions");
  assertPublishedOnce(f);
});

test("HCR-07: rollback reverses native publish order, leaving dependencies intact until consumers are restored", (t) => {
  const f = fixture(t, { rolloutDependencies: true, adapterDependency: true });
  const plan = planChanges(f);
  const adapterFiles = [adapterPath, adapterDependencyPath].map(relative => {
    const entry = plan.changes.find(({ path }) => path.endsWith(`/${relative}`));
    assert.ok(entry, `plan must stage ${relative}`);
    // Ensure native watchers can be attached before the files exist.
    mkdirSync(dirname(entry.path), { recursive: true, mode: 0o700 });
    return entry.path;
  });
  f.watch(adapterFiles);

  function writes(events) {
    return events.flatMap(item => {
      if (item.event === "layout-write") return [f.layout];
      if (item.event === "dependency-write") return [item.path];
      if (item.event === "mod-write") return [join(dirname(f.module), item.name)];
      return [];
    });
  }

  f.setFault("reload-error");
  rejected(f.apply(plan.digest), "publish a release with a native reload error");
  const cutover = writes(f.events());
  assert.deepEqual([...cutover].sort(), [...adapterFiles, f.layout, f.sidebar, f.icon, f.manifest, f.module].sort(),
    "observe every dependency and consumer exactly once during publication");
  assert.deepEqual(cutover.slice(0, 2), [...adapterFiles].reverse());
  assert.equal(cutover.at(-1), f.layout);
  const rollbackStart = f.events().length;
  succeeded(f.rollback(plan.receipt), "restore profile and dependencies after native failure");
  assert.deepEqual(writes(f.events().slice(rollbackStart)), [...cutover].reverse(),
    "restore layout and sidebar before reverting their assets and the Magazine mod; remove adapter dependencies last");
  assert.equal(text(f.layout), f.initialLayout);
  assertPreserved(f);
});

test("HCR-08: a fresh approved update respects a live publication lock and recovers a dead completed owner", (t) => {
  const f = fixture(t);
  const first = planChanges(f);
  assert.equal(succeeded(f.apply(first.digest), "initial publication").receipt, first.receipt);
  const worker = f.events().find(item => item.event === "layout-worker-exit");
  assert.ok(Number.isInteger(worker?.pid) && worker.status === 0, "observe the actual exited publication worker");
  const firstReceipt = snapshot(dirname(f.receiptFile(first.receipt)));
  const before = snapshot(f.profile);
  const release = f.nextRelease();
  const next = succeeded(f.plan(release), "plan the next staged version");
  assert.notEqual(next.receipt, first.receipt);
  assert.ok(next.changes.some(({ path }) => path === f.module));

  const owner = pid => join(f.lock, `${pid}-${first.receipt}-${randomUUID()}`);
  const live = owner(process.pid);
  mkdirSync(live, { recursive: true, mode: 0o700 });
  rejected(f.apply(next.digest, release), "fresh approval cannot take over a live owner");
  assert.deepEqual(snapshot(f.profile), before);
  assert.deepEqual(readdirSync(f.lock), [basename(live)]);
  rmdirSync(live);

  // Reproduce a worker that completed its legitimate transaction but died
  // before finally removing its owner marker. The recorded PID has exited.
  const dead = owner(worker.pid);
  mkdirSync(dead, { mode: 0o700 });
  const recoveryStart = f.events().length;
  const recovered = succeeded(f.apply(next.digest, release), "fresh approval recovers the dead completed owner");
  assert.equal(recovered.receipt, next.receipt);
  assert.equal(existsSync(f.lock), false, "release the recovered publication lock");
  assert.deepEqual(snapshot(dirname(f.receiptFile(first.receipt))), firstReceipt, "do not roll back or rewrite prior receipt");
  const cutovers = f.events().slice(recoveryStart).filter(item => item.event === "layout-write");
  assert.equal(cutovers.length, 1, "publish only the authorized new layout");
  assert.notEqual(cutovers[0].current, f.initialLayout, "never restore the layout preceding the first release");
  assert.match(text(f.module), /\/\/ Next release/);
  succeeded(f.verify(next.receipt), "verify the new publication after dead-lock recovery");
});

test("HCR-08: verify a dead worker's published receipt before applying a newly approved release", (t) => {
  const f = fixture(t, { stopBeforeVerify: true });
  const first = planChanges(f);
  f.setFault("interrupt-publication");
  rejected(f.apply(first.digest), "worker exits after publishing but before verification");
  f.setFault("publication-interrupted");
  const worker = f.events().find(item => item.event === "layout-worker-exit");
  assert.equal(worker?.status, 73, "the publication worker exited at the persisted published phase");
  const [owner] = readdirSync(f.lock);
  assert.deepEqual(readdirSync(f.lock), [owner]);
  assert.ok(owner.startsWith(`${worker.pid}-${first.receipt}-`), "the dead worker left its real lock marker");
  const receipt = JSON.parse(text(f.receiptFile(first.receipt)));
  assert.equal(receipt.phase, "published");
  assert.equal(receipt.published, receipt.changes.length);
  assertPublishedOnce(f);
  assertPreserved(f);

  const beforeVerify = snapshot(f.profile);
  const verifyStart = f.events().length;
  succeeded(f.verify(first.receipt), "verify the completed publication by its existing receipt");
  assert.deepEqual(snapshot(f.profile), beforeVerify, "verification must not roll back or replay the publication");
  const firstAdapter = route(JSON.parse(text(f.layout))).args[0];
  assert.ok(f.events().slice(verifyStart).some(item =>
    item.event === "adapter" && item.script === firstAdapter && item.operation === "magazine.manifest"));

  const release = f.nextRelease();
  const next = succeeded(f.plan(release), "plan a different release after verifying the stale owner");
  assert.notEqual(next.receipt, first.receipt);
  const applyStart = f.events().length;
  assert.equal(succeeded(f.apply(next.digest, release), "apply the freshly approved release").receipt, next.receipt);
  const writes = f.events().slice(applyStart).filter(item => item.event === "layout-write");
  assert.equal(writes.length, 1, "publish only the newly approved release");
  assert.notEqual(writes[0].current, f.initialLayout, "do not roll back to the initial layout");
  assert.notEqual(route(JSON.parse(writes[0].current)).args[0], firstAdapter, "do not replay the previously verified release");
  assert.match(text(f.module), /\/\/ Next release/);
  assert.equal(existsSync(f.lock), false);
  succeeded(f.verify(next.receipt), "verify the new publication");
});

test("HCR-09: a rolled-back partial publication needs a fresh approval and an immutable old receipt", (t) => {
  const f = fixture(t);
  const first = planChanges(f);
  f.setFault("interrupt-publication");
  rejected(f.apply(first.digest), "interrupt the first publication after rename");
  assert.ok(f.events().some(item => item.event === "interrupted-after-rename"));
  succeeded(f.rollback(first.receipt), "recover the partial publication");
  const oldReceipt = dirname(f.receiptFile(first.receipt));
  assert.equal(JSON.parse(text(f.receiptFile(first.receipt))).phase, "rolled-back");
  const receiptBefore = snapshot(oldReceipt);
  const profileBefore = snapshot(f.profile);

  const retry = planChanges(f);
  assert.deepEqual(retry.changes, first.changes, "the identical release and restored preimages produce the same file actions");
  assert.notEqual(retry.digest, first.digest, "a new attempt requires new approval even for identical file actions");
  assert.notEqual(retry.receipt, first.receipt, "use a new receipt rather than overwriting recovery evidence");
  rejected(f.apply(first.digest), "old approval cannot be replayed after rollback");
  assert.deepEqual(snapshot(f.profile), profileBefore);
  assert.deepEqual(snapshot(oldReceipt), receiptBefore, "old approval must not modify the retained receipt");

  assert.equal(succeeded(f.apply(retry.digest), "approve the identical release as a new attempt").receipt, retry.receipt);
  succeeded(f.verify(retry.receipt), "verify the newly approved attempt");
  assert.deepEqual(snapshot(oldReceipt), receiptBefore, "the new publication must preserve the old receipt and backups");
  assert.equal(f.events().filter(item => item.event === "layout-write").length, 1, "only the newly approved attempt cuts over");
});
