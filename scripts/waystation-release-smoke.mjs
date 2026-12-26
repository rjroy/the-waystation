import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const project = "releasesmoke";

// The Herdr layout carries the client routing on its `spaces` block.
function findSpaces(node) {
  if (!node || typeof node !== "object") return undefined;
  if (node.content?.props?.part === "spaces") return node.content.props;
  for (const value of Object.values(node)) {
    const found = findSpaces(value);
    if (found) return found;
  }
  return undefined;
}

function clientPaths(configHome) {
  return {
    openCodeConfig: join(configHome, "opencode/opencode.json"),
    herdrHome: join(configHome, "herdr-app"),
  };
}

function wickDirectories(home) {
  const state = join(home, ".local/state/wick-daily");
  const library = join(home, ".local/share/wick");
  return [state, join(state, "workspace"), library, join(library, "editions")];
}

function assertClients(configHome, release, origin) {
  const { openCodeConfig, herdrHome } = clientPaths(configHome);
  const config = JSON.parse(readFileSync(openCodeConfig, "utf8"));
  assert.deepEqual(config.plugins, [{
    package: join(release, "app"),
    options: { serviceUrl: origin },
  }], `Expected one local Waystation plugin in ${openCodeConfig}`);

  const layout = JSON.parse(readFileSync(join(herdrHome, "layouts/waystation.json"), "utf8"));
  const service = findSpaces(layout)?.waystationService;
  if (!service || service.url !== origin ||
      service.args?.[0] !== join(release, "app/bin/waystation-herdr.mjs") || !service.command) {
    throw new Error(`Installed Herdr layout does not carry the expected waystationService routing in ${herdrHome}`);
  }
  assert.ok(lstatSync(join(herdrHome, "mods/waystation-creations/mod.json")).isFile(),
    `Expected the Waystation creations mod in ${herdrHome}`);
}

function scratchEnvironment(workDir) {
  const home = join(workDir, "home");
  return {
    PATH: "/usr/bin:/bin", HOME: home, TMPDIR: join(workDir, "tmp"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_RUNTIME_DIR: join(workDir, "run"),
    XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local/state"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "",
  };
}

function run(label, executable, args, options) {
  const result = spawnSync(executable, args, {
    ...options, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000, killSignal: "SIGKILL",
  });
  if (result.error) throw new Error(`${label}: ${result.error.message}`, { cause: result.error });
  if (result.status !== 0) {
    const diagnostic = (result.stderr.trim() || result.stdout.trim()).slice(0, 4096);
    throw new Error(`${label} failed (${result.signal ?? result.status}): ${diagnostic}`);
  }
  return result.stdout;
}

function readWork(socketPath, signal) {
  const body = JSON.stringify({ project });
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path: "/v1/work", method: "POST", agent: false, signal,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", (chunk) => {
        text += chunk;
        if (text.length > 4096) req.destroy(new Error("Oversized /v1/work response"));
      });
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error(`/v1/work returned HTTP ${res.statusCode}: ${text}`);
          const work = JSON.parse(text);
          if (work?.project !== project || !Array.isArray(work.ready) || work.ready.length !== 0 ||
              !Array.isArray(work.inProgress) || work.inProgress.length !== 0) {
            throw new Error(`Unexpected /v1/work response for ${project}: ${text}`);
          }
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function waitForClose(closed) {
  const timer = new AbortController();
  try {
    return await Promise.race([closed, delay(4000, null, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

async function probeDaemon(node, entrypoint, socket, options) {
  const child = spawn(node, [entrypoint], { ...options, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  let spawnError;
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
  const stopped = new AbortController();
  const closed = new Promise((resolve) => {
    child.once("error", (error) => { spawnError = error; });
    child.once("close", (code, signal) => {
      stopped.abort(new Error(`Staged daemon exited (${spawnError?.message ?? signal ?? code})`));
      resolve({ code, signal });
    });
  });
  const startup = AbortSignal.timeout(15_000);
  const runSignal = AbortSignal.any([stopped.signal, startup]);
  let failure;
  try {
    for (;;) {
      runSignal.throwIfAborted();
      try {
        await readWork(socket, AbortSignal.any([runSignal, AbortSignal.timeout(6000)]));
        break;
      } catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
        await delay(50, undefined, { signal: runSignal });
      }
    }
    const stat = statSync(socket);
    if (!stat.isSocket() || stat.uid !== process.geteuid() || (stat.mode & 0o7777) !== 0o600) {
      throw new Error("Expected an owner-private 0600 Unix socket from the staged daemon");
    }
  } catch (error) {
    failure = stopped.signal.reason ?? (startup.aborted ? new Error("Staged daemon startup timed out") : error);
  }

  const signalled = !stopped.signal.aborted && child.kill("SIGTERM");
  let shutdownFailure;
  const result = await waitForClose(closed);
  if (!result) {
    child.kill("SIGKILL");
    shutdownFailure = await waitForClose(closed)
      ? "Staged daemon required SIGKILL to stop"
      : "Staged daemon did not exit after SIGKILL";
  } else if (!signalled || result.code !== 0) {
    shutdownFailure = stopped.signal.reason.message;
  }
  if (failure || shutdownFailure) {
    const detail = [failure?.message, shutdownFailure].filter(Boolean);
    if (stderr.trim()) detail.push(stderr.trim());
    throw new Error([...new Set(detail)].join("\n"), { cause: failure });
  }
}

export async function smokeStagedRelease(staged, workDir) {
  const app = join(staged, "app");
  const installer = join(app, "scripts/install.sh");
  if (!lstatSync(installer, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Staged release is missing app/scripts/install.sh");
  }
  const store = join(workDir, "store");
  const env = { ...scratchEnvironment(workDir), WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  const cwd = join(workDir, "cwd");
  const configHome = env.XDG_CONFIG_HOME;
  const cli = join(env.HOME, ".local/bin/waystation");
  const { openCodeConfig, herdrHome } = clientPaths(configHome);
  const repo = join(cwd, "repo");
  const unitName = "waystation-service.service";
  const unitDir = join(configHome, "systemd/user");
  const node = realpathSync(process.execPath);
  const root = join(workDir, "root");
  const socket = join(env.XDG_RUNTIME_DIR, "w/s");
  if (Buffer.byteLength(socket) > 107) {
    throw new Error("Release smoke needs a shorter scratch path for the Unix socket");
  }
  const wickUnits = ["wick-daily.service", "wick-daily.timer"];
  const [wickService, wickTimer] = wickUnits.map((name) => join(unitDir, name));
  const wickReader = ["main.js", "mod.json"].map((name) => join(herdrHome, "mods/wick-reader", name));
  const options = { cwd, env };
  for (const path of [cwd, env.TMPDIR, dirname(cli), dirname(openCodeConfig), dirname(unitDir),
    dirname(socket), dirname(root), dirname(store)]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  const admin = join(app, "bin/waystation.mjs");
  run("Initialize staged CLI store", node, [admin, "init"], options);

  // The installer drives the user manager, which CI does not have. Give it a
  // stub that records the calls and reports an inactive service, so the
  // install runs its real file operations without a live systemd.
  const stubBin = join(workDir, "bin");
  mkdirSync(stubBin, { recursive: true, mode: 0o700 });
  const systemctlStub = join(stubBin, "systemctl");
  const logPath = join(workDir, "systemctl.log");
  writeFileSync(systemctlStub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${logPath}"
case "$*" in
  *"is-active"*) exit 1 ;;
  *) exit 0 ;;
esac
`, { mode: 0o700 });
  // This origin is used only to configure the clients. The daemon probe below
  // uses the separate private socket and does not contact this origin.
  const origin = "https://waystation.release-smoke.invalid";
  writeFileSync(openCodeConfig, "{}\n", { mode: 0o600, flag: "wx" });

  run("Install staged release", "bash", [installer,
    "--release", staged,
    "--root", root,
    "--store", store,
    "--cli", cli,
    "--opencode", openCodeConfig,
    "--herdr", herdrHome,
    "--unit-dir", unitDir,
    "--ingress", "local",
    "--url", origin,
    "--node", node,
    "--no-start",
  ], { ...options, env: { ...env, PATH: `${stubBin}:${env.PATH}` } });

  // The install must have produced the service, CLI link, both clients, and
  // the Wick Daily files without scheduling the timer.
  const unit = join(unitDir, unitName);
  for (const path of [unit, wickService, wickTimer, ...wickReader]) {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`Install did not create ${path}`);
  }
  for (const path of wickDirectories(env.HOME)) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    assert.ok(stat?.isDirectory() && (stat.mode & 0o777) === 0o700, `Expected a private directory at ${path}`);
  }
  const wickPayload = join(app, "wick-daily");
  assert.equal(readFileSync(wickTimer, "utf8"), readFileSync(join(wickPayload, "wick-daily.timer"), "utf8"));
  for (const [index, name] of ["main.js", "mod.json"].entries()) {
    assert.deepEqual(readFileSync(wickReader[index]), readFileSync(join(wickPayload, "wick-reader", name)));
  }
  const wickUnitText = readFileSync(wickService, "utf8");
  assert.ok(wickUnitText.includes(`WorkingDirectory=${join(root, "release/app/wick-daily")}`) &&
    wickUnitText.includes(`Requisite=${unitName}`), "Expected Wick Daily to use the installed service release");
  assert.equal(lstatSync(join(env.XDG_DATA_HOME, "mise"), { throwIfNoEntry: false }), undefined,
    "--no-start must not provision the Wick runtime");
  const cliLink = lstatSync(cli, { throwIfNoEntry: false });
  if (!cliLink?.isSymbolicLink() || realpathSync(cli) !== realpathSync(join(root, "release/app/bin/waystation.mjs"))) {
    throw new Error("Install did not link the CLI to the installed release");
  }
  const unitText = readFileSync(unit, "utf8");
  if (!unitText.includes(join(root, "release/app/bin/waystation-service.mjs")) ||
      !unitText.includes("WAYSTATION_INGRESS=local") || !unitText.includes(store)) {
    throw new Error("Installed service unit does not point at the installed release");
  }
  assertClients(configHome, join(root, "release"), origin);
  const systemctlLog = readFileSync(logPath, "utf8");
  if (/\b(?:enable|start|restart)\b/.test(systemctlLog)) {
    throw new Error("Install activated a unit despite --no-start");
  }

  const desktop = join(workDir, "desktop");
  const desktopEnv = scratchEnvironment(desktop);
  for (const path of [desktopEnv.HOME, desktopEnv.TMPDIR, desktopEnv.XDG_RUNTIME_DIR]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  run("Install staged release clients on clean desktop", "bash", [
    installer, "--clients-only", "--release", staged, "--node", node,
  ], {
    cwd: desktop,
    env: { ...desktopEnv, PATH: `${stubBin}:${desktopEnv.PATH}`, WAYSTATION_URL: origin },
  });
  assertClients(desktopEnv.XDG_CONFIG_HOME, join(desktopEnv.HOME, ".local/lib/waystation-client/release"), origin);
  assert.equal(readFileSync(logPath, "utf8"), systemctlLog, "--clients-only must not call systemctl");
  for (const path of [
    join(desktopEnv.HOME, ".local/lib/waystation-service"),
    join(desktopEnv.HOME, ".local/bin/waystation"),
    join(desktopEnv.XDG_CONFIG_HOME, "systemd/user"),
    join(desktopEnv.XDG_DATA_HOME, "waystation"),
    join(desktopEnv.XDG_STATE_HOME, "waystation"),
    join(desktopEnv.XDG_DATA_HOME, "mise"),
    join(clientPaths(desktopEnv.XDG_CONFIG_HOME).herdrHome, "mods/wick-reader"),
    ...wickDirectories(desktopEnv.HOME),
  ]) {
    assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `--clients-only must not create ${path}`);
  }

  run("Initialize scratch Git project", "git", ["init", "--quiet", "--template=", repo], options);
  run("Register scratch Git project", node, [admin, "register", project, repo], options);
  await probeDaemon(node, join(app, "bin/waystation-service.mjs"), socket, {
    cwd, env: { ...env, WAYSTATION_SOCKET: socket, WAYSTATION_INGRESS: "local" },
  });
}
