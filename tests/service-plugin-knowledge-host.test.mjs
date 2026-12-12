import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import plugin from "../src/server.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";
import { trustFixtureAuthorities } from "./opencode/tls.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("service protected knowledge patch uses only the approved host transport and session", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-plugin-knowledge-host-");
  const repo = join(dir, "repo");
  const store = join(dir, "decoy");
  const hostFile = join(dir, "host.json");
  const hostId = "synthetic-host";
  const token = "synthetic-private-host-token";
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("WAYSTATION_") || key.startsWith("GIT_") || key === "NODE_TLS_REJECT_UNAUTHORIZED") delete process.env[key];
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
  const requests = [];
  const otherRequests = [];
  async function listen(directory, received) {
    mkdirSync(directory);
    return startHttpsFixture(t, directory, { handler(req, res) {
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
    } });
  }
  const approved = await listen(join(dir, "approved"), requests);
  const other = await listen(join(dir, "other"), otherRequests);
  // Both fixtures have the same certificate subject. Trust the targeted CA
  // separately so OpenSSL cannot select the other self-signed issuer.
  trustFixtureAuthorities(t, approved.ca);
  writeFileSync(hostFile, JSON.stringify({ hostId, token, serviceUrl: approved.url }), { mode: 0o600 });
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
  process.env.WAYSTATION_STORE = store;
  process.env.WAYSTATION_MODE = "service";
  process.env.WAYSTATION_URL = approved.url;
  process.env.WAYSTATION_PROJECT = "alpha";
  const unconfigured = await mount();
  const service = await mount({ knowledgeHostFile: hostFile });
  const input = { scope: "alpha", path: "guide.md", revision: decoy.revision, content: "daemon patch" };
  const context = { sessionID: "actual-session" };

  await t.test("protected tool is opt-in and keeps its public schema", () => {
    assert.equal(unconfigured.has("waystation_knowledge_patch"), false);
    assert.ok(service.has("waystation_knowledge_patch"));
    const fields = ["scope", "path", "revision", "content"];
    assert.deepEqual(service.get("waystation_knowledge_patch").input, {
      type: "object", additionalProperties: false, required: fields,
      properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])),
    });
    assert.doesNotMatch(JSON.stringify(service.get("waystation_knowledge_patch").input), /synthetic-private-host-token/);
  });

  await t.test("a mismatched initial HTTPS origin cannot receive host authorization", async (subtest) => {
    trustFixtureAuthorities(subtest, other.ca);
    process.env.WAYSTATION_URL = other.url;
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
      process.env.WAYSTATION_URL = approved.url;
    }
  });

  await t.test("patch sends the host session and explicit input to the approved daemon", async () => {
    const result = await service.get("waystation_knowledge_patch").execute(input, context);
    assert.doesNotMatch(result.content, /^Waystation knowledge patch failed:/, result.content);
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

  await t.test("environment changes cannot redirect host authorization", async (subtest) => {
    trustFixtureAuthorities(subtest, other.ca);
    const before = requests.length;
    process.env.WAYSTATION_URL = other.url;
    try {
      const result = await service.get("waystation_knowledge_patch").execute(input, context);
      assert.match(result.content, /configuration changed/i);
      assert.equal(result.content.includes(token), false);
      assert.equal(requests.length, before);
      assert.equal(otherRequests.length, 0);
    } finally {
      process.env.WAYSTATION_URL = approved.url;
    }
  });

  await t.test("only private, direct HTTPS credentials enable protected tools", async () => {
    const linkedHostFile = join(dir, "linked-host.json");
    const socketHostFile = join(dir, "socket-host.json");
    const publicHostFile = join(dir, "public-host.json");
    symlinkSync(hostFile, linkedHostFile);
    writeFileSync(socketHostFile, JSON.stringify({ hostId, token, serviceSocket: join(dir, "legacy.sock") }), { mode: 0o600 });
    writeFileSync(publicHostFile, readFileSync(hostFile), { mode: 0o600 });
    chmodSync(publicHostFile, 0o644);
    const before = requests.length;
    for (const file of [linkedHostFile, socketHostFile, publicHostFile]) {
      const tools = await mount({ knowledgeHostFile: file });
      assert.equal(tools.has("waystation_knowledge_patch"), false);
    }
    assert.equal(requests.length, before);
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
         cwd: dir, env: { ...process.env, NODE_EXTRA_CA_CERTS: approved.caFile, NODE_DEBUG: "net,http,https" },
         stdio: ["ignore", "pipe", "pipe"],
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
    await approved.close();
    const result = await service.get("waystation_knowledge_patch").execute(input, context);
    assert.match(result.content, /fail|error|unavailable|cannot/i);
    assert.equal(result.content.includes(token), false);
    const after = JSON.parse(run(process.execPath, [knowledgeCli, "get"], { session: "fixture", scope: "alpha", path: "guide.md" }));
    assert.deepEqual(after, decoy);
    assert.equal(JSON.parse(readFileSync(hostFile, "utf8")).token, token);
  });
});
