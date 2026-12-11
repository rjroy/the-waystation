import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startService } from "../src/service-socket.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

async function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-knowledge-read-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  let server;
  t.after(async () => {
    try {
      if (server) {
        server.stopWorkers();
        server.closeIdleConnections();
        await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") || ["WAYSTATION_URL", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS",
      "WAYSTATION_SELECTION", "WAYSTATION_TEST_PAUSE_AT"].includes(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(dir, "absent-gitconfig");
  function run(program, args, input) {
    const result = spawnSync(program, args, {
      cwd: dir, env, encoding: "utf8", timeout: 10000,
      input: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  const cli = (name, args, input) => run(process.execPath, [join(root, "bin", name), ...args], input);
  cli("waystation.mjs", ["init"]);
  for (const project of ["alpha", "beta"]) {
    const repo = join(dir, project);
    mkdirSync(repo);
    run("git", ["init", "-q", repo]);
    cli("waystation.mjs", ["register", project, repo]);
  }
  const issue = (project, name) => JSON.parse(cli("waystation-issue.mjs", ["create"], { project, type: "task", name }));
  const alpha = issue("alpha", "Alpha selected");
  const beta = issue("beta", "Beta selected");
  const knowledge = (scope, content) => JSON.parse(cli("waystation-knowledge.mjs", ["add"], {
    session: "fixture", scope, path: "guide.md", content,
  }));
  const items = [knowledge("alpha", "Alpha guide"), knowledge("beta", "Beta guide"), knowledge("global", "Global guide")];
  server = await startService({ store, socket });
  const post = (path, body) => new Promise((done, fail) => {
    const req = request({ socketPath: socket, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => {
        try { done({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (error) { fail(error); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("service request timed out")));
    req.on("error", fail);
    req.end(JSON.stringify(body));
  });
  return { alpha, beta, items, post };
}

function success(response) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

function denied(response) {
  assert.ok(response.status >= 400, `request unexpectedly succeeded: ${JSON.stringify(response.body)}`);
}

test("ordinary knowledge reads resolve explicit registered and global scopes without a session", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  for (const item of f.items) {
    const actual = success(await f.post("/v1/knowledge/get", { scope: item.scope, path: item.path }));
    assert.deepEqual(actual, item);
  }
  for (const input of [
    { scope: "unknown", path: "guide.md" },
    { scope: "alpha", path: "../beta/guide.md" },
    { scope: "alpha", path: "/guide.md" },
  ]) denied(await f.post("/v1/knowledge/get", input));
});

test("refresh preserves active and explicit scopes, missing references, and project boundaries", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const issueRefs = [{ project: "beta", id: f.beta.id }, { project: "beta", id: "beta-absent" }];
  const knowledgeRefs = [
    { scope: "beta", path: "guide.md" }, { scope: "global", path: "guide.md" },
    { scope: "beta", path: "absent.md" },
  ];
  const result = success(await f.post("/v1/refresh", {
    project: "alpha", issueIds: [f.alpha.id, "alpha-absent"],
    knowledgePaths: ["guide.md", "absent.md"], issueRefs, knowledgeRefs,
  }));
  assert.equal(result.work.project, "alpha");
  assert.ok(result.work.ready.some(({ id }) => id === f.alpha.id));
  assert.deepEqual(result.issues.map(({ id }) => id), [f.alpha.id, f.beta.id]);
  assert.deepEqual(result.knowledge, f.items);
  assert.deepEqual(result.missing, {
    issueIds: ["alpha-absent"], knowledgePaths: ["absent.md"],
    issueRefs: [issueRefs[1]], knowledgeRefs: [knowledgeRefs[2]],
  });
  for (const input of [
    { project: "alpha", issueIds: [f.beta.id] },
    { project: "alpha", issueRefs: [{ project: "alpha", id: f.beta.id }] },
    { project: "alpha", issueRefs: [{ project: "unknown", id: f.beta.id }] },
    { project: "alpha", knowledgeRefs: [{ scope: "unknown", path: "guide.md" }] },
    { project: "alpha", knowledgePaths: ["../beta/guide.md"] },
    { project: "alpha", knowledgeRefs: [{ scope: "beta", path: "../alpha/guide.md" }] },
    { project: "unknown" },
  ]) {
    const response = await f.post("/v1/refresh", input);
    denied(response);
    assert.doesNotMatch(JSON.stringify(response.body), /Beta selected|Beta guide/);
  }
});
