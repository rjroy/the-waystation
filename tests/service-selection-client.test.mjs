import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as client from "../src/service-client.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "waystation.mjs");
const scope = { coreId: "core_01J9AK2M7V3N6P8Q4R5S1T0WXY", terminalId: "terminal_01J9AK2M7V3N6P8Q4R5S1T0WXZ" };
const selected = { project: "alpha", ...scope, sessionId: "ses_01J9AK2M7V3N6P8Q4R5S1T0WXB" };
const event = { ...scope, sessionId: selected.sessionId, publisherId: "publisher_fixture", sequence: 1 };

async function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-selection-client-");
  const socket = join(dir, "s");
  const requests = [];
  const connections = new Set();
  let status = 200;
  let response = { selection: selected };
  let hang = false;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      if (hang) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof response === "string" ? response : JSON.stringify(response));
    });
  });
  server.on("connection", (connection) => {
    connections.add(connection);
    connection.on("close", () => connections.delete(connection));
  });
  t.after(async () => {
    try {
      for (const connection of connections) connection.destroy();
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
    PATH: process.env.PATH, HOME: dir, WAYSTATION_MODE: "service",
    WAYSTATION_SOCKET: socket, WAYSTATION_PROJECT: "alpha",
    WAYSTATION_STORE: join(dir, "nonexistent-store"),
  };
  return {
    dir, env, requests,
    reply(value, code = 200) { response = value; status = code; hang = false; },
    hang() { hang = true; },
  };
}

function runCli(args, env, cwd) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 9000);
    child.on("error", (error) => { clearTimeout(timer); fail(error); });
    child.on("close", (code, signal) => { clearTimeout(timer); done({ code, signal, stdout, stderr }); });
  });
}

test("selection clients use explicit service project and validate replies", async (t) => {
  const f = await fixture(t);
  assert.equal(typeof client.serviceReportSelection, "function");
  assert.equal(typeof client.serviceLookupSelection, "function");

  f.reply({ ok: true });
  await client.serviceReportSelection({ ...event, project: "decoy" }, f.env);
  assert.deepEqual(f.requests.shift(), {
    method: "POST", path: "/v1/selection/report", body: { project: "alpha", ...event },
  });
  f.reply({ selection: selected });
  assert.deepEqual(await client.serviceLookupSelection({ ...scope, project: "decoy" }, f.env), selected);
  assert.deepEqual(f.requests.shift(), {
    method: "POST", path: "/v1/selection/lookup", body: { project: "alpha", ...scope },
  });
  f.reply({ selection: null });
  assert.equal(await client.serviceLookupSelection(scope, f.env), null);

  for (const invalid of [
    {}, { selection: {} }, { selection: { ...selected, project: "decoy" } },
    { selection: { ...selected, coreId: "other" } },
    { selection: { ...selected, terminalId: "other" } },
    { selection: { ...selected, sessionId: 42 } }, "not json",
  ]) {
    f.reply(invalid);
    await assert.rejects(() => client.serviceLookupSelection(scope, f.env), undefined, JSON.stringify(invalid));
  }
  f.reply({ error: "disabled" }, 404);
  await assert.rejects(() => client.serviceLookupSelection(scope, f.env));
  await assert.rejects(() => client.serviceReportSelection(event, f.env));
  f.reply({ ok: false });
  await assert.rejects(() => client.serviceReportSelection(event, f.env));
  await assert.rejects(() => client.serviceLookupSelection(scope, { ...f.env, WAYSTATION_SOCKET: join(f.dir, "missing") }));
  await assert.rejects(() => client.serviceLookupSelection(scope, { WAYSTATION_MODE: "local" }));
});

test("diagnostic selection CLI distinguishes empty, selected, and service errors without local store", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const args = ["selection", "--core", scope.coreId, "--terminal", scope.terminalId];
  let result = await runCli(args, f.env, f.dir);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { selection: selected });
  assert.deepEqual(f.requests.shift(), { method: "POST", path: "/v1/selection/lookup", body: { project: "alpha", ...scope } });
  assert.equal(existsSync(f.env.WAYSTATION_STORE), false);
  f.reply({ selection: null });
  result = await runCli(args, f.env, f.dir);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { selection: null });
  f.hang();
  result = await runCli(args, f.env, f.dir);
  assert.notEqual(result.code, 0);
  assert.equal(result.signal, null, "client must enforce its own timeout");
  assert.equal(result.stdout.trim(), "");
  assert.match(result.stderr, /timed? ?out|timeout/i);
  const { WAYSTATION_SOCKET: _socket, ...localEnv } = f.env;
  result = await runCli(args, { ...localEnv, WAYSTATION_MODE: "local" }, f.dir);
  assert.notEqual(result.code, 0);
  assert.equal(result.stdout.trim(), "");
  result = await runCli(["init"], f.env, f.dir);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /administrative|authority/i);
});

test("diagnostic selection CLI rejects option tokens as values without contacting service", async (t) => {
  const f = await fixture(t);
  for (const args of [
    ["selection", "--core", "--terminal", "--terminal", "term"],
    ["selection", "--terminal", "--core", "--core", "core"],
  ]) {
    const result = await runCli(args, f.env, f.dir);
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout.trim(), "");
    assert.match(result.stderr, /usage/i);
    assert.deepEqual(f.requests, []);
  }
});
