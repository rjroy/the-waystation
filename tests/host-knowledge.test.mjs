import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as netServer } from "node:net";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolveHostBin } from "./host-bin.mjs";
import { hostClientEnv, startHostAuthority } from "./host/authority.mjs";
import { installPackedHostPlugin } from "./host/offline-package.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const host = resolveHostBin();
const extensions = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".json", ".md"]);
const tool = (name, input) => `return await tools.${name}(${JSON.stringify(input)})`;

function stage(source, target) {
  const stat = lstatSync(source);
  assert.ok(!stat.isSymbolicLink(), `package symlink: ${source}`);
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(source)) {
      assert.ok(!entry.startsWith(".") && entry !== "node_modules", `unsafe package entry: ${entry}`);
      stage(join(source, entry), join(target, entry));
    }
  } else {
    assert.ok(stat.isFile() && extensions.has(extname(source)), `unsafe package file: ${source}`);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}

function packageFixture(target) {
  const path = join(root, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(manifest.name && Array.isArray(manifest.files) && manifest.files.length);
  for (const entry of manifest.files) {
    const parts = entry.split("/");
    assert.ok(!isAbsolute(entry) && ["src", "bin", "dist"].includes(parts[0]) &&
      parts.every((part) => part && !part.startsWith(".") && !/[*?{}[\]!]/.test(part)), `unsafe package entry: ${entry}`);
    let source = root;
    for (const part of parts) {
      source = join(source, part);
      assert.ok(!lstatSync(source).isSymbolicLink(), `package symlink: ${source}`);
    }
    stage(source, join(target, entry));
  }
  copyFileSync(path, join(target, "package.json"));
  return manifest;
}

function command(executable, args, cwd, env) {
  const result = spawnSync(executable, args, { cwd, env: { ...env, PWD: cwd }, encoding: "utf8", timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

async function port() {
  const server = netServer();
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const result = server.address().port;
  await new Promise((ok) => server.close(ok));
  return result;
}

function startHost(project, env, address) {
  return new Promise((ok, fail) => {
    const child = spawn(host, ["serve", "--hostname", "127.0.0.1", "--port", String(address)], {
      cwd: project, env: { ...env, PWD: project }, stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    const timeout = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`server startup timed out:\n${logs}`)); }, 30_000);
    const collect = (chunk) => {
      logs += chunk;
      if (logs.includes(`server listening on http://127.0.0.1:${address}`)) {
        clearTimeout(timeout);
        ok(child);
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => { clearTimeout(timeout); fail(error); });
    child.once("exit", (code) => { clearTimeout(timeout); fail(new Error(`server exited ${code}:\n${logs}`)); });
  });
}

function stopHost(child) {
  return new Promise((ok) => {
    if (child.exitCode !== null || child.signalCode !== null) return ok();
    child.once("exit", ok);
    child.kill("SIGTERM");
  });
}

function runSession(session, project, env, base) {
  return new Promise((ok, fail) => {
    const child = spawn(host, ["run", "--server", base, "--session", session, "-m", "host-test/mock", "Execute the requested test action."], {
      cwd: project, env: { ...env, PWD: project }, stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    child.stdout.on("data", (chunk) => { logs += chunk; });
    child.stderr.on("data", (chunk) => { logs += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.once("error", fail);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) fail(new Error(`session run failed (${code ?? signal}):\n${logs}`));
      else ok();
    });
  });
}

test("host dispatcher binds independent review workers and revokes replaced authority", { timeout: 300_000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/waystation-knowledge-host-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["project", "stage", "home", "config", "cache", "data", "state"]) mkdirSync(join(dir, name));
  const project = join(dir, "project");
  const env = {
    HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"), TMPDIR: dir,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, WAYSTATION_STORE: join(dir, "store"),
    OPENCODE_PASSWORD: randomBytes(24).toString("hex"),
    HOST_TEST_DISPATCH_FAULT: join(dir, "dispatch-fault.json"),
    npm_config_userconfig: join(dir, "empty-npmrc"), npm_config_globalconfig: join(dir, "empty-global-npmrc"),
    npm_config_cache: join(dir, "npm-cache"), npm_config_ignore_scripts: "true",
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "localhost,127.0.0.1",
  };
  const stage = join(dir, "stage");
  const manifest = packageFixture(stage);
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  installPackedHostPlugin({ directory: dir, project, stage, name: manifest.name, env });
  command("git", ["init", "-q", project], project, env);
  command("git", ["remote", "add", "origin", "https://github.com/fixture/alpha.git"], project, env);
  const admin = join(project, "node_modules", manifest.name, "bin", "waystation.mjs");
  command(process.execPath, [admin, "init"], project, env);
  command(process.execPath, [admin, "register", "alpha", project], project, env);
  const authority = await startHostAuthority(t, {
    store: env.WAYSTATION_STORE, applicationWrite: true, protectedKnowledge: true,
  });
  mkdirSync(join(project, "observer"));
  copyFileSync(join(root, "tests", "host", "knowledge-observer.js"), join(project, "observer", "index.js"));
  writeFileSync(join(project, "opencode.json"), JSON.stringify({ plugins: [{
    package: `./node_modules/${manifest.name}`,
    options: { knowledgeHostFile: authority.knowledgeHostFile },
  }, "./observer"] }));

  let action;
  let sequence = 0;
  const received = [];
  const listeners = new Map();
  const model = httpServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      received.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const system = body.messages?.filter((message) => message.role === "system").map((message) => message.content).join("\n") ?? "";
      const session = /\[host-test-session:([^\]]+)\]/.exec(system)?.[1];
      if (session && body.tools) {
        listeners.get(session)?.();
        listeners.delete(session);
      }
      if (action && !action.sent && system.includes(`[host-test-session:${action.session}]`) &&
          body.tools?.some((entry) => entry.function?.name === "execute")) {
        action.sent = true;
        const chunk = { id: "test", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{
          index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: action.id, type: "function", function: {
            name: "execute", arguments: JSON.stringify({ code: action.code }),
          } }] }, finish_reason: null,
        }] };
        const end = { id: "test", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`);
      } else {
        res.end('data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\ndata: {"id":"test","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      }
    });
  });
  await new Promise((ok, fail) => { model.once("error", fail); model.listen(0, "127.0.0.1", ok); });
  t.after(() => new Promise((ok) => model.close(ok)));
  env.HOST_TEST_MODEL_URL = `http://127.0.0.1:${model.address().port}/v1`;
  const clientEnv = hostClientEnv(env, authority);
  const hostPort = await port();
  const base = `http://127.0.0.1:${hostPort}`;
  let server = await startHost(project, clientEnv, hostPort);
  t.after(async () => stopHost(server));
  const api = async (path, options = {}) => {
    const response = await fetch(`${base}${path}`, {
      ...options, headers: { authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString("base64")}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`${options.method ?? "GET"} ${path}: ${response.status} ${await response.text()}`);
    return response.status === 204 ? null : response.json();
  };
  const createSession = async (title) => (await api("/api/session", {
    method: "POST", body: JSON.stringify({ title, location: { directory: project } }),
  })).data;
  const [ordinary, stranger] = await Promise.all([createSession("ordinary"), createSession("unassigned")]);
  assert.ok(ordinary.id && stranger.id && ordinary.id !== stranger.id);
  assert.equal(ordinary.location.directory, project);
  assert.equal(stranger.location.directory, project);

  async function act(session, code) {
    action = { session, id: `call_knowledge_${++sequence}`, code, sent: false };
    await runSession(session, project, clientEnv, base);
    assert.ok(action.sent, `host did not execute action in native session ${session}`);
    const result = received.flatMap((request) => request.messages ?? []).find((message) => message.role === "tool" && message.tool_call_id === action.id);
    assert.ok(result, `missing real host tool result ${action.id}`);
    return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
  }
  async function dispatched(session) {
    const marker = `[host-test-session:${session}]`;
    const seen = () => received.some((request) => request.tools && request.messages?.some((message) =>
      message.role === "system" && typeof message.content === "string" && message.content.includes(marker)));
    if (!seen()) {
      await new Promise((ok, fail) => {
        const timeout = setTimeout(() => {
          listeners.delete(session);
          fail(new Error(`dispatcher did not prompt worker ${session}`));
        }, 30_000);
        listeners.set(session, () => { clearTimeout(timeout); ok(); });
      });
    }
    const context = (await api(`/api/session/${session}/context`)).data;
    assert.ok(Array.isArray(context) && context.length, "worker must have a host-admitted prompt");
  }
  function nativeID(grant, role) {
    assert.ok(grant?.session && grant.generation > 0 && grant.revision, `${role} must have a durable grant`);
    const prefix = `host:${authority.hostId}:`;
    assert.ok(grant.session.startsWith(prefix), `${role} grant must be qualified by the authenticated host`);
    const id = grant.session.slice(prefix.length);
    assert.match(id, /^ses_[A-Za-z0-9_-]+$/);
    return id;
  }
  const proposalFile = () => {
    const files = readdirSync(join(env.WAYSTATION_STORE, "proposals"));
    assert.equal(files.length, 1, "import must create exactly one durable proposal");
    const text = readFileSync(join(env.WAYSTATION_STORE, "proposals", files[0]), "utf8");
    return { metadata: JSON.parse(text.split("\n")[1]), source: text.split("\n---\n").slice(1).join("\n---\n") };
  };
  const target = join(env.WAYSTATION_STORE, "knowledge", "alpha", "reviewed.md");
  const source = "Original import source for independent review.";
  const candidate = "# Reviewed knowledge\n\nExact reviewed fixture bytes.\n";
  const imported = await act(ordinary.id, tool("waystation_knowledge_import", { project: "alpha", data: source }));
  const first = proposalFile();
  assert.ok(imported.includes(first.metadata.id), "import result must identify the persisted proposal");
  assert.equal(first.source, source);
  assert.equal(first.metadata.status, "pending");
  assert.equal(existsSync(target), false, "import must not publish accepted knowledge");
  const original = first.metadata.assignments.curator;
  const originalID = nativeID(original, "curator");
  assert.notEqual(originalID, ordinary.id);
  assert.notEqual(originalID, stranger.id);
  assert.equal((await api(`/api/session/${originalID}`)).data.id, originalID, "curator must be a native host session");
  await dispatched(originalID);

  const changes = [{ operation: "add", scope: "alpha", path: "reviewed.md", content: candidate }];
  const edit = { proposal: first.metadata.id, generation: original.generation, revision: original.revision, changes };
  const denied = await act(stranger.id, tool("waystation_knowledge_proposal_edit", edit));
  assert.match(denied, /denied|assignment|authoriz|forbidden|permission|missing from (?:the )?workers roster/i);
  assert.deepEqual(proposalFile(), first, "wrong-role edit must not change the proposal or its candidates");
  assert.equal(existsSync(target), false, "wrong-role edit must not publish knowledge");
  const selfAccept = await act(originalID, tool("waystation_knowledge_accept", {
    proposal: first.metadata.id, generation: original.generation, revision: original.revision,
  }));
  assert.match(selfAccept, /denied|assignment|independent|reviewer|forbidden|permission/i);
  const direct = await act(originalID, tool("waystation_knowledge_add", { scope: "alpha", path: "reviewed.md", content: candidate }));
  assert.match(direct, /denied|worker|authoriz|forbidden|permission/i);
  assert.equal(existsSync(target), false);
  const staged = await act(originalID, tool("waystation_knowledge_proposal_edit", edit));
  assert.match(staged, /pending|candidate|revision/i);
  const pending = proposalFile().metadata;
  assert.equal(pending.status, "pending");
  assert.equal(pending.candidates.at(-1).author, original.session);
  assert.equal(pending.candidates.at(-1).changes[0].content, candidate);
  assert.equal(existsSync(target), false, "candidate bytes must remain unpublished before review");

  await act(ordinary.id, tool("waystation_knowledge_redispatch", { proposal: pending.id, role: "reviewer" }));
  const firstReviewer = proposalFile().metadata.assignments.reviewer;
  const firstReviewerID = nativeID(firstReviewer, "reviewer");
  assert.notEqual(firstReviewerID, originalID);
  assert.notEqual(firstReviewerID, ordinary.id);
  assert.ok(firstReviewer.generation > original.generation && firstReviewer.revision);
  assert.equal((await api(`/api/session/${firstReviewerID}`)).data.id, firstReviewerID);
  await dispatched(firstReviewerID);
  const rejected = await act(firstReviewerID, tool("waystation_knowledge_reject", {
    proposal: pending.id, generation: firstReviewer.generation, revision: firstReviewer.revision,
    reason: "Fixture review requires a revised candidate.",
  }));
  assert.match(rejected, /reject/i);
  assert.equal(proposalFile().metadata.status, "rejected");
  assert.equal(existsSync(target), false, "rejection must not publish candidate bytes");

  await act(ordinary.id, tool("waystation_knowledge_redispatch", { proposal: pending.id, role: "curator" }));
  const replaced = proposalFile().metadata.assignments.curator;
  const replacedID = nativeID(replaced, "replacement curator");
  assert.ok(replacedID !== originalID && replaced.generation > original.generation, "redispatch must create a replacement curator");
  assert.equal((await api(`/api/session/${replacedID}`)).data.id, replacedID);
  await dispatched(replacedID);
  await stopHost(server);
  server = await startHost(project, clientEnv, hostPort);
  const obsolete = await act(originalID, tool("waystation_knowledge_proposal_edit", edit));
  assert.match(obsolete, /denied|assignment|stale|revok|authoriz|forbidden|permission/i, "old curator must remain revoked after restart");
  const obsoleteDirect = await act(originalID, tool("waystation_knowledge_add", { scope: "alpha", path: "reviewed.md", content: candidate }));
  assert.match(obsoleteDirect, /denied|worker|authoriz|forbidden|permission/i);
  assert.equal(existsSync(target), false);

  const revised = await act(replacedID, tool("waystation_knowledge_proposal_edit", {
    proposal: pending.id, generation: replaced.generation, revision: replaced.revision, changes,
  }));
  assert.match(revised, /pending|candidate|revision/i);
  assert.equal(proposalFile().metadata.status, "pending");
  assert.equal(existsSync(target), false);
  await act(ordinary.id, tool("waystation_knowledge_redispatch", { proposal: pending.id, role: "reviewer" }));
  const reviewer = proposalFile().metadata.assignments.reviewer;
  const reviewerID = nativeID(reviewer, "replacement reviewer");
  assert.ok(![originalID, replacedID, ordinary.id, firstReviewerID].includes(reviewerID));
  assert.ok(reviewer.generation > replaced.generation && reviewer.revision);
  assert.equal((await api(`/api/session/${reviewerID}`)).data.id, reviewerID);
  await dispatched(reviewerID);
  const oldReview = await act(firstReviewerID, tool("waystation_knowledge_accept", {
    proposal: pending.id, generation: firstReviewer.generation, revision: firstReviewer.revision,
  }));
  assert.match(oldReview, /denied|assignment|stale|revok|authoriz|forbidden|permission/i);
  assert.equal(existsSync(target), false);
  const wrongRole = await act(reviewerID, tool("waystation_knowledge_proposal_edit", edit));
  assert.match(wrongRole, /denied|assignment|curator|authoriz|forbidden|permission/i);
  assert.equal(existsSync(target), false);
  const accepted = await act(reviewerID, tool("waystation_knowledge_accept", {
    proposal: pending.id, generation: reviewer.generation, revision: reviewer.revision,
  }));
  assert.match(accepted, /accepted/i);
  assert.equal(proposalFile().metadata.status, "accepted");
  assert.ok(existsSync(target), "accepted review must publish the candidate");
  assert.equal(readFileSync(target, "utf8").split("\n---\n").slice(1).join("\n---\n"), candidate, "only the independently reviewed bytes may be published");

  // The observer rejects worker prompt admission, not the import or the
  // ordinary caller. The source must survive as a resumable pending proposal.
  writeFileSync(env.HOST_TEST_DISPATCH_FAULT, JSON.stringify({ allow: [ordinary.id, stranger.id] }));
  const failedSource = "Source retained after worker prompt admission failure.";
  const faultObserved = new Promise((ok, fail) => {
    const watcher = watch(dir, () => {
      if (!existsSync(`${env.HOST_TEST_DISPATCH_FAULT}.observed`)) return;
      clearTimeout(timeout);
      watcher.close();
      ok();
    });
    const timeout = setTimeout(() => { watcher.close(); fail(new Error("test fault never rejected a worker prompt")); }, 30_000);
  });
  await act(ordinary.id, tool("waystation_knowledge_import", { project: "alpha", data: failedSource }));
  await faultObserved;
  const proposals = readdirSync(join(env.WAYSTATION_STORE, "proposals")).map((name) =>
    readFileSync(join(env.WAYSTATION_STORE, "proposals", name), "utf8"));
  const retained = proposals.find((text) => text.endsWith(failedSource));
  assert.ok(retained, "failed dispatch must retain the original source");
  assert.equal(JSON.parse(retained.split("\n")[1]).status, "pending", "failed dispatch must leave resumable pending work");
});
