// Opt-in subprocess preload. Gate actual issue-file I/O and observe lock waits
// and knowledge opens, without substituting the press, worker or socket APIs.
import childProcess from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { isMainThread, Worker } from "node:worker_threads";

const root = process.env.WS_PRESS_PROBE_DIR;
if (root) {
  const file = (name) => join(root, name);
  const issueDir = join(process.env.WAYSTATION_STORE, "issues") + "/";
  const knowledgeDir = join(process.env.WAYSTATION_STORE, "knowledge", "dormant") + "/";
  const storeLock = join(root, ".store.waystation.lock");
  const issuedIds = join(process.env.WAYSTATION_STORE, "issued-ids.md");
  const ledger = join(root, ".store.magazine", "jobs.json");
  const read = fs.readFileSync;
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  const record = (event, fields = {}) =>
    fs.appendFileSync(file("events"), JSON.stringify({ event, ...fields }) + "\n");
  function pauseFile(name) {
    const deadline = performance.now() + 12_000;
    while (fs.existsSync(file(name))) {
      if (performance.now() >= deadline) throw new Error(`Fixture ${name} timed out`);
      Atomics.wait(buffer, 0, 0, 15);
    }
  }
  const watchAdmission = () => fs.existsSync(file("watch-admission")) && fs.existsSync(file("verification-entered")) &&
    fs.existsSync(file("verification-gate"));
  if (isMainThread) {
    const emit = http.Server.prototype.emit;
    http.Server.prototype.emit = function(event, ...args) {
      if (event === "request" && args[0]?.url === "/commission" && watchAdmission()) record("distinct-commission-received");
      return emit.call(this, event, ...args);
    };
    const terminate = Worker.prototype.terminate;
    Worker.prototype.terminate = async function(...args) {
      const result = await terminate.apply(this, args);
      if (fs.existsSync(file("hold-editorial-teardown"))) {
        record("teardown-gated");
        const deadline = performance.now() + 12_000;
        while (fs.existsSync(file("hold-editorial-teardown"))) {
          if (performance.now() >= deadline) throw new Error("Fixture editorial teardown gate timed out");
          await new Promise(resolve => setTimeout(resolve, 15));
        }
      }
      return result;
    };
  }
  const spawn = childProcess.spawnSync;
  childProcess.spawnSync = function(command, args, options) {
    const fd = options?.stdio?.[3];
    const nonblocking = Array.isArray(args) && (args.includes("-n") || args.includes("--nonblock") ||
      (args.includes("-w") && args[args.indexOf("-w") + 1] === "0"));
    if (command === "flock" && Number.isInteger(fd) && isMainThread && !nonblocking && watchAdmission() &&
        fs.readlinkSync(`/proc/self/fd/${fd}`) === storeLock) record("listener-lock-wait");
    const result = spawn.call(this, command, args, options);
    if (command === "flock" && Number.isInteger(fd) && fs.existsSync(file("watch-prune")) &&
        fs.readlinkSync(`/proc/self/fd/${fd}`) === storeLock) record("prune-lock-result", { status: result.status });
    return result;
  };
  const open = fs.openSync;
  fs.openSync = function(path, ...args) {
    const fd = open(path, ...args);
    if (typeof path === "string" && path.endsWith(".md") && fs.existsSync(file("trace-knowledge-verification"))) {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (target.startsWith(knowledgeDir)) record("knowledge-file-open", { path: target.slice(knowledgeDir.length) });
    }
    return fd;
  };
  const eligibleForGate = () => {
    if (!fs.existsSync(file("verification-gate"))) return false;
    if (!fs.existsSync(file("arm-after-pitch"))) return true;
    // Do not pause an earlier verification pass while the pitch is still
    // being accepted. This window specifically tests recovery of saved work.
    const { ledger: saved } = JSON.parse(read(ledger, "utf8"));
    return saved.jobs.some(({ runs }) => runs.length === 1 && runs[0].kind === "pitch" && runs[0].phase === "accepted");
  };
  fs.readFileSync = function(path, ...args) {
    if (path === issuedIds && fs.existsSync(file("trace-issue-verification"))) record("issue-store-scan");
    if (process.argv[2] === "--service-worker" && Number.isInteger(path) && fs.existsSync(file("bundle-read-gate"))) {
      const issue = read(file("bundle-read-gate"), "utf8");
      if (fs.readlinkSync(`/proc/self/fd/${path}`) === join(root, ".store.magazine", `issue-${issue}.json`)) {
        record("bundle-read-parked", { issue });
        pauseFile("bundle-read-gate");
      }
    }
    if (typeof path === "string" && path.startsWith(issueDir) && eligibleForGate()) {
      let claimed;
      try { claimed = fs.openSync(file("verification-entered"), "wx", 0o600); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      if (claimed !== undefined) {
        fs.closeSync(claimed);
        record("verification-gated", { mainThread: isMainThread });
        pauseFile("verification-gate");
        record("verification-released");
      }
    }
    return read(path, ...args);
  };
  syncBuiltinESMExports();
}
