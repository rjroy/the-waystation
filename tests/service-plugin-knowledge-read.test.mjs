import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import plugin from "../src/server.mjs";
import { workRpc } from "../src/work-rpc.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";
import { trustFixtureAuthorities } from "./opencode/tls.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("service knowledge reads and refresh use the daemon and the host scope", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-plugin-knowledge-read-");
  const repo = join(dir, "repo");
  const store = join(dir, "decoy");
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
  run("git", ["-C", repo, "remote", "add", "origin", "git@github.com:Acme/Alpha.git"]);
  const admin = join(root, "bin", "waystation.mjs");
  run(process.execPath, [admin, "init"]);
  run(process.execPath, [admin, "register", "alpha", repo]);
  const betaRepo = join(dir, "beta");
  mkdirSync(betaRepo);
  run("git", ["init", "-q", betaRepo]);
  run(process.execPath, [admin, "register", "beta", betaRepo]);
  const createIssue = (project, name) => JSON.parse(run(process.execPath,
    [join(root, "bin", "waystation-issue.mjs"), "create"], { project, type: "task", name }));
  const alpha = createIssue("alpha", "daemon alpha issue");
  const beta = createIssue("beta", "daemon beta issue");
  const decoy = JSON.parse(run(process.execPath, [join(root, "bin", "waystation-knowledge.mjs"), "add"], {
    session: "fixture", scope: "alpha", path: "guide.md", content: "decoy-only knowledge",
  }));
  const knowledge = JSON.parse(run(process.execPath, [join(root, "bin", "waystation-knowledge.mjs"), "patch"], {
    session: "fixture", scope: "alpha", path: "guide.md", revision: decoy.revision, content: "daemon-only knowledge",
  }));
  run(process.execPath, [join(root, "bin", "waystation-knowledge.mjs"), "patch"], {
    session: "fixture", scope: "alpha", path: "guide.md", revision: knowledge.revision, content: "decoy-only knowledge",
  });
  const global = JSON.parse(run(process.execPath, [join(root, "bin", "waystation-knowledge.mjs"), "add"], {
    session: "fixture", scope: "global", path: "guide.md", content: "daemon global",
  }));

  const requests = [];
  const work = { project: "alpha", ready: [], inProgress: [] };
  const emptyMissing = () => ({ issueIds: [], knowledgePaths: [], issueRefs: [], knowledgeRefs: [] });
  const fullRefresh = { work, issues: [alpha, beta], knowledge: [knowledge, global], missing: emptyMissing() };
  const repositoryRefresh = { work, issues: [], knowledge: [knowledge], missing: emptyMissing() };
  let malformed = false;
  let holdRefresh;
  const endpoint = await startHttpsFixture(t, dir, { handler(req, res) {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ method: req.method, path: req.url, body });
      res.writeHead(200, { "content-type": "application/json" });
      const response = req.url === "/v1/work" ? work : req.url === "/v1/refresh"
        ? (body.issueRefs?.length ? fullRefresh : repositoryRefresh) : knowledge;
      const send = () => res.end(JSON.stringify(malformed && req.url === "/v1/knowledge/get"
        ? { ...knowledge, scope: "beta" } : response));
      if (req.url === "/v1/refresh" && holdRefresh) holdRefresh(send);
      else send();
    });
  } });
  trustFixtureAuthorities(t, endpoint.ca);

  async function mount(options = {}) {
    const tools = new Map();
    const registrations = [];
    await plugin.setup({
      options, location: { directory: repo },
      rpc: { async register(contract, handlers) { registrations.push({ contract, handlers }); } },
      tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); } },
      session: {
        async get({ sessionID }) {
          if (sessionID === "unknown") return null;
          return { id: sessionID, location: { directory: sessionID === "elsewhere" ? dir : repo } };
        },
        async hook() {},
      },
    });
    return { tools, registrations };
  }
  process.env.WAYSTATION_STORE = store;
  process.env.WAYSTATION_MODE = "service";
  process.env.WAYSTATION_URL = endpoint.url;
  process.env.WAYSTATION_PROJECT = "alpha";
  const service = await mount();
  const context = { sessionID: "host-session" };

  await t.test("public read schemas and the work RPC remain available", async () => {
    const text = { type: "string" };
    const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
    const bounded = (items) => ({ type: "array", items, maxItems: 20 });
    assert.deepEqual(service.tools.get("waystation_knowledge_get").input,
      object({ scope: text, path: text }, ["scope", "path"]));
    assert.deepEqual(service.tools.get("waystation_refresh").input, {
      type: "object", additionalProperties: false, properties: {
        issueIds: bounded(text), knowledgePaths: bounded(text),
        issueRefs: bounded(object({ project: text, id: text }, ["project", "id"])),
        knowledgeRefs: bounded(object({ scope: text, path: text }, ["scope", "path"])),
      },
    });
    assert.equal(service.registrations.length, 1);
    assert.equal(service.registrations[0].contract, workRpc);
    assert.deepEqual(Object.keys(service.registrations[0].handlers).sort(), ["issue", "work"]);
    const work = await service.tools.get("waystation_work").execute({}, context);
    assert.match(work.content, /alpha/);
  });

  await t.test("forwards explicit knowledge and refresh selections without local reads", async () => {
    const get = service.tools.get("waystation_knowledge_get");
    const read = await get.execute({ scope: "alpha", path: "guide.md" }, context);
    assert.deepEqual(JSON.parse(read.content), knowledge);
    assert.deepEqual(requests.at(-1), {
      method: "POST", path: "/v1/knowledge/get", body: { scope: "alpha", path: "guide.md" },
    });
    const input = {
      issueIds: [alpha.id], knowledgePaths: ["guide.md"],
      issueRefs: [{ project: "beta", id: beta.id }],
      knowledgeRefs: [{ scope: "global", path: "guide.md" }],
    };
    const result = await service.tools.get("waystation_refresh").execute(input, context);
    assert.deepEqual(JSON.parse(result.content), fullRefresh);
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/v1/refresh", body: { project: "alpha", ...input } });
  });

  await t.test("refresh resolves repository scope from the host, not tool input", async () => {
    delete process.env.WAYSTATION_PROJECT;
    const scoped = await mount();
    const start = requests.length;
    const result = await scoped.tools.get("waystation_refresh").execute({ knowledgePaths: ["guide.md"] }, context);
    assert.deepEqual(JSON.parse(result.content), repositoryRefresh);
    const sent = requests.slice(start);
    assert.deepEqual(sent.map(({ path }) => path), ["/v1/work", "/v1/refresh"]);
    assert.deepEqual(sent[1].body, {
      repository: "github.com/acme/alpha", expectedProject: "alpha", knowledgePaths: ["guide.md"],
    });
  });

  await t.test("refresh accepts mixed-case explicit references with canonical results", async () => {
    process.env.WAYSTATION_PROJECT = "alpha";
    const result = await service.tools.get("waystation_refresh").execute({
      issueIds: [alpha.id], knowledgePaths: ["guide.md"],
      issueRefs: [{ project: "Beta", id: beta.id }],
      knowledgeRefs: [{ scope: "Global", path: "guide.md" }],
    }, context);
    assert.deepEqual(JSON.parse(result.content), fullRefresh);
  });

  await t.test("refresh discards an old-scope response after service project changes", async () => {
    process.env.WAYSTATION_PROJECT = "alpha";
    let release;
    const arrived = new Promise((resolve) => {
      holdRefresh = (send) => { release = send; resolve(); };
    });
    const pending = service.tools.get("waystation_refresh").execute({ knowledgePaths: ["guide.md"] }, context);
    try {
      const state = await Promise.race([arrived.then(() => "arrived"), pending.then(() => "completed")]);
      assert.equal(state, "arrived", "refresh must reach the daemon before changing scope");
      process.env.WAYSTATION_PROJECT = "beta";
      release();
      const result = await pending;
      assert.match(result.content, /fail|error|changed|scope/i);
      assert.doesNotMatch(result.content, /daemon-only knowledge|"project":"alpha"/);
    } finally {
      holdRefresh = undefined;
      process.env.WAYSTATION_PROJECT = "alpha";
    }
  });

  await t.test("rejects a daemon knowledge reply from the wrong scope", async () => {
    process.env.WAYSTATION_PROJECT = "alpha";
    malformed = true;
    try {
      const result = await service.tools.get("waystation_knowledge_get").execute(
        { scope: "alpha", path: "guide.md" }, context);
      assert.match(result.content, /fail|error|invalid|unexpected/i);
      assert.doesNotMatch(result.content, /daemon-only knowledge|decoy-only knowledge/);
    } finally {
      malformed = false;
    }
  });

  await t.test("unknown or changed host scope and daemon outage fail closed", async () => {
    process.env.WAYSTATION_PROJECT = "alpha";
    const calls = [
      [service.tools.get("waystation_knowledge_get"), { scope: "alpha", path: "guide.md" }],
      [service.tools.get("waystation_refresh"), { knowledgePaths: ["guide.md"] }],
    ];
    for (const [tool, input] of calls) {
      for (const sessionID of ["unknown", "elsewhere"]) {
        const count = requests.length;
        const result = await tool.execute(input, { sessionID });
        assert.match(result.content, /fail|error|unavailable|unknown|changed/i);
        assert.doesNotMatch(result.content, /decoy-only knowledge/);
        assert.equal(requests.length, count);
      }
    }
    await endpoint.close();
    const count = requests.length;
    for (const [tool, input] of calls) {
      const result = await tool.execute(input, context);
      assert.match(result.content, /fail|error|unavailable|cannot/i);
      assert.doesNotMatch(result.content, /decoy-only knowledge/);
      assert.equal(requests.length, count);
    }
  });
});
