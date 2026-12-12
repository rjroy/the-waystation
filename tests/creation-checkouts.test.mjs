import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startHttpsFixture } from "./https-fixture.mjs";

const cli = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
const service = new URL("../src/service-socket.mjs", import.meta.url).href;
const checkoutModule = new URL("../src/creation-checkouts.mjs", import.meta.url).href;
const exec = promisify(execFile);
const origin = "https://github.com/Example/Alpha.git";
const otherOrigin = "https://github.com/other/project.git";

function bounded(promise, milliseconds, message) {
  let timer;
  const deadline = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(message)), milliseconds); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true }).map((entry) => [
    entry.name, entry.isDirectory() ? snapshot(join(path, entry.name)) : readFileSync(join(path, entry.name), "utf8"),
  ]));
}

async function fixture(t, authorityGitEnv = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-creation-checkouts-");
  const store = join(dir, "store");
  const decoy = join(dir, "decoy");
  const bin = join(dir, "bin");
  const authorityBin = join(dir, "authority-bin");
  const repo = join(dir, "alpha");
  const socket = join(dir, "s");
  let daemon, exited, ready, closeRelay;
  const relaySockets = new Set();
  t.after(async () => {
    try {
      const closed = closeRelay?.();
      for (const connection of relaySockets) connection.destroy();
      if (closed) await bounded(closed, 5000, "creation HTTPS relay did not close");
    } finally {
      try {
        if (daemon) {
          if (daemon.connected) daemon.disconnect();
          let exit;
          try {
            exit = await bounded(exited, 5000, "creation authority did not exit after IPC shutdown");
          } catch (error) {
            daemon.kill("SIGKILL");
            await bounded(exited, 2000, "creation authority did not exit after SIGKILL");
            throw error;
          }
          if (ready) assert.deepEqual(exit, { code: 0, signal: null }, "authority must shut down cleanly");
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  mkdirSync(bin);
  mkdirSync(authorityBin);
  writeFileSync(join(bin, "hc"), `#!${process.execPath}
if (process.env.CREATION_PROBE_TRACE) {
  require("node:fs").appendFileSync(process.env.CREATION_PROBE_TRACE,
    JSON.stringify({ tool: "hc", cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");
}
const args = process.argv.slice(2).join(" ");
if (args === "server status --json") console.log(JSON.stringify({ core: { id: "linux-core" } }));
else if (args === "machine ls --json") console.log(JSON.stringify({ machines: [] }));
else process.exitCode = 2;
`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"),
    GIT_CONFIG_NOSYSTEM: "1" };
  const adminEnv = { ...env, WAYSTATION_MODE: "local", WAYSTATION_STORE: store };
  const sync = (file, args, options = env) => {
    const result = spawnSync(file, args, { cwd: dir, env: options, encoding: "utf8", timeout: 10000, killSignal: "SIGKILL" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${file} ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  const admin = (...args) => sync(process.execPath, [cli, ...args], adminEnv);
  const git = (...args) => sync("git", args);
  const makeRepo = (folder, remote) => {
    git("init", "-q", folder);
    git("-C", folder, "remote", "add", "origin", remote);
  };
  admin("init");
  makeRepo(repo, origin);
  mkdirSync(join(repo, "src"));
  admin("register", "alpha", repo);
  daemon = spawn(process.execPath, ["--input-type=module", "-e", `
    import { startService } from ${JSON.stringify(service)};
    const server = await startService({ store: process.argv[1], socket: process.argv[2], applicationWrite: true });
    process.once("disconnect", () => {
      server.stopWorkers();
      server.closeIdleConnections();
      server.close((error) => {
        if (error) {
          console.error(error);
          process.exitCode = 1;
        }
      });
    });
    process.send("ready");
  `, store, socket], { cwd: dir, env: { ...env, ...authorityGitEnv, PATH: `${authorityBin}:${process.env.PATH}` },
    stdio: ["ignore", "ignore", "inherit", "ipc"] });
  // Parent-initiated IPC disconnect can leave "close" waiting for IPC EOF
  // even after the child exits. There are no subprocess stdio pipes to drain.
  exited = new Promise((done) => {
    daemon.once("exit", (code, signal) => done({ code, signal }));
    daemon.once("error", (error) => done({ error }));
  });
  await Promise.race([
    once(daemon, "message", { signal: AbortSignal.timeout(10000) }).then(([message]) => assert.equal(message, "ready")),
    exited.then((exit) => assert.fail(`creation authority exited before listening: ${JSON.stringify(exit)}`)),
  ]);
  ready = true;
  // Register the relay's close callback with our ordered, bounded teardown.
  const tls = await startHttpsFixture({ after(close) { closeRelay = close; } }, dir, {
    handler(req, res) {
      const connection = req.socket;
      if (!relaySockets.has(connection)) {
        relaySockets.add(connection);
        connection.once("close", () => relaySockets.delete(connection));
      }
      const upstream = httpRequest({
        socketPath: socket, path: req.url, method: req.method, headers: req.headers, agent: false,
        signal: AbortSignal.timeout(6000),
      }, (response) => {
        response.on("error", (error) => res.destroy(error));
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      upstream.on("error", (error) => res.destroy(error));
      req.on("error", (error) => upstream.destroy(error));
      res.once("close", () => upstream.destroy());
      req.pipe(upstream);
    },
  });
  const client = { ...env, WAYSTATION_URL: tls.url, WAYSTATION_PROJECT: "alpha", WAYSTATION_STORE: decoy,
    NODE_EXTRA_CA_CERTS: tls.caFile };
  const command = (args, overrides, cwd = dir) => {
    const configured = Object.fromEntries(Object.entries({ ...client, ...overrides }).filter(([, value]) => value !== undefined));
    return exec(process.execPath, [cli, "creation", ...args], {
      cwd, env: configured, timeout: 10000, killSignal: "SIGKILL",
    });
  };
  const json = async (...args) => JSON.parse((await command(...args)).stdout);
  const wick = (project, overrides) => JSON.parse(sync(process.execPath, ["--input-type=module", "-e", `
    import { resolveWickCheckout } from ${JSON.stringify(checkoutModule)};
    console.log(JSON.stringify(resolveWickCheckout(process.argv[1], process.argv[2])));
  `, store, project], { ...env, ...overrides }));
  return { dir, store, decoy, repo, socket, bin, authorityBin, command, json, wick, admin, git, makeRepo };
}

function denied(promise, diagnostic) {
  return assert.rejects(promise, (error) => {
    assert.equal(error.code, 1, error.stderr);
    assert.equal(error.stdout, "");
    assert.doesNotMatch(error.stderr, /ERR_MODULE_NOT_FOUND|SyntaxError|ReferenceError/);
    if (diagnostic) assert.match(error.stderr, diagnostic);
    return true;
  });
}

const remember = (folder) => ["remember", "--folder", folder];
const resolve = ["resolve", "alpha", "linux-core"];
const checkout = (folder) => ({ project: "alpha", systemId: "linux-core", folder });

function removePinnedIdentity(f, project) {
  const record = join(f.store, "projects", `${project}.md`);
  const registered = readFileSync(record, "utf8");
  assert.match(registered, /^github_repo: .+\n/m);
  const legacy = registered.replace(/^github_repo: .+\n/m, "");
  writeFileSync(record, legacy);
  return { record, legacy };
}

test("creation application commands reject local mode and socket-only transport", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const before = snapshot(f.store);
  for (const overrides of [
    { WAYSTATION_MODE: "local" },
    { WAYSTATION_URL: undefined, WAYSTATION_MODE: "local" },
    { WAYSTATION_URL: undefined, WAYSTATION_MODE: "service", WAYSTATION_SOCKET: f.socket },
  ]) {
    for (const args of [["list"], ["identify", "--folder", f.repo], remember(f.repo), resolve]) {
      await denied(f.command(args, { ...overrides, WAYSTATION_STORE: f.store }), /local|service|https|socket|waystation_url/i);
    }
  }
  assert.deepEqual(snapshot(f.store), before);
  assert.deepEqual(await f.json(["list"]), { checkouts: [] });
});

test("the HTTPS CLI remembers and resolves each observed directory without rewriting registration", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const record = join(f.store, "projects", "alpha.md");
  const registered = readFileSync(record, "utf8");
  const child = join(f.repo, "src");
  assert.deepEqual(await f.json(remember(f.repo)), checkout(f.repo));
  assert.deepEqual(await f.json(remember(child)), checkout(child));
  await denied(f.command(resolve));
  assert.deepEqual(await f.json([...resolve, "--folder", child]), { ...checkout(child), machine: null });
  assert.deepEqual(await f.json([...resolve, "--folder", f.repo]), { ...checkout(f.repo), machine: null });
  assert.equal(readFileSync(record, "utf8"), registered);
  assert.equal(existsSync(f.decoy), false);
});

test("checkout verification launches Git and Herdr outside the workspace even when the CLI starts inside it", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const folder = join(f.repo, "src");
  const trace = join(f.dir, "creation-probe.log");
  writeFileSync(join(f.bin, "git"), `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const { delimiter } = require("node:path");
const args = process.argv.slice(2);
appendFileSync(process.env.CREATION_PROBE_TRACE, JSON.stringify({ tool: "git", cwd: process.cwd(), args }) + "\\n");
const env = { ...process.env, PATH: process.env.PATH.split(delimiter).slice(1).join(delimiter) };
process.exitCode = spawnSync("git", args, { env, stdio: "inherit" }).status ?? 1;
`, { mode: 0o755 });
  const overrides = { CREATION_PROBE_TRACE: trace };
  assert.deepEqual(await f.json(["identify", "--folder", folder, "--system-id", "linux-core"], overrides, folder),
    { project: "alpha" });
  assert.deepEqual(await f.json(remember(folder), overrides, folder), checkout(folder));
  await denied(f.command([...resolve, "--folder", f.repo], overrides, folder));
  assert.deepEqual(await f.json([...resolve, "--folder", folder], overrides, folder), { ...checkout(folder), machine: null });

  const calls = readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(calls.some(({ tool, args }) => tool === "hc" && args[0] === "server" && args[1] === "status"),
    "the client must verify the actual local core");
  assert.ok(calls.some(({ tool, args }) => tool === "git" && args.includes(folder) && args.includes("rev-parse")),
    "the Git probe must receive the exact observed folder as data");
  for (const { tool, cwd } of calls) {
    const inside = relative(f.repo, cwd);
    assert.ok(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside),
      `${tool} inherited a working directory inside the observed repository: ${cwd}`);
  }
});

test("refresh hides stale checkout identity and the same folder can be remembered again", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const folder = join(f.repo, "src");
  const expected = checkout(folder);
  assert.deepEqual(await f.json(remember(folder)), expected);
  assert.deepEqual(await f.json(["list"]), { checkouts: [expected] });
  f.git("-C", f.repo, "remote", "set-url", "origin", otherOrigin);
  f.admin("refresh-repository", "alpha");
  assert.match(readFileSync(join(f.store, "projects", "alpha.md"), "utf8"), /^github_repo:.+github\.com\/other\/project/m);

  const stale = await f.json(["list"]);
  await denied(f.command([...resolve, "--folder", folder]));
  assert.deepEqual(await f.json(remember(folder)), expected, "the old identity must not block correcting the same key");
  assert.deepEqual(await f.json(["list"]), { checkouts: [expected] }, "only the corrected checkout should be listed");
  assert.deepEqual(await f.json([...resolve, "--folder", folder]), { ...expected, machine: null });
  assert.deepEqual(stale, { checkouts: [] }, "a stale displayed row can suppress the client's corrective remember");
});

test("the Linux client refuses a Windows drive path for its local core", { timeout: 30000, skip: process.platform !== "linux" }, async (t) => {
  const f = await fixture(t);
  const before = snapshot(f.store);
  await denied(f.command(remember("C:\\Users\\Tester\\Projects\\Alpha")));
  assert.deepEqual(snapshot(f.store), before);
});

test("the caller honors ordinary Git URL rewrites but ignores inherited Git selectors", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const contaminated = {
    GIT_DIR: join(f.dir, "not-a-repository"),
    GIT_WORK_TREE: f.dir,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${otherOrigin}.insteadOf`,
    GIT_CONFIG_VALUE_0: origin,
  };
  assert.deepEqual(await f.json(remember(f.repo), contaminated), checkout(f.repo));
  assert.deepEqual(await f.json(resolve, contaminated), { ...checkout(f.repo), machine: null });

  const home = join(f.dir, "rewritten-home");
  mkdirSync(home);
  writeFileSync(join(home, ".gitconfig"), `[url "${otherOrigin}"]\n\tinsteadOf = ${origin}\n`);
  const before = snapshot(f.store);
  const rewrites = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  await denied(f.command(remember(f.repo), rewrites));
  await denied(f.command(resolve, rewrites));
  assert.deepEqual(snapshot(f.store), before);
  assert.deepEqual(await f.json(resolve), { ...checkout(f.repo), machine: null });
});

test("the authority resolves a legacy registration without migrating it", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { GIT_CONFIG_COUNT: "0" });
  const { record, legacy } = removePinnedIdentity(f, "alpha");
  const folder = join(f.repo, "src");
  assert.deepEqual(await f.json(remember(folder)), checkout(folder));
  assert.deepEqual(await f.json(resolve), { ...checkout(folder), machine: null });
  assert.equal(readFileSync(record, "utf8"), legacy, "creation reads and writes must not migrate the legacy registration");

  f.admin("refresh-repository", "alpha");
  const pinned = readFileSync(record, "utf8");
  assert.match(pinned, /^github_repo:.+github\.com\/example\/alpha/m);
  assert.deepEqual(await f.json(resolve), { ...checkout(folder), machine: null });
  assert.equal(readFileSync(record, "utf8"), pinned);
});

test("Wick cannot fall back to a valid checkout remembered through HTTPS", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const other = join(f.dir, "alpha-other");
  cpSync(f.repo, other, { recursive: true });
  assert.deepEqual(await f.json(remember(other)), checkout(other));
  assert.equal(f.wick("alpha"), f.repo);

  f.git("-C", f.repo, "remote", "set-url", "origin", otherOrigin);
  assert.deepEqual(await f.json(resolve), { ...checkout(other), machine: null });
  assert.equal(f.wick("alpha"), null, "a valid Creation cannot become a Wick execution directory");
});

test("Wick ignores malformed Creation inventory while verifying the registered checkout", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const folder = join(f.repo, "src");
  await f.json(remember(folder));
  const history = readdirSync(f.store).filter((name) => name.endsWith(".json") &&
    JSON.parse(readFileSync(join(f.store, name), "utf8")).checkouts?.some((row) => row.folder === folder));
  assert.equal(history.length, 1, "remember must have persisted shared history");
  writeFileSync(join(f.store, history[0]), "invalid Creation inventory\n");
  assert.equal(f.wick("alpha"), f.repo);
});

test("the authority refuses a legacy origin that disappears even when the caller's clone is unchanged", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const { record, legacy } = removePinnedIdentity(f, "alpha");
  const other = join(f.dir, "alpha-other");
  cpSync(f.repo, other, { recursive: true });
  assert.deepEqual(await f.json(remember(other)), checkout(other));
  assert.equal(f.wick("alpha"), f.repo);
  f.git("-C", f.repo, "remote", "remove", "origin");
  const before = snapshot(f.store);
  await denied(f.command(resolve));
  await denied(f.command(remember(other)));
  assert.deepEqual(snapshot(f.store), before);
  assert.equal(f.wick("alpha"), null);
  assert.equal(readFileSync(record, "utf8"), legacy);
});

test("the authority rejects collisions with a legacy registration using Git remotes/origin", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { GIT_CONFIG_COUNT: "0" });
  const beta = join(f.dir, "beta");
  f.makeRepo(beta, "https://github.com/example/beta.git");
  f.admin("register", "beta", beta);
  const { record, legacy } = removePinnedIdentity(f, "beta");
  f.git("-C", beta, "remote", "remove", "origin");
  const remotes = join(beta, ".git", "remotes");
  mkdirSync(remotes);
  const remote = join(remotes, "origin");
  writeFileSync(remote, "URL: https://github.com/example/beta.git\n");
  const inherited = { GIT_CONFIG_COUNT: "0" };
  assert.equal(f.wick("alpha", inherited), f.repo, "a readable noncolliding legacy origin is allowed");
  assert.deepEqual(await f.json(remember(f.repo)), checkout(f.repo));
  writeFileSync(remote, "URL: https://github.com/example/alpha.git\n");
  assert.equal(f.git("--git-dir", join(beta, ".git"), "remote", "get-url", "--all", "origin").trim(),
    "https://github.com/example/alpha.git");
  const before = snapshot(f.store);
  await denied(f.command(remember(join(f.repo, "src"))), /409|ambig/i);
  await denied(f.command(resolve));
  assert.deepEqual(snapshot(f.store), before);
  assert.equal(f.wick("alpha", inherited), null, "the legacy Git origin conflicts with alpha's pinned identity");
  assert.equal(readFileSync(record, "utf8"), legacy);
});

test("an authority-side legacy Git failure is not treated as an absent origin", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const beta = join(f.dir, "beta");
  f.makeRepo(beta, "https://github.com/example/beta.git");
  f.admin("register", "beta", beta);
  removePinnedIdentity(f, "beta");
  assert.deepEqual(await f.json(remember(f.repo)), checkout(f.repo));
  const marker = join(f.dir, "failed-authority-git");
  writeFileSync(join(f.authorityBin, "git"), `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { delimiter } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--git-dir" && args[1] === ${JSON.stringify(join(beta, ".git"))}) {
  writeFileSync(${JSON.stringify(marker)}, "failed");
  process.exit(128);
}
const env = { ...process.env, PATH: process.env.PATH.split(delimiter).slice(1).join(delimiter) };
process.exitCode = spawnSync("git", args, { env, stdio: "inherit" }).status ?? 1;
`, { mode: 0o755 });
  const before = snapshot(f.store);
  for (const args of [remember(join(f.repo, "src")), resolve]) {
    await denied(f.command(args));
    assert.equal(readFileSync(marker, "utf8"), "failed", "the authority must encounter the failed legacy Git lookup");
    rmSync(marker);
  }
  assert.deepEqual(snapshot(f.store), before);
});

test("the authority refuses to remember an identity changed during legacy Git verification", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  removePinnedIdentity(f, "alpha");
  const common = join(f.repo, ".git");
  const marker = join(f.dir, "changed-authority-origin");
  writeFileSync(join(f.authorityBin, "git"), `#!${process.execPath}
const { existsSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { delimiter } = require("node:path");
const args = process.argv.slice(2);
const marker = ${JSON.stringify(marker)};
const common = ${JSON.stringify(common)};
const env = { ...process.env, PATH: process.env.PATH.split(delimiter).slice(1).join(delimiter) };
const git = (args) => spawnSync("git", args, { env, stdio: "inherit" }).status ?? 1;
const status = git(args);
if (status === 0 && !existsSync(marker) && args[0] === "--git-dir" && args[1] === common &&
    args.includes("get-url")) {
  if (git(["--git-dir", common, "remote", "set-url", "origin", ${JSON.stringify(otherOrigin)}]) !== 0) process.exit(1);
  writeFileSync(marker, "changed");
}
process.exitCode = status;
`, { mode: 0o755 });
  const before = snapshot(f.store);
  await denied(f.command(remember(join(f.repo, "src"))));
  assert.equal(readFileSync(marker, "utf8"), "changed");
  assert.deepEqual(snapshot(f.store), before);
});
