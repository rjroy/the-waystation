import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/waystation.mjs");
const checkoutModule = new URL("../src/creation-checkouts.mjs", import.meta.url).href;
const windowsRoot = "C:\\Users\\Tester\\Projects\\Alpha";
const windowsChild = `${windowsRoot}\\src`;

function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory() ? snapshot(join(path, entry.name)) : readFileSync(join(path, entry.name), "utf8")]));
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "waystation-creation-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const repo = join(directory, "alpha");
  const bin = join(directory, "bin");
  const state = join(directory, "hc-state.json");
  const log = join(directory, "hc-log");
  mkdirSync(join(repo, ".git", "objects"), { recursive: true });
  mkdirSync(join(repo, ".git", "refs"));
  mkdirSync(join(repo, "src"));
  mkdirSync(bin);
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repo, ".git", "config"), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/Example/Alpha.git\n');
  writeFileSync(state, JSON.stringify({ id: "windows-core", origin: "git@github.com:example/alpha.git", root: windowsRoot, state: "connected", name: "workstation" }));
  // Only the documented commands and read-only Git argv are accepted. Nothing
  // is forwarded to a real Herdr daemon or remote machine.
  writeFileSync(join(bin, "hc"), `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.HC_FIXTURE_LOG, JSON.stringify(args) + "\\n");
const s = JSON.parse(fs.readFileSync(process.env.HC_FIXTURE_STATE, "utf8"));
const json = args.includes("--json");
const a = args.filter(x => x !== "--json");
if (a[0] === "server" && a[1] === "status") {
  console.log(JSON.stringify({ core: { id: "linux-core" } }));
} else if (a[0] === "machine" && a[1] === "ls") {
  console.log(JSON.stringify({ machines: [{ name: s.name, id: s.id, state: s.state }] }));
} else if (a[0] === "exec") {
  const on = a.indexOf("--on"), cwd = a.indexOf("--cwd"), timeout = a.indexOf("--timeout");
  if (on < 0 || a[on + 1] !== s.name || cwd < 0 || timeout < 0 || s.state !== "connected") process.exit(2);
  const start = a[cwd + 1];
  const separator = a.indexOf("--");
  const cmd = a.slice(separator + 1);
  if (separator < 0 || !["node", "bun"].includes(cmd[0]) || cmd[1] !== "-e" ||
      !cmd[2] || (start !== s.root && !start.startsWith(s.root + "\\\\"))) process.exit(2);
  const match = /^(?:https:\\/\\/github\\.com\\/|ssh:\\/\\/git@github\\.com\\/|git@github\\.com:)([a-z0-9][a-z0-9-]{0,38})\\/([a-z0-9._-]+?)(?:\\.git)?$/i.exec(s.origin);
  const origin = match && ![".", ".."].includes(match[2]) ? ("github.com/" + match[1] + "/" + match[2]).toLowerCase() : null;
  const out = JSON.stringify({ systemId: s.targetId ?? s.id, root: s.root, origin }) + "\\n";
  if (json) console.log(JSON.stringify({ stdout: Buffer.from(out).toString("base64"), stderr: "", code: 0, timed_out: false, truncated: false }));
  else process.stdout.write(out);
} else process.exit(2);
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, WAYSTATION_STORE: store,
    WAYSTATION_MODE: "local", HC_FIXTURE_STATE: state, HC_FIXTURE_LOG: log, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(directory, "no-global-config") };
  for (const key of ["WAYSTATION_SOCKET", "WAYSTATION_URL", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]) delete env[key];
  function invoke(args, overrides = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: directory, env: { ...env, ...overrides }, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
    return result;
  }
  function ok(...args) {
    const result = invoke(args);
    assert.equal(result.status, 0, `${args.join(" ")} failed:\n${result.stderr}`);
    return result.stdout;
  }
  ok("init");
  ok("register", "alpha", repo);
  return { store, repo, state, log, env, invoke, ok };
}

test("links one registered project to distinct Linux and Windows checkouts", (t) => {
  const f = fixture(t);
  const registration = readFileSync(join(f.store, "projects", "alpha.md"), "utf8");
  assert.deepEqual(JSON.parse(f.ok("creation", "list")), { checkouts: [] });
  const local = { project: "alpha", systemId: "linux-core", folder: f.repo };
  const remote = { project: "alpha", systemId: "windows-core", folder: windowsRoot };
  assert.deepEqual(JSON.parse(f.ok("creation", "link", "--folder", join(f.repo, "src"))), local);
  assert.deepEqual(JSON.parse(f.ok("creation", "link", "--folder", windowsChild, "--machine", "workstation", "--system-id", "windows-core")), remote);
  const listed = JSON.parse(f.ok("creation", "list"));
  assert.deepEqual(listed.checkouts.sort((a, b) => a.systemId.localeCompare(b.systemId)), [local, remote]);
  assert.deepEqual(JSON.parse(f.ok("creation", "resolve", "alpha", "linux-core")), { ...local, machine: null });
  assert.deepEqual(JSON.parse(f.ok("creation", "resolve", "alpha", "windows-core")), { ...remote, machine: "workstation" });
  assert.equal(readFileSync(join(f.store, "projects", "alpha.md"), "utf8"), registration);
  const calls = readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(calls.some((args) => args.includes("exec") && args.includes("--on") && args.includes("workstation")), "remote validation must execute on the target");
});

test("service mode rejects creation commands without writing to the store", (t) => {
  const f = fixture(t);
  const before = snapshot(f.store);
  for (const args of [["creation", "list"], ["creation", "link", "--folder", f.repo], ["creation", "resolve", "alpha", "linux-core"]]) {
    const result = f.invoke(args, { WAYSTATION_MODE: "service", WAYSTATION_SOCKET: join(dirname(f.store), "absent.sock") });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /service[\s-]*mode/i);
    assert.deepEqual(snapshot(f.store), before);
  }
});

test("refuses a changed remote origin or reassigned machine identity", (t) => {
  const f = fixture(t);
  f.ok("creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core");
  const before = snapshot(f.store);
  const state = JSON.parse(readFileSync(f.state, "utf8"));
  writeFileSync(f.state, JSON.stringify({ ...state, origin: "https://github.com/other/project.git" }));
  assert.notEqual(f.invoke(["creation", "resolve", "alpha", "windows-core"]).status, 0);
  assert.deepEqual(snapshot(f.store), before);
  writeFileSync(f.state, JSON.stringify({ ...state, id: "different-core" }));
  assert.notEqual(f.invoke(["creation", "resolve", "alpha", "windows-core"]).status, 0);
  assert.deepEqual(snapshot(f.store), before);
});

test("checks the core reached by the remote probe, not only the machine catalog", (t) => {
  const f = fixture(t);
  const state = JSON.parse(readFileSync(f.state, "utf8"));
  f.ok("creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core");
  const before = snapshot(f.store);
  writeFileSync(f.state, JSON.stringify({ ...state, targetId: "different-core" }));
  const result = f.invoke(["creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core"]);
  assert.notEqual(result.status, 0, "a catalog alias must not authorize a different reached core");
  assert.notEqual(f.invoke(["creation", "resolve", "alpha", "windows-core"]).status, 0);
  assert.deepEqual(snapshot(f.store), before);
});

test("requires replace to repair a link after the registered origin changes", (t) => {
  const f = fixture(t);
  f.ok("creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core");
  const record = join(f.store, "projects", "alpha.md");
  const text = readFileSync(record, "utf8");
  assert.match(text, /github\.com\/example\/alpha/);
  writeFileSync(record, text.replace("github.com/example/alpha", "github.com/example/renamed"));
  const state = JSON.parse(readFileSync(f.state, "utf8"));
  writeFileSync(f.state, JSON.stringify({ ...state, origin: "git@github.com:example/renamed.git" }));
  const before = snapshot(f.store);
  const args = ["creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core"];
  assert.notEqual(f.invoke(args).status, 0);
  assert.deepEqual(snapshot(f.store), before);
  assert.deepEqual(JSON.parse(f.ok(...args, "--replace")), { project: "alpha", systemId: "windows-core", folder: windowsRoot });
  assert.deepEqual(JSON.parse(f.ok("creation", "resolve", "alpha", "windows-core")),
    { project: "alpha", systemId: "windows-core", folder: windowsRoot, machine: "workstation" });
});

test("rejects a Windows drive path on the local Linux target", { skip: process.platform !== "linux" }, (t) => {
  const f = fixture(t);
  const before = snapshot(f.store);
  assert.notEqual(f.invoke(["creation", "link", "--folder", windowsRoot]).status, 0);
  assert.deepEqual(snapshot(f.store), before);
});

test("honors ordinary global Git URL rewrites when linking and resolving", (t) => {
  const f = fixture(t);
  const home = join(dirname(f.store), "home");
  mkdirSync(home);
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  const link = ["creation", "link", "--folder", f.repo];
  const first = f.invoke(link, env);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { project: "alpha", systemId: "linux-core", folder: f.repo });
  writeFileSync(join(home, ".gitconfig"), '[url "https://github.com/other/beta.git"]\n\tinsteadOf = https://github.com/Example/Alpha.git\n');
  const before = snapshot(f.store);
  assert.notEqual(f.invoke(link, env).status, 0, "the rewritten origin must not link as alpha");
  assert.notEqual(f.invoke(["creation", "resolve", "alpha", "linux-core"], env).status, 0, "resolve must recheck the rewritten origin");
  assert.deepEqual(snapshot(f.store), before);
});

test("ignores inherited Git environment selectors and config overrides", (t) => {
  const f = fixture(t);
  const home = join(dirname(f.store), "clean-home");
  mkdirSync(home);
  const result = f.invoke(["creation", "link", "--folder", f.repo], {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_DIR: join(dirname(f.store), "not-a-repository"),
    GIT_WORK_TREE: dirname(f.store),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.https://github.com/other/beta.git.insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/Example/Alpha.git",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { project: "alpha", systemId: "linux-core", folder: f.repo });
  const resolved = f.invoke(["creation", "resolve", "alpha", "linux-core"], {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_DIR: join(dirname(f.store), "not-a-repository"),
    GIT_WORK_TREE: dirname(f.store),
  });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.deepEqual(JSON.parse(resolved.stdout), { project: "alpha", systemId: "linux-core", folder: f.repo, machine: null });
});

test("links and resolves a legacy registration using its verified Git common origin without modifying the record", (t) => {
  const f = fixture(t);
  const record = join(f.store, "projects", "alpha.md");
  const registered = readFileSync(record, "utf8");
  assert.match(registered, /^github_repo: .+\n/m);
  const legacy = registered.replace(/^github_repo: .+\n/m, "");
  writeFileSync(record, legacy);
  const row = { project: "alpha", systemId: "linux-core", folder: f.repo };
  assert.deepEqual(JSON.parse(f.ok("creation", "link", "--folder", join(f.repo, "src"))), row);
  assert.deepEqual(JSON.parse(f.ok("creation", "resolve", "alpha", "linux-core")), { ...row, machine: null });
  assert.equal(readFileSync(record, "utf8"), legacy, "fallback must not migrate the registration");
});

test("refuses to resolve a legacy registration when its Git common origin disappears", (t) => {
  const f = fixture(t);
  const record = join(f.store, "projects", "alpha.md");
  const registered = readFileSync(record, "utf8");
  assert.match(registered, /^github_repo: .+\n/m);
  const legacy = registered.replace(/^github_repo: .+\n/m, "");
  writeFileSync(record, legacy);
  f.ok("creation", "link", "--folder", f.repo);
  const before = snapshot(f.store);
  writeFileSync(join(f.repo, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n");
  assert.notEqual(f.invoke(["creation", "resolve", "alpha", "linux-core"]).status, 0);
  assert.deepEqual(snapshot(f.store), before);
  assert.equal(readFileSync(record, "utf8"), legacy);
});

test("legacy origin lookup ignores an irrelevant inherited Git config selector", (t) => {
  const f = fixture(t);
  const record = join(f.store, "projects", "alpha.md");
  const legacy = readFileSync(record, "utf8").replace(/^github_repo: .+\n/m, "");
  writeFileSync(record, legacy);
  const env = { GIT_CONFIG_COUNT: "0" };
  const row = { project: "alpha", systemId: "linux-core", folder: f.repo };
  const linked = f.invoke(["creation", "link", "--folder", f.repo], env);
  assert.equal(linked.status, 0, linked.stderr);
  assert.deepEqual(JSON.parse(linked.stdout), row);
  const resolved = f.invoke(["creation", "resolve", "alpha", "linux-core"], env);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.deepEqual(JSON.parse(resolved.stdout), { ...row, machine: null });
  assert.equal(readFileSync(record, "utf8"), legacy);
});

function addConflictingLegacyOrigin(f) {
  const beta = join(dirname(f.store), "beta");
  mkdirSync(join(beta, ".git", "objects"), { recursive: true });
  mkdirSync(join(beta, ".git", "refs"));
  writeFileSync(join(beta, ".git", "HEAD"), "ref: refs/heads/main\n");
  const config = join(beta, ".git", "config");
  writeFileSync(config, '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/example/beta.git\n');
  f.ok("register", "beta", beta);
  const betaRecord = join(f.store, "projects", "beta.md");
  const registered = readFileSync(betaRecord, "utf8");
  assert.match(registered, /^github_repo: .+\n/m);
  writeFileSync(betaRecord, registered.replace(/^github_repo: .+\n/m, ""));
  writeFileSync(config, '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/example/alpha.git\n');
}

test("a legacy origin still collides with a pinned registration under inherited Git config selectors", (t) => {
  const f = fixture(t);
  addConflictingLegacyOrigin(f);
  const before = snapshot(f.store);
  assert.notEqual(f.invoke(["creation", "link", "--folder", f.repo], { GIT_CONFIG_COUNT: "0" }).status, 0);
  assert.deepEqual(snapshot(f.store), before);
});

function resolveWick(f, project) {
  const source = `import { resolveWickCheckout } from ${JSON.stringify(checkoutModule)};
    console.log(JSON.stringify(resolveWickCheckout(process.argv[1], process.argv[2])));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, f.store, project], {
    cwd: dirname(f.store), env: f.env, encoding: "utf8", timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("Wick mapped checkout resolution refuses an effective legacy origin collision", (t) => {
  const f = fixture(t);
  const checkout = join(dirname(f.store), "alpha-other");
  cpSync(f.repo, checkout, { recursive: true });
  f.ok("creation", "link", "--folder", checkout);
  // Make the registered root unusable, so only the verified local mapping can resolve.
  const config = join(f.repo, ".git", "config");
  writeFileSync(config, readFileSync(config, "utf8").replace("Example/Alpha", "Example/Changed"));

  assert.equal(resolveWick(f, "alpha"), checkout, "valid local mapping must resolve before the collision");
  addConflictingLegacyOrigin(f);
  assert.equal(resolveWick(f, "alpha"), null, "the pinned mapping cannot authorize an ambiguous origin");
});

test("Wick mapped checkout resolution rejects another project's registered Git common directory", (t) => {
  const f = fixture(t);
  const directory = dirname(f.store);
  const beta = join(directory, "beta");
  const alternate = join(directory, "beta-other");
  const alphaGit = join(f.repo, ".git");
  const betaOrigin = "https://github.com/example/beta.git";
  const setOrigin = (gitDir, origin) => writeFileSync(join(gitDir, "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = ${origin}\n`);
  cpSync(f.repo, beta, { recursive: true });
  setOrigin(join(beta, ".git"), betaOrigin);
  f.ok("register", "beta", beta);
  cpSync(beta, alternate, { recursive: true });
  f.ok("creation", "link", "--folder", alternate);
  setOrigin(join(beta, ".git"), "https://github.com/example/changed.git");
  assert.equal(resolveWick(f, "beta"), alternate, "an unregistered alternate clone is a valid mapping");

  // The origin still matches beta, but local tools scope this Git directory to
  // alpha using its registration, regardless of the changed origin.
  setOrigin(alphaGit, betaOrigin);
  renameSync(join(alternate, ".git"), join(directory, "original-alternate-git"));
  writeFileSync(join(alternate, ".git"), `gitdir: ${alphaGit}\n`);
  assert.equal(resolveWick(f, "beta"), null, "matching origin must not override another project's common directory");
});

function swapRouteDuringFinalAuthorityRead(f) {
  const directory = dirname(f.store);
  const counter = join(directory, "git-authority-count");
  writeFileSync(join(directory, "bin", "git"), `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
if (process.argv.includes("--git-dir")) {
  const counter = ${JSON.stringify(counter)};
  const count = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0) + 1;
  fs.writeFileSync(counter, String(count));
  if (count === 2) {
    const state = JSON.parse(fs.readFileSync(process.env.HC_FIXTURE_STATE, "utf8"));
    state.id = "different-core";
    fs.writeFileSync(process.env.HC_FIXTURE_STATE, JSON.stringify(state));
  }
}
const env = { ...process.env, PATH: process.env.PATH.split(path.delimiter).filter(p => p !== path.dirname(process.argv[1])).join(path.delimiter) };
const result = spawnSync("git", process.argv.slice(2), { env, stdio: "inherit" });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
}

test("rechecks the machine route after final legacy origin verification for link and resolve", (t) => {
  for (const action of ["link", "resolve"]) {
    const f = fixture(t);
    const record = join(f.store, "projects", "alpha.md");
    writeFileSync(record, readFileSync(record, "utf8").replace(/^github_repo: .+\n/m, ""));
    if (action === "resolve") f.ok("creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core");
    const before = snapshot(f.store);
    swapRouteDuringFinalAuthorityRead(f);
    const args = action === "link"
      ? ["creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core"]
      : ["creation", "resolve", "alpha", "windows-core"];
    assert.notEqual(f.invoke(args).status, 0, `${action} must reject an alias changed during the last origin lookup`);
    assert.ok(Number(readFileSync(join(dirname(f.store), "git-authority-count"), "utf8")) >= 2, "fixture must reach the final authority origin lookup");
    assert.deepEqual(snapshot(f.store), before);
  }
});

test("rejects a machine route changed at the final store lock for link and resolve", (t) => {
  for (const action of ["link", "resolve"]) {
    const f = fixture(t);
    if (action === "resolve") f.ok("creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core");
    const before = snapshot(f.store);
    const countFile = join(dirname(f.store), "flock-count");
    writeFileSync(join(dirname(f.store), "bin", "flock"), `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const counter = ${JSON.stringify(countFile)};
const count = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0) + 1;
fs.writeFileSync(counter, String(count));
if (count === 2) {
  const state = JSON.parse(fs.readFileSync(process.env.HC_FIXTURE_STATE, "utf8"));
  state.id = "different-core";
  fs.writeFileSync(process.env.HC_FIXTURE_STATE, JSON.stringify(state));
}
const env = { ...process.env, PATH: process.env.PATH.split(path.delimiter).filter(p => p !== path.dirname(process.argv[1])).join(path.delimiter) };
const result = spawnSync("flock", process.argv.slice(2), { env, stdio: ["inherit", "inherit", "inherit", 3] });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
    const args = action === "link"
      ? ["creation", "link", "--folder", windowsRoot, "--machine", "workstation", "--system-id", "windows-core"]
      : ["creation", "resolve", "alpha", "windows-core"];
    assert.notEqual(f.invoke(args).status, 0, `${action} must reject a route changed before acquiring its final lock`);
    assert.ok(Number(readFileSync(countFile, "utf8")) >= 2, "fixture must reach the final lock");
    assert.deepEqual(snapshot(f.store), before);
  }
});

test("fails closed when a legacy origin lookup fails for link and resolve", (t) => {
  for (const action of ["link", "resolve"]) {
    const f = fixture(t);
    if (action === "resolve") f.ok("creation", "link", "--folder", f.repo);
    const beta = join(dirname(f.store), "beta");
    const common = join(beta, ".git");
    mkdirSync(join(common, "objects"), { recursive: true });
    mkdirSync(join(common, "refs"));
    writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
    const config = join(common, "config");
    writeFileSync(config, '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/example/beta.git\n');
    f.ok("register", "beta", beta);
    const record = join(f.store, "projects", "beta.md");
    writeFileSync(record, readFileSync(record, "utf8").replace(/^github_repo: .+\n/m, ""));
    writeFileSync(config, '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/example/alpha.git\n');
    const before = snapshot(f.store);
    const marker = join(dirname(f.store), "git-failed");
    writeFileSync(join(dirname(f.store), "bin", "git"), `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
if (process.argv.includes("--git-dir") && process.argv.includes(${JSON.stringify(common)})) {
  fs.writeFileSync(${JSON.stringify(marker)}, "failed");
  process.exit(128);
}
const env = { ...process.env, PATH: process.env.PATH.split(path.delimiter).filter(p => p !== path.dirname(process.argv[1])).join(path.delimiter) };
const result = spawnSync("git", process.argv.slice(2), { env, stdio: "inherit" });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
    const args = action === "link" ? ["creation", "link", "--folder", f.repo] : ["creation", "resolve", "alpha", "linux-core"];
    assert.notEqual(f.invoke(args).status, 0, `${action} must not treat a failed origin lookup as an absent origin`);
    assert.equal(readFileSync(marker, "utf8"), "failed", "fixture must exercise the failed legacy lookup");
    assert.deepEqual(snapshot(f.store), before);
  }
});

test("detects a legacy registration collision from Git remotes/origin storage", (t) => {
  const f = fixture(t);
  const beta = join(dirname(f.store), "beta");
  const common = join(beta, ".git");
  mkdirSync(join(common, "objects"), { recursive: true });
  mkdirSync(join(common, "refs"));
  writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
  const config = join(common, "config");
  writeFileSync(config, '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/example/beta.git\n');
  f.ok("register", "beta", beta);
  const record = join(f.store, "projects", "beta.md");
  const registered = readFileSync(record, "utf8");
  assert.match(registered, /^github_repo: .+\n/m);
  writeFileSync(record, registered.replace(/^github_repo: .+\n/m, ""));
  writeFileSync(config, "[core]\n\trepositoryformatversion = 0\n\tbare = false\n");
  mkdirSync(join(common, "remotes"));
  const remote = join(common, "remotes", "origin");
  writeFileSync(remote, "URL: https://github.com/example/beta.git\n");
  const row = { project: "alpha", systemId: "linux-core", folder: f.repo };
  assert.deepEqual(JSON.parse(f.ok("creation", "link", "--folder", f.repo)), row,
    "a readable noncolliding legacy remote must not prevent selection");
  writeFileSync(remote, "URL: https://github.com/example/alpha.git\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(dirname(f.store), "no-global-config");
  const origin = spawnSync("git", ["--git-dir", common, "remote", "get-url", "--all", "origin"], { env, encoding: "utf8" });
  assert.ifError(origin.error);
  assert.equal(origin.status, 0, origin.stderr);
  assert.equal(origin.stdout, "https://github.com/example/alpha.git\n");
  const before = snapshot(f.store);
  const collision = f.invoke(["creation", "link", "--folder", f.repo]);
  assert.notEqual(collision.status, 0, "effective legacy origin must collide with the pinned project");
  assert.match(collision.stderr, /ambig|multiple/i, "refusal must identify the collision, not an origin inspection error");
  assert.deepEqual(snapshot(f.store), before);
});
