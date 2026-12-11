import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startService } from "../src/service-socket.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");

function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory()
      ? snapshot(join(path, entry.name)) : readFileSync(join(path, entry.name), "utf8")]));
}

function setupCommand(executable, args, env, cwd) {
  const result = spawnSync(executable, args, { env, cwd, encoding: "utf8", timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable}: ${result.stderr}`);
  return result.stdout;
}

function invoke(args, env, cwd) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [admin, "observation", ...args], { env, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`observation command terminated by ${signal}: ${stderr}`));
      else resolveResult({ status, stdout, stderr });
    });
  });
}

function json(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

test("native observation CLI uses the configured daemon and never falls back to a local store", { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-observation-cli-service-");
  let daemon;
  t.after(async () => {
    try {
      if (daemon?.listening) {
        daemon.stopWorkers();
        await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const store = join(dir, "daemon-store");
  const decoy = join(dir, "decoy-store");
  const socket = join(dir, "service.sock");
  const localEnv = { ...process.env, WAYSTATION_MODE: "local", WAYSTATION_STORE: store };
  for (const key of ["WAYSTATION_SOCKET", "WAYSTATION_URL", "WAYSTATION_PROJECT",
    "WAYSTATION_TEST_PAUSE_AT", "GIT_DIR", "GIT_WORK_TREE"]) delete localEnv[key];
  for (const project of ["alpha", "beta"]) {
    mkdirSync(join(dir, project));
    setupCommand("git", ["init", "-q", join(dir, project)], localEnv, dir);
  }
  for (const target of [store, decoy]) {
    const env = { ...localEnv, WAYSTATION_STORE: target };
    setupCommand(process.execPath, [admin, "init"], env, dir);
    for (const project of ["alpha", "beta"]) {
      setupCommand(process.execPath, [admin, "register", project, join(dir, project)], env, dir);
    }
  }

  const decoyEnv = { ...localEnv, WAYSTATION_STORE: decoy };
  const local = json(await invoke(["create", "--project", "alpha", "--text", "Local decoy"], decoyEnv, dir));
  assert.deepEqual(json(await invoke(["get", "--project", "alpha", "--id", local.id], decoyEnv, dir)), local);
  const before = snapshot(decoy);
  daemon = await startService({ store, socket, observationWrite: true });
  const serviceEnv = {
    ...decoyEnv, WAYSTATION_MODE: "service", WAYSTATION_SOCKET: socket, WAYSTATION_PROJECT: "alpha",
  };
  const run = (args, env = serviceEnv) => invoke(args, env, dir);

  assert.deepEqual(json(await run(["projects"])), { projects: ["alpha"] });
  assert.deepEqual(json(await run(["projects"], { ...serviceEnv, WAYSTATION_PROJECT: "beta" })),
    { projects: ["beta"] });
  const unknownProject = await run(["projects"], { ...serviceEnv, WAYSTATION_PROJECT: "unknown" });
  assert.notEqual(unknownProject.status, 0, unknownProject.stdout);
  const unconfigured = { ...serviceEnv };
  delete unconfigured.WAYSTATION_PROJECT;
  const discovery = await run(["projects"], unconfigured);
  assert.notEqual(discovery.status, 0, discovery.stdout);

  const argvEnv = { ...decoyEnv };
  delete argvEnv.WAYSTATION_MODE;
  for (const options of [
    ["--service-url", "http://127.0.0.1:1", "--service-project", "alpha"],
    ["--service-url", "https://127.0.0.1:1/path", "--service-project", "alpha"],
    ["--service-url", "https://127.0.0.1:1", "--service-project", "global"],
    ["--service-url", "https://127.0.0.1:1"],
    ["--service-project", "alpha"],
    ["--service-url"],
    ["--service-project"],
  ]) {
    const result = await run([...options, "create", "--project", "alpha", "--text", "No local fallback"], argvEnv);
    assert.notEqual(result.status, 0, `invalid service options succeeded: ${result.stdout}`);
  }
  const storeOverride = await run(["--service-url", "https://127.0.0.1:1", "--service-project", "alpha",
    "--store", decoy, "create", "--project", "alpha", "--text", "No local fallback"], argvEnv);
  assert.notEqual(storeOverride.status, 0, storeOverride.stdout);
  assert.match(storeOverride.stderr, /store.*(?:service|override)|(?:service|override).*store/i);
  assert.deepEqual(snapshot(decoy), before);

  const created = json(await run(["create", "--project", "alpha", "--text", "Daemon observation"]));
  assert.equal(created.project, "alpha");
  assert.equal(created.name, "Daemon observation");
  assert.equal(created.status, "observation");
  assert.ok(created.id);
  assert.ok(created.revision);
  assert.deepEqual(json(await run(["get", "--project", "alpha", "--id", created.id])), created);
  assert.deepEqual(json(await run(["list", "--project", "alpha"])).observations.map((row) => row.id), [created.id]);
  const overview = json(await run(["overview"]));
  assert.equal(overview.total, 1);
  assert.deepEqual(overview.observations.map((row) => row.id), [created.id]);

  const betaEnv = { ...serviceEnv, WAYSTATION_PROJECT: "beta" };
  for (const args of [
    ["get", "--project", "beta", "--id", created.id],
    ["patch", "--project", "beta", "--id", created.id, "--revision", String(created.revision), "--text", "Wrong project"],
  ]) {
    const result = await run(args, betaEnv);
    assert.notEqual(result.status, 0, `wrong-project command succeeded: ${result.stdout}`);
  }
  assert.deepEqual(json(await run(["get", "--project", "alpha", "--id", created.id])), created);
  const patched = json(await run(["patch", "--project", "alpha", "--id", created.id,
    "--revision", String(created.revision), "--text", "Edited on daemon"]));
  assert.equal(patched.name, "Edited on daemon");
  assert.notEqual(patched.revision, created.revision);
  assert.deepEqual(json(await run(["get", "--project", "alpha", "--id", created.id])), patched);
  assert.deepEqual(snapshot(decoy), before);

  daemon.stopWorkers();
  await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
  for (const args of [
    ["overview"], ["list", "--project", "alpha"],
    ["get", "--project", "alpha", "--id", local.id],
    ["create", "--project", "alpha", "--text", "Must not fall back"],
    ["patch", "--project", "alpha", "--id", local.id, "--revision", String(local.revision), "--text", "Must not change"],
  ]) {
    const result = await run(args);
    assert.notEqual(result.status, 0, `command succeeded during service outage: ${result.stdout}`);
  }
  assert.deepEqual(snapshot(decoy), before);
});

test("an unknown service write outcome tells the CLI user to reread before retrying", { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-observation-unknown-");
  const socket = join(dir, "service.sock");
  const store = join(dir, "must-not-create-store");
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, path: req.url, body: JSON.parse(body) });
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "write_outcome_unknown" }));
    });
  });
  t.after(async () => {
    try {
      if (server.listening) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(socket, done);
  });
  const env = {
    ...process.env, WAYSTATION_MODE: "service", WAYSTATION_SOCKET: socket,
    WAYSTATION_PROJECT: "alpha", WAYSTATION_STORE: store,
  };
  for (const key of ["WAYSTATION_URL", "WAYSTATION_TEST_PAUSE_AT", "GIT_DIR", "GIT_WORK_TREE"]) delete env[key];
  const result = await invoke(["create", "--project", "alpha", "--text", "Uncertain write"], env, dir);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /unknown/i);
  assert.match(result.stderr, /re-?read[\s\S]*before[\s\S]*retr(?:y|ying)/i);
  assert.deepEqual(requests, [{
    method: "POST", path: "/v1/observation/create", body: { project: "alpha", text: "Uncertain write" },
  }]);
  assert.equal(existsSync(store), false);
});
