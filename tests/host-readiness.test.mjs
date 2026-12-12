import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseHostVersion, resolveHostBin } from "./host-bin.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";
import { hostClientEnv } from "./host/authority.mjs";
import { installPackedHostPlugin } from "./host/offline-package.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const host = resolveHostBin();
const allowedExtensions = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".json", ".md"]);

// Never pack the checkout. Copy only public source trees, rejecting symlinks,
// hidden entries and non-source files before npm can inspect them.
function stagePublic(source, target) {
  const stat = lstatSync(source);
  assert.ok(!stat.isSymbolicLink(), `source symlink not permitted: ${source}`);
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(source)) {
      assert.ok(!entry.startsWith(".") && entry !== "node_modules", `unsafe package entry: ${join(source, entry)}`);
      stagePublic(join(source, entry), join(target, entry));
    }
  } else {
    assert.ok(stat.isFile() && allowedExtensions.has(extname(source)), `unsafe package file: ${source}`);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}

function stageManifestFiles(manifest, stage) {
  assert.ok(Array.isArray(manifest.files) && manifest.files.length, "package.json must declare a public files allowlist");
  for (const entry of manifest.files) {
    assert.equal(typeof entry, "string");
    const parts = entry.split("/");
    assert.ok(!isAbsolute(entry) && parts.every((part) => part && part !== ".." && !part.startsWith(".") && !/[*?{}[\]!]/.test(part)),
      `unsafe or unsupported package files entry: ${entry}`);
    assert.ok(["src", "bin", "dist"].includes(parts[0]), `package entry outside public source roots: ${entry}`);
    const source = resolve(root, entry);
    assert.ok(!relative(root, source).startsWith(`..${sep}`), `package path escapes root: ${entry}`);
    // Check every ancestor, not only the final component.
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      assert.ok(!lstatSync(current).isSymbolicLink(), `source symlink not permitted: ${current}`);
    }
    stagePublic(source, join(stage, entry));
  }
}

function command(executable, args, cwd, env) {
  const result = spawnSync(executable, args, { cwd, env: { ...env, PWD: cwd }, encoding: "utf8", timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function runHost(cwd, env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(host, ["run", "--standalone", "-m", "host-test/mock", "Say hello."], {
      cwd, env: { ...env, PWD: cwd }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`host exited ${code ?? signal}:\n${output}`));
      else resolveRun(output);
    });
  });
}

test("packed plugin contributes tools and a primer to a real OpenCode 2.4 session", { timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/waystation-host-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "project");
  const stage = join(dir, "stage");
  for (const name of ["project", "stage", "home", "config", "cache", "data", "state"]) mkdirSync(join(dir, name));
  const env = {
    HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"), PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    npm_config_userconfig: join(dir, "empty-npmrc"), npm_config_globalconfig: join(dir, "empty-global-npmrc"),
    npm_config_cache: join(dir, "npm-cache"), npm_config_ignore_scripts: "true",
    HOST_TEST_TOOLS: join(dir, "tools.json"), HOST_TEST_CONTEXT: join(dir, "context.json"),
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "localhost,127.0.0.1",
  };
  const hostVersion = parseHostVersion(command(host, ["--version"], project, env));
  const manifestPath = join(root, "package.json");
  const present = existsSync(manifestPath);
  let manifest;
  if (present) {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    stageManifestFiles(manifest, stage);
    copyFileSync(manifestPath, join(stage, "package.json"));
  } else {
    // An installed, valid but empty plugin makes missing product behavior a
    // behavioral red, rather than a missing-file or dependency failure.
    manifest = { name: "waystation-host-empty-baseline", version: "0.0.0", type: "module", exports: "./index.js", files: ["index.js"], dependencies: { "@opencode/plugin": hostVersion } };
    writeFileSync(join(stage, "index.js"), 'import { Plugin } from "@opencode/plugin"; export default Plugin.define({ id: "waystation-empty-baseline", setup() {} });\n');
  }
  assert.ok(manifest.name, "production manifest needs a package name");
  if (!present) writeFileSync(join(stage, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  installPackedHostPlugin({ directory: dir, project, stage, name: manifest.name, env });
  if (present) {
    command("git", ["init", "-q", project], project, env);
    command("git", ["remote", "add", "origin", "https://github.com/fixture/alpha.git"], project, env);
  }
  mkdirSync(join(project, "observer"));
  copyFileSync(join(root, "tests", "host", "observer.js"), join(project, "observer", "index.js"));
  writeFileSync(join(project, "opencode.json"), JSON.stringify({ plugins: [`./node_modules/${manifest.name}`, "./observer"] }));

  const requests = [];
  const serviceRequests = [];
  const authority = await startHttpsFixture(t, dir, { handler(req, res) {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      serviceRequests.push({ method: req.method, path: req.url, body });
      if (req.method !== "POST" || req.url !== "/v1/work" || body.repository !== "github.com/fixture/alpha") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ project: "alpha", ready: [], inProgress: [
        { id: "alpha-a1", name: "Host fixture task", priority: null, blocked: false },
      ] }));
    });
  } });
  let toolCallSent = false;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ path: req.url, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!toolCallSent && body.tools?.some((tool) => tool.function?.name === "execute")) {
        toolCallSent = true;
        const chunk = { id: "test", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{
          index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_waystation", type: "function", function: {
            name: "execute",
            arguments: JSON.stringify({ code: "return { help: await tools.waystation_help({}), work: await tools.waystation_work({}) }" }),
          } }] }, finish_reason: null,
        }] };
        const end = { id: "test", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.end('data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\ndata: {"id":"test","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  env.HOST_TEST_MODEL_URL = `http://127.0.0.1:${server.address().port}/v1`;
  await runHost(project, hostClientEnv(env, authority));
  assert.ok(requests.some((request) => request.path === "/v1/chat/completions"), "real host did not reach the test model");
  assert.ok(existsSync(env.HOST_TEST_TOOLS), "observer did not load in host");
  assert.ok(existsSync(env.HOST_TEST_CONTEXT), "host did not execute session context hook");
  const tools = JSON.parse(readFileSync(env.HOST_TEST_TOOLS, "utf8"));
  const contexts = readFileSync(env.HOST_TEST_CONTEXT, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(tools.some((tool) => tool.id === "read"), "host tool registry baseline is not populated");
  assert.ok(contexts[0].system.some((text) => text.includes(project)), "host session did not use the disposable project location");

  for (const id of ["waystation_help", "waystation_work"]) {
    await t.test(`${id} is a described, typed host tool`, () => {
      const tool = tools.find((item) => item.id === id);
      assert.ok(tool, `${id} missing from actual host registry`);
      assert.ok(tool.description?.trim(), `${id} needs a description`);
      assert.ok(tool.hasInput, `${id} needs a typed input schema`);
    });
  }
  await t.test("session receives one short primer before the first model call and on continuation", () => {
    const modelRequests = requests.filter((request) => request.body.tools?.some((tool) => tool.function?.name === "execute"));
    assert.ok(modelRequests.length >= 2, "expected first model call and tool continuation");
    assert.ok(contexts.length >= 2, "expected two host context hooks");
    for (const [index, request] of modelRequests.entries()) {
      const text = request.body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      const primers = text.match(/\[Waystation context\][^\n]*/g) ?? [];
      assert.equal(primers.length, 1, `model request ${index + 1} must contain exactly one explicit primer`);
      assert.match(primers[0], /waystation_help/i);
      assert.match(primers[0], /waystation_work/i);
      assert.ok(primers[0].length < 4000, "primer should be short");
    }
    for (const context of contexts) {
      assert.equal(context.system.filter((text) => text.startsWith("[Waystation context]")).length, 1, "context hook must not duplicate the primer");
    }
  });
  await t.test("model invokes both tools and receives the actual fixture results", () => {
    const continuation = requests.find((request) => request.body.messages?.some((message) => message.role === "tool" && message.tool_call_id === "call_waystation"));
    assert.ok(continuation, "model did not receive execute tool result");
    const result = continuation.body.messages.find((message) => message.role === "tool" && message.tool_call_id === "call_waystation").content;
    assert.match(result, /waystation_work/i, "help result missing");
    assert.match(result, /Project: alpha/);
    assert.match(result, /alpha-a1.*Host fixture task/);
    assert.ok(serviceRequests.some(({ method, path, body }) =>
      method === "POST" && path === "/v1/work" && body.repository === "github.com/fixture/alpha" && !Object.hasOwn(body, "project")),
    "the native host must read work from the HTTPS authority in its checkout's scope");
  });
});
