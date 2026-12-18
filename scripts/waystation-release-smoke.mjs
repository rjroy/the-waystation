import { spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("./waystation-install.mjs", import.meta.url));
const project = "releasesmoke";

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
  const home = join(workDir, "home");
  const cwd = join(workDir, "cwd");
  const configHome = join(home, ".config");
  const config = join(workDir, "host.json");
  const cli = join(home, ".local/bin/waystation");
  const openCodeConfig = join(configHome, "opencode/opencode.jsonc");
  const herdrHome = join(configHome, "herdr-app");
  const repo = join(cwd, "repo");
  const unitName = "waystation-service.service";
  const unitDir = join(configHome, "systemd/user");
  const runtimeDir = join(workDir, "run");
  const node = realpathSync(process.execPath);
  const service = {
    node, runtimeDir, ingress: "local",
    unit: join(unitDir, unitName),
    unitSource: join(home, "units", unitName),
    store: join(workDir, "store"),
    socket: join(runtimeDir, "w/s"),
  };
  if (Buffer.byteLength(service.socket) > 107) {
    throw new Error("Release smoke needs a shorter scratch path for the Unix socket");
  }
  const wants = join(unitDir, "default.target.wants", unitName);
  const wickUnits = ["wick-daily.service", "wick-daily.timer"];
  const [wickService, wickTimer] = wickUnits.map((name) => join(unitDir, name));
  const wickReader = ["main.js", "mod.json"].map((name) => join(herdrHome, "mods/wick-reader", name));
  const wickWants = ["default.target", "timers.target"].flatMap((target) =>
    wickUnits.map((name) => join(unitDir, `${target}.wants`, name)));
  const env = {
    PATH: "/usr/bin:/bin", HOME: home, TMPDIR: join(workDir, "tmp"),
    XDG_CONFIG_HOME: configHome, XDG_RUNTIME_DIR: runtimeDir,
    XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local/state"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "",
    WAYSTATION_STORE: service.store, WAYSTATION_MODE: "local",
  };
  const options = { cwd, env };
  for (const path of [cwd, env.TMPDIR, dirname(cli), dirname(openCodeConfig), dirname(service.unitSource),
    dirname(wants), dirname(service.socket)]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  const admin = join(app, "bin/waystation.mjs");
  run("Initialize staged CLI store", node, [admin, "init"], options);
  // This origin is used only to plan client configuration. The daemon probe
  // below uses the separate private socket and does not contact this origin.
  const waystationService = { url: "https://waystation.release-smoke.invalid", project };
  writeFileSync(config, JSON.stringify({ appDir: null, openCodeConfig, herdrHome,
    activation: { cli, herdr: true, wickDaily: true }, service, waystationService }), { mode: 0o600, flag: "wx" });
  const { activation, ingress } = JSON.parse(
    run("Plan fresh release", node, [installer, "plan", "--config", config, "--artifact", staged], options),
  );
  if (activation?.mode !== "fresh" || activation.current !== null ||
      activation.next?.appDir !== app || !["opencode", "herdr"].every((client) => activation.components?.includes(client)) ||
      ingress?.next !== "local") {
    throw new Error("Installer did not produce a fresh local plan for the staged app and Herdr payload");
  }
  const wick = activation.wickDaily;
  if (!activation.components.includes("wick-daily") || wick?.servicePath !== wickService ||
      wick.timerPath !== wickTimer || wick.scheduled !== false ||
      !Array.isArray(wick.readerPaths) || wick.readerPaths.length !== wickReader.length ||
      !wickReader.every((path) => wick.readerPaths.includes(path) &&
        activation.herdrActions?.some((action) => action.path === path))) {
    throw new Error("Installer did not plan the staged Wick Daily units and Herdr reader without scheduling");
  }
  for (const path of [cli, openCodeConfig, service.unit, service.unitSource, wants, service.socket, herdrHome,
    wickService, wickTimer, ...wickWants]) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`Installer plan unexpectedly created ${path}`);
  }

  run("Initialize scratch Git project", "git", ["init", "--quiet", "--template=", repo], options);
  run("Register scratch Git project", node, [admin, "register", project, repo], options);
  await probeDaemon(node, join(app, "bin/waystation-service.mjs"), service.socket, {
    cwd, env: { ...env, WAYSTATION_SOCKET: service.socket, WAYSTATION_INGRESS: "local" },
  });
}
