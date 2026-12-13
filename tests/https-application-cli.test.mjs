import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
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
  const env = { PATH: process.env.PATH, HOME: cwd, XDG_CONFIG_HOME: join(cwd, "config"),
    XDG_DATA_HOME: join(cwd, "data"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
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
  const local = { WAYSTATION_MODE: "local", WAYSTATION_STORE: store };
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
      await refuses(invoke, args, { WAYSTATION_STORE: store, WAYSTATION_PROJECT: project, ...env },
        /HTTPS|WAYSTATION_URL|socket|transport/i);
    }
  }
  await refuses(invoke, [...commands[2].args, "--service-socket", socket], { WAYSTATION_STORE: store },
    /HTTPS|socket|usage/i);
  assert.equal(connections, 0, "application CLI contacted the Unix socket");
  assert.deepEqual(snapshot(store), before, "application CLI changed the local store");
});

test("one environment routes administration to the explicit store and application commands to verified HTTPS", {
  timeout: 60000,
}, async (t) => {
  const { cwd, store, invoke, run } = fixture(t);
  const requests = [];
  let dropRequests = false;
  const { url, caFile } = await startHttpsFixture(t, cwd, {
    async handler(req, res) {
      const data = [];
      for await (const chunk of req) data.push(chunk);
      requests.push({
        method: req.method, path: req.url, body: JSON.parse(Buffer.concat(data).toString()),
        wickFields: req.headers["waystation-wick-fields"],
      });
      if (dropRequests) {
        req.socket.destroy();
        return;
      }
      const command = commands.find(({ path }) => req.url === path);
      res.writeHead(command ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(command ? { ...command.response, ...command.additions } : { error: "not_found" }));
    },
  });
  const remote = { WAYSTATION_URL: url, NODE_EXTRA_CA_CERTS: caFile };
  const env = { ...remote, WAYSTATION_STORE: store, WAYSTATION_PROJECT: project };
  await run("git", ["init", "-q", "."]);
  const beforeRemote = snapshot(cwd);
  for (const withoutStore of [remote, { ...remote, WAYSTATION_STORE: "" }]) {
    await refuses(invoke, ["init"], withoutStore, /WAYSTATION_STORE/);
  }
  assert.deepEqual(snapshot(cwd), beforeRemote, "URL-only administration must not initialize a default store");

  await invoke(["init"], env);
  await invoke(["register", project, cwd], env);
  await invoke(["setup"], env);
  assert.match(readFileSync(join(cwd, "AGENTS.md"), "utf8"), /BEGIN WAYSTATION INTEGRATION/);
  assert.deepEqual(requests, [], "administration must not contact HTTPS");
  const beforeApplication = snapshot(store);

  const [list, observationCreate] = commands;
  // URL-only clients can still use an explicit project. The combined environment
  // also supports a pin, allowing the issue list to omit --project.
  assert.deepEqual(JSON.parse((await invoke(list.args, remote)).stdout), list.response);
  const pinnedListArgs = ["issue", "list", "--priority", "P2", "--json"];
  for (const { args, response } of [{ ...list, args: pinnedListArgs }, ...commands.slice(1)]) {
    assert.deepEqual(JSON.parse((await invoke(args, env)).stdout), response);
  }

  dropRequests = true;
  await refuses(invoke, pinnedListArgs, env, /socket hang up|ECONNRESET|closed before response/i);
  await refuses(invoke, observationCreate.args, env, /outcome unknown/i);
  assert.deepEqual(snapshot(store), beforeApplication, "applications must not change the store, even on HTTPS failure");
  assert.deepEqual(requests, [list, ...commands, list, observationCreate].map(({ path, body, wickFields }) => ({
    method: "POST", path, body, wickFields,
  })));

  const requestCount = requests.length;
  await refuses(invoke, ["rename-project", project, "beta"], remote, /WAYSTATION_STORE/);
  await refuses(invoke, ["set-project-name", project, "Disallowed"], { ...remote, WAYSTATION_STORE: "" },
    /WAYSTATION_STORE/);
  assert.deepEqual(snapshot(store), beforeApplication, "remote-only administration must not modify the local store");
  await invoke(["rename-project", project, "beta"], env);
  await invoke(["set-project-name", "beta", "Local Beta"], env);
  assert.equal(existsSync(join(store, "projects", `${project}.md`)), false);
  const renamed = readFileSync(join(store, "projects", "beta.md"), "utf8");
  assert.match(renamed, /^slug: "beta"$/m);
  assert.match(renamed, /^name: "Local Beta"$/m);
  assert.equal(requests.length, requestCount, "rename and set-name must not contact HTTPS");
});
