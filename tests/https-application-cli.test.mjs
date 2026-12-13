import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startHttpsFixture } from "./https-fixture.mjs";

const cli = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
const exec = promisify(execFile);
const project = "alpha";
const text = "Observation through HTTPS";
const observation = {
  id: "alpha-2", name: text, project, status: "observation", revision: "a".repeat(64),
  type: "task", parent: null, blocked_by: [], priority: null, description: "", notes: "", ready: false,
};
const issueRow = { id: "alpha-1", name: "Authority task", status: "open", priority: "P2" };
const wickAnswer = { text: "Authority Wick answer", issueIds: ["alpha-1"] };
const commands = [
  {
    args: ["issue", "list", "--project", project, "--priority", "P2", "--json"],
    path: "/v1/issue/list", body: { project, priority: "P2" },
    response: { project, issues: [issueRow] },
    additions: { issues: [{ ...issueRow, futureRowField: true }], futureResponseField: { version: 2 } },
  },
  {
    args: ["observation", "create", "--project", project, "--text", text],
    path: "/v1/observation/create", body: { project, text }, response: observation,
  },
  {
    args: ["service", "wick", "latest", "--project", project],
    path: "/v1/wick/latest", body: { project },
    wickFields: "latestIssueCreatedAt",
    response: {
      project, status: "ready", latestIssueCreatedAt: "2025-01-01T00:00:00.000Z",
      answer: wickAnswer,
    },
    additions: { answer: { ...wickAnswer, futureAnswerField: true }, futureResponseField: { version: 2 } },
  },
];

function fixture(t) {
  const cwd = mkdtempSync("/tmp/opencode/ws-https-cli-");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const store = join(cwd, "store");
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", WAYSTATION_STORE: store };
  const run = (file, args, overrides) => exec(file, args, { cwd, env: { ...env, ...overrides }, timeout: 10000 });
  const invoke = (args, overrides) => run(process.execPath, [cli, ...args], overrides);
  return { cwd, store, invoke, run };
}

function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true }).map((entry) => [
    entry.name, entry.isDirectory() ? snapshot(join(path, entry.name)) : readFileSync(join(path, entry.name)),
  ]));
}

async function refuses(invoke, args, env, diagnostic) {
  const label = `${args.join(" ")} (${Object.keys(env).join(", ") || "unconfigured"})`;
  await assert.rejects(invoke(args, env), (error) => {
    assert.equal(error.code, 1, `${label}: ${error.stderr}`);
    assert.equal(error.stdout, "", label);
    assert.match(error.stderr, diagnostic, label);
    return true;
  }, label);
}

test("application commands reject socket-only and missing HTTPS without touching the local authority", { timeout: 60000 }, async (t) => {
  const { cwd, store, invoke, run } = fixture(t);
  const local = { WAYSTATION_MODE: "local" };
  await invoke(["init"], local);
  await run("git", ["init", "-q", "."], local);
  await invoke(["register", project, cwd], local);
  const before = snapshot(store);

  const socket = join(cwd, "service.sock");
  let connections = 0;
  const server = createServer((_req, res) => res.writeHead(500).end());
  server.on("connection", () => connections++);
  t.after(() => new Promise((done) => server.close(done)));
  const ready = once(server, "listening");
  server.listen(socket);
  await ready;

  for (const env of [
    {},
    { WAYSTATION_MODE: "local" },
    { WAYSTATION_MODE: "service" },
    { WAYSTATION_SOCKET: socket },
    { WAYSTATION_MODE: "service", WAYSTATION_SOCKET: socket },
  ]) {
    for (const { args } of commands) {
      await refuses(invoke, args, { WAYSTATION_PROJECT: project, ...env }, /HTTPS|WAYSTATION_URL|socket|transport/i);
    }
  }
  await refuses(invoke, [...commands[2].args, "--service-socket", socket], {}, /HTTPS|socket|usage/i);
  assert.equal(connections, 0, "application CLI contacted the Unix socket");
  assert.deepEqual(snapshot(store), before, "application CLI changed the local store");
});

test("application commands use verified HTTPS and omit additive response fields from JSON", { timeout: 30000 }, async (t) => {
  const { cwd, invoke } = fixture(t);
  const requests = [];
  const { url, caFile } = await startHttpsFixture(t, cwd, {
    async handler(req, res) {
      const data = [];
      for await (const chunk of req) data.push(chunk);
      requests.push({
        method: req.method, path: req.url, body: JSON.parse(Buffer.concat(data).toString()),
        wickFields: req.headers["waystation-wick-fields"],
      });
      const command = commands.find(({ path }) => req.url === path);
      res.writeHead(command ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(command ? { ...command.response, ...command.additions } : { error: "not_found" }));
    },
  });
  const env = { WAYSTATION_URL: url, WAYSTATION_PROJECT: project, NODE_EXTRA_CA_CERTS: caFile };
  for (const { args, response } of commands) {
    assert.deepEqual(JSON.parse((await invoke(args, env)).stdout), response);
  }
  await refuses(invoke, ["init"], env, /administrative|local mode/i);
  assert.deepEqual(requests, commands.map(({ path, body, wickFields }) => ({ method: "POST", path, body, wickFields })));
});
