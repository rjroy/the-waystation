import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolveHostBin } from "./host-bin.mjs";
import { hostClientEnv, startHostAuthority } from "./host/authority.mjs";
import { installPackedHostPlugin } from "./host/offline-package.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const host = resolveHostBin();
const extensions = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".json", ".md"]);

// These are proposed typed host boundaries. No direct calls to implementation
// modules count as evidence of a host-bound session or refresh.
const call = (name, input) => `return await tools.${name}(${JSON.stringify(input)})`;

function stageFile(source, destination) {
  const stat = lstatSync(source);
  assert.ok(!stat.isSymbolicLink(), `symlink in public package: ${source}`);
  if (stat.isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(source)) {
      assert.ok(!name.startsWith(".") && name !== "node_modules", `unsafe package entry: ${name}`);
      stageFile(join(source, name), join(destination, name));
    }
  } else {
    assert.ok(stat.isFile() && extensions.has(extname(source)), `unsafe package file: ${source}`);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
}

function stagePackage(stage) {
  const path = join(root, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(manifest.name && Array.isArray(manifest.files) && manifest.files.length, "package needs a public files allowlist");
  for (const entry of manifest.files) {
    assert.equal(typeof entry, "string");
    const parts = entry.split("/");
    assert.ok(!isAbsolute(entry) && ["src", "bin", "dist"].includes(parts[0]) &&
      parts.every((part) => part && !part.startsWith(".") && !/[*?{}[\]!]/.test(part)),
    `unsafe or unsupported files entry: ${entry}`);
    let source = root;
    for (const part of parts) {
      source = join(source, part);
      assert.ok(!lstatSync(source).isSymbolicLink(), `symlink in package path: ${source}`);
    }
    stageFile(source, join(stage, entry));
  }
  copyFileSync(path, join(stage, "package.json"));
  return manifest;
}

function command(executable, args, cwd, env, input) {
  const result = spawnSync(executable, args, {
    cwd, env: { ...env, PWD: cwd }, input, encoding: "utf8", timeout: 120_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function runSession(session, cwd, env) {
  return new Promise((ok, fail) => {
    const child = spawn(host, ["run", "--standalone", "--session", session, "-m", "host-test/mock", "Execute the requested test action."], {
      cwd, env: { ...env, PWD: cwd }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.once("error", fail);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) fail(new Error(`host run failed (${code ?? signal}):\n${output}`));
      else ok(output);
    });
  });
}

test("same host session refreshes current work, issue and knowledge before a revision-checked edit", { timeout: 240_000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/waystation-refresh-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["project", "stage", "home", "config", "cache", "data", "state"]) mkdirSync(join(dir, name));
  const project = join(dir, "project");
  const stage = join(dir, "stage");
  const env = {
    HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, WAYSTATION_STORE: join(dir, "store"),
    npm_config_userconfig: join(dir, "empty-npmrc"), npm_config_globalconfig: join(dir, "empty-global-npmrc"),
    npm_config_cache: join(dir, "npm-cache"), npm_config_ignore_scripts: "true",
    HOST_TEST_TOOLS: join(dir, "tools.json"), HOST_TEST_CONTEXT: join(dir, "contexts.jsonl"),
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
  };
  const manifest = stagePackage(stage);
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  installPackedHostPlugin({ directory: dir, project, stage, name: manifest.name, env });
  command("git", ["init", "-q", project], project, env);
  command("git", ["remote", "add", "origin", "https://github.com/fixture/alpha.git"], project, env);
  const admin = join(project, "node_modules", manifest.name, "bin", "waystation.mjs");
  command(process.execPath, [admin, "init"], project, env);
  command(process.execPath, [admin, "register", "alpha", project], project, env);

  // Issue CLI is test setup/inspection only and may not yet be published.
  // Use the complete public manifest allowlist for its source dependencies.
  const fixture = join(project, "fixture");
  mkdirSync(fixture);
  stagePackage(fixture);
  stageFile(join(root, "bin", "waystation-issue.mjs"), join(fixture, "bin", "waystation-issue.mjs"));
  stageFile(join(root, "bin", "waystation-knowledge.mjs"), join(fixture, "bin", "waystation-knowledge.mjs"));
  const issueCli = join(fixture, "bin", "waystation-issue.mjs");
  const issue = (operation, input) => JSON.parse(command(process.execPath, [issueCli, operation], project, env, JSON.stringify(input)));
  const knowledgeCli = join(fixture, "bin", "waystation-knowledge.mjs");
  const knowledge = (operation, input) => JSON.parse(command(process.execPath, [knowledgeCli, operation], project, env, JSON.stringify(input)));
  const created = issue("create", { project: "alpha", type: "task", name: "Tracked fixture", notes: "Original notes" });
  const ready = issue("create", { project: "alpha", type: "task", name: "Other ready work", blocked_by: [created.id] });
  assert.equal(ready.ready, false, "dependent work must start blocked by the tracked issue");
  const knowledgePath = "resume-guide.md";
  const initialKnowledge = "# Resume guide\n\nFixture knowledge: review the current handoff.\n";
  const updatedKnowledge = "# Resume guide\n\nFixture knowledge: use the revised handoff.\n";
  mkdirSync(join(env.WAYSTATION_STORE, "knowledge", "alpha"), { recursive: true });
  writeFileSync(join(env.WAYSTATION_STORE, "knowledge", "alpha", knowledgePath), initialKnowledge);
  const outside = join(dir, "outside.md");
  writeFileSync(outside, "Fixture secret outside knowledge scope");
  symlinkSync(outside, join(env.WAYSTATION_STORE, "knowledge", "alpha", "link.md"));
  const authority = await startHostAuthority(t, { store: env.WAYSTATION_STORE, applicationWrite: true });

  mkdirSync(join(project, "observer"));
  copyFileSync(join(root, "tests", "host", "observer.js"), join(project, "observer", "index.js"));
  writeFileSync(join(project, "opencode.json"), JSON.stringify({ plugins: [`./node_modules/${manifest.name}`, "./observer"] }));

  let action;
  let sequence = 0;
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const isLoop = body.tools?.some((tool) => tool.function?.name === "execute");
      const returned = body.messages?.some((message) => message.role === "tool" && message.tool_call_id === action?.id);
      if (isLoop && action && !action.sent && !returned) {
        action.sent = true;
        const chunk = { id: "test", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{
          index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: action.id, type: "function", function: {
            name: "execute", arguments: JSON.stringify({ code: action.code }),
          } }] }, finish_reason: null,
        }] };
        const end = { id: "test", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`);
      } else {
        response.end('data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\ndata: {"id":"test","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      }
    });
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  t.after(() => new Promise((ok) => server.close(ok)));
  env.HOST_TEST_MODEL_URL = `http://127.0.0.1:${server.address().port}/v1`;
  const clientEnv = hostClientEnv(env, authority);
  const api = (operation, ...args) => JSON.parse(command(host, ["api", "--standalone", operation, ...args], project, clientEnv));
  const createSession = (title) => api("session.create", "--data", JSON.stringify({ title, location: { directory: project } })).data;
  const a = createSession("refresh fixture A");
  const b = createSession("refresh fixture B");
  assert.ok(a.id && b.id && a.id !== b.id, "host must create two distinct native sessions");
  assert.equal(a.location.directory, project);
  assert.equal(b.location.directory, project);
  const claimed = issue("claim-if-ready", { id: created.id, session: a.id });
  assert.equal(claimed.claim.session, a.id);

  async function act(session, code) {
    action = { id: `call_refresh_${++sequence}`, code, sent: false };
    await runSession(session.id, project, clientEnv);
    assert.ok(action.sent, "host did not send its agent loop to the loopback model");
    const message = requests.flatMap((request) => request.messages ?? []).find((item) => item.role === "tool" && item.tool_call_id === action.id);
    assert.ok(message, `model never received the host tool result for ${action.id}`);
    return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  }

  const before = await act(a, call("waystation_issue_get", { id: created.id }));
  assert.ok(before.includes(created.id) && before.includes(claimed.revision), "session A must read the issue and its original revision through the host");
  assert.ok(before.includes(a.id), "initial host read must include the actual current claim");
  const firstKnowledge = knowledge("get", { session: b.id, scope: "alpha", path: knowledgePath });
  assert.equal(firstKnowledge.content, initialKnowledge);
  const initialRefresh = await act(a, call("waystation_refresh", { issueIds: [created.id], knowledgePaths: [knowledgePath] }));
  assert.ok(!initialRefresh.includes(ready.id), "blocked dependent must not initially appear in the work list");
  assert.ok(initialRefresh.includes("Fixture knowledge: review the current handoff."), "initial refresh must show the original knowledge");
  assert.ok(initialRefresh.includes(firstKnowledge.revision), "initial refresh must expose the original knowledge revision");
  const originalContext = api("session.context", "--param", `sessionID=${a.id}`).data;
  assert.ok(Array.isArray(originalContext) && originalContext.length, "session A must have persisted context before resuming");
  const afterB = await act(b, call("waystation_issue_patch", {
    id: created.id, revision: claimed.revision, changes: { status: "closed", notes: "Updated by session B" },
  }));
  assert.match(afterB, /Updated by session B/);
  const current = issue("get", { id: created.id });
  assert.equal(current.status, "closed");
  assert.equal(current.claim, null, "closing must clear the claim");
  assert.notEqual(current.revision, claimed.revision);
  assert.equal(issue("get", { id: ready.id }).ready, true, "closing the blocker must make dependent work ready");
  // Fixture-controlled external edit uses the validated old revision; it does
  // not impersonate a host tool call by session B.
  const changedKnowledge = knowledge("patch", {
    session: b.id, scope: "alpha", path: knowledgePath,
    revision: firstKnowledge.revision, content: updatedKnowledge,
  });
  assert.equal(changedKnowledge.content, updatedKnowledge);
  assert.notEqual(changedKnowledge.revision, firstKnowledge.revision);

  const refreshed = await act(a, call("waystation_refresh", { issueIds: [created.id], knowledgePaths: [knowledgePath] }));
  assert.ok(refreshed.includes(ready.id) && refreshed.includes("Other ready work"), "refresh must include current ready work");
  assert.ok(refreshed.includes(created.id) && refreshed.includes(current.revision), "refresh must include the tracked issue and its current revision");
  assert.match(refreshed, /Updated by session B/);
  assert.match(refreshed, /closed/i);
  assert.match(refreshed, /claim[\s"':=]+null/i, "refresh must report the cleared claim");
  assert.ok(refreshed.includes("Fixture knowledge: use the revised handoff."), "refresh must expose the changed accepted knowledge content");
  assert.ok(refreshed.includes(changedKnowledge.revision), "refresh must expose the revision of the changed knowledge bytes");
  assert.ok(!refreshed.includes("Fixture knowledge: review the current handoff."), "refresh must not return stale knowledge content");
  const resumedContext = api("session.context", "--param", `sessionID=${a.id}`).data;
  assert.ok(Array.isArray(resumedContext) && resumedContext.length > originalContext.length, "refresh must remain in the existing chat");
  assert.deepEqual(resumedContext.slice(0, originalContext.length), originalContext, "refresh must not rewrite prior transcript messages");
  for (const path of [outside, "../outside.md", "link.md"]) {
    const rejected = await act(a, call("waystation_refresh", { issueIds: [created.id], knowledgePaths: [path] }));
    const refusal = path === "link.md" ? /invalid|refus|denied|path|symlink|scope|HTTP 503/i : /invalid|refus|outside|denied|path|scope/i;
    assert.match(rejected, refusal, `unsafe knowledge path must be refused: ${path}`);
    assert.doesNotMatch(rejected, /Fixture secret outside knowledge scope/);
  }

  const stale = await act(a, call("waystation_issue_patch", {
    id: created.id, revision: claimed.revision, changes: { notes: "Stale overwrite" },
  }));
  assert.match(stale, /conflict|stale|revision/i, "stale write must be refused with a revision conflict");
  assert.deepEqual(issue("get", { id: created.id }), current, "stale attempt must not change the issue");
  const fresh = await act(a, call("waystation_issue_patch", {
    id: created.id, revision: current.revision, changes: { notes: "Fresh edit by session A" },
  }));
  assert.match(fresh, /Fresh edit by session A/);
  const final = issue("get", { id: created.id });
  assert.equal(final.notes, "Fresh edit by session A");
  assert.equal(final.status, "closed");
  assert.equal(final.claim, null, "refresh and editing must not recreate the cleared claim");
  assert.notEqual(final.revision, current.revision);
  assert.equal(api("session.get", "--param", `sessionID=${a.id}`).data.id, a.id, "resume must retain session A's identity");
  assert.equal(api("session.get", "--param", `sessionID=${b.id}`).data.id, b.id);
});
