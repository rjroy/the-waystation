import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import plugin from "../src/server.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("service protected knowledge patch uses only the approved host transport and session", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-plugin-knowledge-host-");
  const repo = join(dir, "repo");
  const store = join(dir, "decoy");
  const socket = join(dir, "approved.sock");
  const otherSocket = join(dir, "other.sock");
  const hostFile = join(dir, "host.json");
  const hostId = "synthetic-host";
  const token = "synthetic-private-host-token";
  const saved = { ...process.env };
  const servers = [];
  const connections = new Set();
  t.after(async () => {
    try {
      for (const connection of connections) connection.destroy();
      for (const server of servers) {
        if (server.listening) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
      }
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("WAYSTATION_") || key.startsWith("GIT_")) delete process.env[key];
  }
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = join(dir, "no-gitconfig");
  const run = (program, args, input) => {
    const result = spawnSync(program, args, {
      cwd: dir, env: { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" },
      input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  mkdirSync(repo);
  run("git", ["init", "-q", repo]);
  const admin = join(root, "bin", "waystation.mjs");
  run(process.execPath, [admin, "init"]);
  run(process.execPath, [admin, "register", "alpha", repo]);
  const knowledgeCli = join(root, "bin", "waystation-knowledge.mjs");
  const decoy = JSON.parse(run(process.execPath, [knowledgeCli, "add"], {
    session: "fixture", scope: "alpha", path: "guide.md", content: "local decoy",
  }));
  const canonical = { ...decoy, content: "daemon patch" };
  writeFileSync(hostFile, JSON.stringify({ hostId, token, serviceSocket: socket }), { mode: 0o600 });

  const requests = [];
  const otherRequests = [];
  async function listen(path, received) {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          method: req.method, path: req.url,
          authorized: req.headers.authorization === `Waystation-Host ${hostId}.${token}`,
          hasAuthorization: Boolean(req.headers.authorization),
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(canonical));
      });
    });
    servers.push(server);
    server.on("connection", (connection) => {
      connections.add(connection);
      connection.on("close", () => connections.delete(connection));
    });
    await new Promise((done, fail) => { server.once("error", fail); server.listen(path, done); });
    return server;
  }
  const approved = await listen(socket, requests);
  await listen(otherSocket, otherRequests);
  async function mount(options = {}) {
    const tools = new Map();
    await plugin.setup({
      options, location: { directory: repo },
      rpc: { async register() {} },
      tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); } },
      session: {
        async get({ sessionID }) {
          if (sessionID === "unknown") return null;
          return { id: sessionID, location: { directory: repo } };
        },
        async hook() {},
      },
    });
    return tools;
  }
  const local = await mount({ store });
  process.env.WAYSTATION_STORE = store;
  process.env.WAYSTATION_MODE = "service";
  process.env.WAYSTATION_SOCKET = socket;
  process.env.WAYSTATION_PROJECT = "alpha";
  const unconfigured = await mount();
  const service = await mount({ knowledgeHostFile: hostFile });
  const input = { scope: "alpha", path: "guide.md", revision: decoy.revision, content: "daemon patch" };
  const context = { sessionID: "actual-session" };

  await t.test("protected tool is opt-in and keeps the local public schema", () => {
    assert.equal(unconfigured.has("waystation_knowledge_patch"), false);
    assert.ok(service.has("waystation_knowledge_patch"));
    assert.deepEqual(service.get("waystation_knowledge_patch").input, local.get("waystation_knowledge_patch").input);
    assert.doesNotMatch(JSON.stringify(service.get("waystation_knowledge_patch").input), /synthetic-private-host-token/);
  });

  await t.test("a mismatched initial service socket cannot receive host authorization", async () => {
    process.env.WAYSTATION_SOCKET = otherSocket;
    try {
      let wrong;
      try {
        wrong = await mount({ knowledgeHostFile: hostFile });
      } catch (error) {
        assert.equal(error.message.includes(token), false);
      }
      if (wrong) assert.equal(wrong.has("waystation_knowledge_patch"), false);
      assert.equal(otherRequests.length, 0);
    } finally {
      process.env.WAYSTATION_SOCKET = socket;
    }
  });

  await t.test("patch sends the host session and explicit input to the approved daemon", async () => {
    const result = await service.get("waystation_knowledge_patch").execute(input, context);
    assert.deepEqual(JSON.parse(result.content), canonical);
    assert.equal(result.content.includes(token), false);
    assert.deepEqual(requests.at(-1), {
      method: "POST", path: "/v1/knowledge/host/patch", authorized: true, hasAuthorization: true,
      body: { caller: { session: "actual-session", scope: { project: "alpha" } }, input },
    });
  });

  await t.test("model session fields cannot replace host identity and unknown sessions fail closed", async () => {
    const tool = service.get("waystation_knowledge_patch");
    const count = requests.length;
    const result = await tool.execute({ ...input, session: "forged", sessionID: "forged",
      caller: { session: "forged", scope: { project: "beta" } } }, context);
    assert.equal(result.content.includes(token), false);
    if (requests.length > count) {
      assert.deepEqual(requests.at(-1).body, {
        caller: { session: "actual-session", scope: { project: "alpha" } }, input,
      });
    } else {
      assert.match(result.content, /fail|error|invalid|unknown/i);
    }
    const beforeUnknown = requests.length;
    const unknown = await tool.execute(input, { sessionID: "unknown" });
    assert.match(unknown.content, /fail|error|unknown|unavailable/i);
    assert.equal(requests.length, beforeUnknown);
  });

  await t.test("environment changes cannot redirect host authorization", async () => {
    process.env.WAYSTATION_SOCKET = otherSocket;
    try {
      const result = await service.get("waystation_knowledge_patch").execute(input, context);
      assert.equal(result.content.includes(token), false);
      assert.equal(otherRequests.length, 0);
    } finally {
      process.env.WAYSTATION_SOCKET = socket;
    }
  });

  await t.test("a pinned symlink socket cannot send authorization to its target", async () => {
    const linkedSocket = join(dir, "linked.sock");
    const linkedHostFile = join(dir, "linked-host.json");
    symlinkSync(otherSocket, linkedSocket);
    writeFileSync(linkedHostFile, JSON.stringify({ hostId, token, serviceSocket: linkedSocket }), { mode: 0o600 });
    const before = otherRequests.length;
    process.env.WAYSTATION_SOCKET = linkedSocket;
    try {
      let tools;
      try {
        tools = await mount({ knowledgeHostFile: linkedHostFile });
      } catch (error) {
        assert.equal(error.message.includes(token), false);
      }
      const tool = tools?.get("waystation_knowledge_patch");
      if (tool) {
        const result = await tool.execute(input, context);
        assert.match(result.content, /fail|error|invalid|unsafe|unavailable/i);
        assert.equal(result.content.includes(token), false);
      }
      assert.equal(otherRequests.length, before);
    } finally {
      process.env.WAYSTATION_SOCKET = socket;
    }
  });

  await t.test("Node transport debugging never prints the host credential", async () => {
    const script = `
      import { pathToFileURL } from "node:url";
      const [modulePath, hostFile, repo, inputJson] = process.argv.slice(1);
      const { default: plugin } = await import(pathToFileURL(modulePath));
      const tools = new Map();
      try {
        await plugin.setup({
          options: { knowledgeHostFile: hostFile }, location: { directory: repo },
          rpc: { async register() {} },
          tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); } },
          session: { async get({ sessionID }) { return { id: sessionID, location: { directory: repo } }; }, async hook() {} },
        });
        const tool = tools.get("waystation_knowledge_patch");
        if (!tool) throw new Error("protected tool unavailable under debug");
        const result = await tool.execute(JSON.parse(inputJson), { sessionID: "actual-session" });
        console.log("OUTCOME " + JSON.stringify(result.content));
      } catch (error) {
        console.log("OUTCOME " + JSON.stringify("rejected: " + error.message));
      }
    `;
    const before = requests.length;
    const result = await new Promise((done, fail) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script,
        join(root, "src", "server.mjs"), hostFile, repo, JSON.stringify(input)], {
        cwd: dir, env: { ...process.env, NODE_DEBUG: "net,http,https" }, stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("error", (error) => { clearTimeout(timer); fail(error); });
      child.once("close", (code, signal) => { clearTimeout(timer); done({ code, signal, stdout, stderr }); });
    });
    assert.equal(result.code, 0);
    assert.equal(result.signal, null);
    assert.equal((result.stdout + result.stderr).includes(token), false, "debug output exposed host credential");
    const line = result.stdout.split("\n").find((entry) => entry.startsWith("OUTCOME "));
    assert.ok(line, "child must report its outcome");
    const outcome = JSON.parse(line.slice("OUTCOME ".length));
    if (requests.length === before) {
      assert.match(outcome, /debug/i, "early rejection must identify unsafe debugging");
    } else {
      assert.equal(requests.length, before + 1);
      assert.equal(requests.at(-1).authorized, true);
      assert.deepEqual(JSON.parse(outcome), canonical);
    }
  });

  await t.test("daemon outage does not patch the local decoy", async () => {
    for (const connection of connections) connection.destroy();
    await new Promise((done, fail) => approved.close((error) => error ? fail(error) : done()));
    const result = await service.get("waystation_knowledge_patch").execute(input, context);
    assert.match(result.content, /fail|error|unavailable|cannot/i);
    assert.equal(result.content.includes(token), false);
    const after = JSON.parse(run(process.execPath, [knowledgeCli, "get"], { session: "fixture", scope: "alpha", path: "guide.md" }));
    assert.deepEqual(after, decoy);
    assert.equal(JSON.parse(readFileSync(hostFile, "utf8")).token, token);
  });
});
