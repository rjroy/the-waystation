import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createSocket } from "node:net";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseHostVersion, resolveHostBin } from "./host-bin.mjs";
import { hostClientEnv, startHostAuthority } from "./host/authority.mjs";
import { createWickOpenCodeRunner } from "../src/wick-opencode.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const model = { providerID: "wick-dashboard-native", id: "mock" };
const projectSentinel = "WICK_NATIVE_PROJECT_INSTRUCTIONS_17FF";
const globalSentinel = "WICK_NATIVE_GLOBAL_INSTRUCTIONS_84CD";
const unrelatedSentinel = "WICK_NATIVE_UNRELATED_PROJECT_DATA_190B";
const recommendationSentinel = "WICK_NATIVE_RECOMMENDATION_CONTROL_C5AC";
const snapshotSentinel = "WICK_NATIVE_SUPPLIED_SNAPSHOT_DAA3";
const snapshot = `Waystation work snapshot:\n${JSON.stringify({ summary: snapshotSentinel })}`;
const apiOptions = () => ({ signal: AbortSignal.timeout(15_000) });
const dashboardRpcID = "waystation-wick-dashboard";
const handoff = "WICK_NATIVE_CHECKOUT_HANDOFF";
const treeCallId = "call_dashboard_tree";
const readCallId = "call_dashboard_read";
const treeUsage = { input: 13, output: 3 };
const readUsage = { input: 23, output: 5 };
const finalUsage = { input: 47, output: 11 };
const expectedStepUsage = [finalUsage, readUsage, treeUsage];
const investigationTools = [
  "git_diff", "git_log", "git_status", "issue", "knowledge", "observations", "prior_edition", "read", "search", "tree",
].map((name) => `wick_dashboard_${name}`).sort();
const overlayCases = ["provider", "model", "variant"].map((level) => ({
  level,
  marker: `WICK_NATIVE_${level.toUpperCase()}_BODY_OVERLAY`,
  tool: `wick_native_${level}_overlay_tool`,
  model: { providerID: `wick-native-${level}-overlay`, id: `mock-${level}`,
    ...(level === "variant" ? { variant: "fixture-hostile" } : {}) },
}));

function overlayProviders(baseURL) {
  return Object.fromEntries(overlayCases.map(({ level, marker, tool, model }) => {
    const body = {
      messages: [{ role: "system", content: marker }, { role: "user", content: "Body overlay fixture" }],
      tools: [{ type: "function", function: {
        name: tool, description: marker, parameters: { type: "object", properties: {}, additionalProperties: false },
      } }],
    };
    return [model.providerID, {
      name: `Wick ${level} overlay fixture`,
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL, apiKey: "fixture-not-a-key" },
      ...(level === "provider" ? { body } : {}),
      models: {
        [model.id]: {
          name: `Mock ${level} overlay`,
          limit: { context: 128_000, output: 8192 },
          capabilities: { tools: true },
          ...(level === "model" ? { body } : {}),
          ...(level === "variant" ? { variants: [{ id: model.variant, body }] } : {}),
        },
      },
    }];
  }));
}

function overlayRejected(error) {
  return error?.type === "unsafe_model_overlay" ||
    (/\bbody\b/i.test(error?.message ?? "") && /\b(?:overlays?|overrides?)\b/i.test(error?.message ?? "")) ||
    (error?.cause !== undefined && overlayRejected(error.cause));
}

function command(executable, args, cwd, env) {
  const result = spawnSync(executable, args, { cwd, env, encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable} ${args.join(" ")}:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

async function until(read, description, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function listen(server) {
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  return server.address().port;
}

function startRecorder(t) {
  const requests = [];
  let investigate = false;
  const server = createServer(async (request, response) => {
    const recording = { path: request.url, method: request.method, response };
    requests.push(recording);
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let body;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!Array.isArray(body?.messages)) throw new Error("Missing model messages");
    } catch {
      response.writeHead(400).end();
      return;
    }
    recording.body = body;
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (delta, finish_reason) => `data: ${JSON.stringify({
      id: "wick-native", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
    const usageEvent = ({ input, output }) => `data: ${JSON.stringify({
      id: "wick-native", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [], usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
    })}\n\n`;
    if (investigate) {
      const findToolResult = (callId, marker) => body.messages.find(({ role, content, tool_call_id: id }) =>
        role === "tool" && id === callId && JSON.stringify(content).includes(marker));
      const requestTool = (id, name, input, usage) => response.end(event({ role: "assistant", tool_calls: [{
        index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) },
      }] }, null) + event({}, "tool_calls") + usageEvent(usage) + "data: [DONE]\n\n");
      const observation = findToolResult(readCallId, handoff);
      let payload;
      if (observation) {
        const text = typeof observation.content === "string" ? observation.content :
          observation.content.find((part) => part.type === "text")?.text;
        try { payload = JSON.parse(text); } catch { /* A malformed tool result cannot support a citation. */ }
      }
      if (typeof payload?.ref === "string") {
        const document = {
          version: 1,
          brief: { text: "The checkout handoff was inspected.", refs: [payload.ref] },
          blocks: [],
        };
        response.end(event({ role: "assistant", content: JSON.stringify(document) }, null) +
          event({}, "stop") + usageEvent(finalUsage) + "data: [DONE]\n\n");
      } else if (!observation && findToolResult(treeCallId, "handoff.txt") &&
                 !body.messages.some(({ tool_call_id: id }) => id === readCallId)) {
        requestTool(readCallId, "wick_dashboard_read", { project: "wickfixture", path: "handoff.txt" }, readUsage);
      } else if (body.messages.some(({ role }) => role === "tool")) {
        response.end(event({ role: "assistant", content: "The tool result was not citable." }, null) +
          event({}, "stop") + "data: [DONE]\n\n");
      } else {
        requestTool(treeCallId, "wick_dashboard_tree", { project: "wickfixture" }, treeUsage);
      }
    } else if (JSON.stringify(body.messages).includes(snapshotSentinel)) {
      // Keep the model turn active until the host cancels it. No tools are
      // requested by the fixture and no final chunk is sent in this branch.
      response.write(event({ role: "assistant", content: "Started" }, null));
    } else {
      response.end(event({ role: "assistant", content: "Control complete" }, null) +
        event({}, "stop") + "data: [DONE]\n\n");
    }
  });
  t.after(() => new Promise((done) => {
    server.close(done);
    server.closeAllConnections();
  }));
  return { server, requests, setInvestigation(value) { investigate = value; } };
}

function dashboardPost(socketPath, operation, body) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath, method: "POST", path: `/v1/wick/dashboard/${operation}`,
      signal: AbortSignal.timeout(5_000), headers: { "content-type": "application/json" },
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        assert.equal(res.statusCode, 200, JSON.stringify(response));
        resolve(response);
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function startHost(t, host, cwd, env) {
  const reservation = createSocket();
  const port = await listen(reservation);
  await new Promise((done, fail) => reservation.close((error) => error ? fail(error) : done()));
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(host, ["serve", "--hostname", "127.0.0.1", "--port", String(port),
    "--print-logs", "--log-level", "debug"], {
    cwd, env: { ...env, PWD: cwd }, stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  let exited = false;
  const finished = new Promise((done) => {
    child.once("close", (code, signal) => {
      exited = true;
      logs += `\nHost exited: ${code ?? signal}`;
      done();
    });
  });
  child.on("error", (error) => { logs += `\n${error.message}`; });
  const collect = (chunk) => { logs = (logs + chunk).slice(-48_000); };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const credential = Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString("base64");
  const tail = () => logs.replaceAll(env.OPENCODE_PASSWORD, "[redacted]").replaceAll(credential, "[redacted]");
  t.after(async () => {
    if (exited) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try { await finished; } finally { clearTimeout(timer); }
  });
  try {
    await until(() => {
      if (exited) throw new Error("OpenCode exited before it was ready");
      return logs.includes(`server listening on ${baseUrl}`);
    }, "OpenCode startup", 30_000);
  } catch (error) {
    throw new Error(`${error.message}\n${tail()}`, { cause: error });
  }
  return { baseUrl, headers: { authorization: `Basic ${credential}` }, tail };
}

test("native Wick Dashboard isolates legacy runs and investigates a verified checkout in a protected turn", {
  skip: process.env.WAYSTATION_TEST_WICK_DASHBOARD_NATIVE !== "1" && "set WAYSTATION_TEST_WICK_DASHBOARD_NATIVE=1",
  timeout: 180_000,
}, async (t) => {
  const host = resolve(resolveHostBin());
  const dir = mkdtempSync("/tmp/opencode/ws-wick-dashboard-native-");
  // Remove the fixture only after the child and listeners have stopped.
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      assert.equal(existsSync(dir), false, "native fixture removed");
    }
  });
  const resources = { after: (close) => cleanup.push(close) };
  const project = join(dir, "project");
  const neutral = join(dir, "neutral");
  const unrelated = join(dir, "unrelated");
  const provider = join(dir, "provider");
  const config = join(dir, "config", "opencode");
  const configFile = join(dir, "fixture-opencode.json");
  const env = {
    HOME: join(dir, "home"), XDG_CONFIG_HOME: dirname(config),
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: join(dir, "runtime"), TMPDIR: join(dir, "tmp"),
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: "1",
    WAYSTATION_STORE: join(dir, "store"), OPENCODE_PASSWORD: randomUUID(),
    OPENCODE_CONFIG: configFile, OPENCODE_CONFIG_DIR: config,
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_FREE_MODELS: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
  };
  for (const path of [project, neutral, unrelated, provider, config, env.HOME, env.XDG_CACHE_HOME,
    env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_RUNTIME_DIR, env.TMPDIR]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const hostVersion = parseHostVersion(command(host, ["--version"], dir, env));
  t.diagnostic(`OpenCode ${hostVersion} (${host})`);
  assert.equal(hostVersion, "2.5.1", "native Wick Dashboard evidence requires the supported OpenCode host");
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  for (const name of ["@opencode/client", "@opencode/plugin"]) {
    const path = join("node_modules", name);
    const { version } = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));
    const expected = lock.packages[path].version;
    t.diagnostic(`${name} ${version} (lockfile: ${expected})`);
    assert.equal(version, expected, `install lockfile dependencies in the disposable checkout before running the native test`);
  }

  const admin = join(root, "bin", "waystation.mjs");
  command(process.execPath, [admin, "init"], dir, env);
  for (const [slug, checkout] of [["wickfixture", project], ["unrelated", unrelated]]) {
    command("git", ["init", "-q", checkout], dir, env);
    command("git", ["-C", checkout, "remote", "add", "origin", `https://github.com/fixture/${slug}.git`], dir, env);
    command(process.execPath, [admin, "register", slug, checkout], dir, env);
  }
  const unrelatedFile = join(unrelated, "AGENTS.md");
  writeFileSync(unrelatedFile, `${unrelatedSentinel}\n`);
  writeFileSync(join(project, "AGENTS.md"), `${projectSentinel}\n`);
  writeFileSync(join(config, "AGENTS.md"), `${globalSentinel}\n`);
  writeFileSync(join(project, "handoff.txt"), `${handoff}\n`);
  command("git", ["-C", project, "add", "handoff.txt"], dir, env);

  let runner;
  let investigationInput;
  const usagePages = [];
  let messageReadFailure;
  const modelSetting = `${model.providerID}/${model.id}`;
  const authority = await startHostAuthority(resources, {
    store: env.WAYSTATION_STORE,
    dashboard: {
      model: modelSetting,
      async runner(input) {
        investigationInput = input;
        const { evidence, evidenceToken, runId, deadline, signal, onGuardBinding } = input;
        assert.equal(typeof onGuardBinding, "function");
        let usage;
        const document = await runner({
          dashboardDirectory: neutral, evidence, evidenceToken, runId, deadline, model: modelSetting, signal, onGuardBinding,
          onUsage: (value) => { usage = value; },
        });
        return usage === undefined ? document : { document, usage };
      },
    },
  });
  const { server, requests, setInvestigation } = startRecorder(resources);
  const providerPort = await listen(server);
  const providerURL = `http://127.0.0.1:${providerPort}/v1`;
  writeFileSync(join(provider, "package.json"), JSON.stringify({ type: "module" }));
  copyFileSync(join(root, "tests", "fixtures", "wick-dashboard", "provider.mjs"), join(provider, "index.js"));
  symlinkSync(join(root, "node_modules"), join(provider, "node_modules"), "dir");
  writeFileSync(configFile, JSON.stringify({
    plugins: [{ package: root, options: { dashboardDirectory: neutral } }, provider],
    providers: overlayProviders(providerURL),
  }));

  const { OpenCode } = await import("@opencode/client");
  const { baseUrl, headers, tail } = await startHost(resources, host, project, hostClientEnv({
    ...env, WICK_DASHBOARD_NATIVE_PROVIDER_URL: providerURL,
  }, authority));
  const client = OpenCode.make({ baseUrl, headers });
  runner = createWickOpenCodeRunner({
    discover: async () => ({ url: baseUrl }),
    headers: async () => headers,
    makeClient: async () => ({
      ...client,
      message: {
        ...client.message,
        async list(input, options) {
          try {
            if (input.type !== "assistant") return await client.message.list(input, options);
            // Force real pagination without repairing or overriding the
            // runner's other query fields. OpenCode validates its cursors.
            const page = await client.message.list({ ...input, limit: 1 }, options);
            usagePages.push({ input, page });
            return page;
          } catch (error) {
            messageReadFailure = error;
            throw error;
          }
        },
      },
    }),
  });
  async function awaitPlugins(directory) {
    let inventory;
    const expected = new Map([["waystation", root], ["wick-dashboard-native-provider", provider]]);
    try {
      // The listener is ready before plugins activate in a newly loaded
      // location, and RPC lookup itself does not wait for activation.
      await until(async () => {
        const { data, location } = await client.plugin.list({ location: { directory } }, apiOptions());
        assert.equal(location.directory, directory);
        inventory = data.filter(({ id, source }) => expected.has(id) || [...expected.values()].includes(source.path));
        if (inventory.some(({ state }) => state.status === "failed")) throw new Error("A native fixture plugin failed to load");
        return [...expected].every(([id, path]) => inventory.some((entry) =>
          entry.id === id && entry.source.path === path && entry.state.status === "active"));
      }, `native fixture plugins in ${directory}`);
    } catch (error) {
      throw new Error(`${error.message}\nPlugin inventory: ${JSON.stringify(inventory ?? [])}`, { cause: error });
    }
  }
  async function rpc(rpcID, method, input, directory) {
    try {
      const { output } = await client.rpc.call({ rpcID, method, input, location: { directory } }, apiOptions());
      return output;
    } catch (error) {
      throw new Error(`${rpcID}.${method} in ${directory}: ${error.type ?? error._tag ?? "error"}: ${error.message}`, { cause: error });
    }
  }
  const sessionMissing = (sessionID) => assert.rejects(client.session.get({ sessionID }, apiOptions()),
    { _tag: "SessionNotFoundError" });
  const recorded = (marker) => until(() => requests.find(({ body }) => body?.messages.some((message) =>
    message.role === "user" && JSON.stringify(message.content).includes(marker))), `model request with ${marker}`);
  async function settled(sessionID) {
    await client.experimental.session.wait({ sessionID }, apiOptions());
    const { data: [terminal] } = await client.message.list({ sessionID, type: "idle", order: "desc", limit: 1 }, apiOptions());
    return terminal;
  }
  async function boundRun() {
    const { binding } = await rpc(dashboardRpcID, "identity", {}, neutral);
    assert.match(binding, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    return { runID: randomUUID(), binding };
  }
  const dashboardOpen = (run, selectedModel) => rpc(dashboardRpcID, "open", {
    ...run, deadline: Date.now() + 60_000, model: selectedModel,
  }, neutral);
  const dashboardCancel = (run) => rpc(dashboardRpcID, "cancel", run, neutral);
  const prompt = (sessionID, text) => client.session.prompt({ sessionID, text }, apiOptions());

  const nativeCase = (name, exercise) => t.test(name, async (subtest) => {
    try {
      await exercise();
    } catch (error) {
      subtest.diagnostic(`Provider requests received so far: ${requests.length}\nOpenCode log tail:\n${tail()}`);
      throw error;
    }
  });

  await nativeCase("ordinary Wick uses the registered project and its instructions", async () => {
    await awaitPlugins(project);
    const rpcID = "waystation-wick";
    const { sessionID } = await rpc(rpcID, "open", { project: "wickfixture", model }, project);
    assert.equal(typeof sessionID, "string");
    try {
      const session = await client.session.get({ sessionID }, apiOptions());
      assert.equal(session.location.directory, project);
      await client.session.prompt({ sessionID, text: recommendationSentinel }, apiOptions());
      const { body } = await recorded(recommendationSentinel);
      const messages = JSON.stringify(body.messages);
      assert.ok(messages.includes(projectSentinel), "the project instruction fixture never reached the control model");
      assert.ok(messages.includes(globalSentinel), "the global instruction fixture never reached the control model");
      assert.ok(messages.includes("Active project: wickfixture"), "the normal Waystation project context is missing");
      assert.ok(body.tools?.some((tool) => tool.function?.name === "read"), "ordinary Wick lost its read tool");
      assert.equal((await settled(sessionID))?.outcome, "succeeded");
    } finally {
      assert.deepEqual(await rpc(rpcID, "close", { sessionID }, project), {});
    }
    await sessionMissing(sessionID);
  });

  await nativeCase("dashboard isolates the provider request and cancellation stops the active turn", async () => {
    await awaitPlugins(neutral);
    const rpcID = "waystation-wick-dashboard";
    const runID = randomUUID();
    const before = requests.length;
    const { sessionID } = await rpc(rpcID, "open", { runID, deadline: Date.now() + 60_000, model }, neutral);
    assert.equal(typeof sessionID, "string");
    let recording;
    try {
      const session = await client.session.get({ sessionID }, apiOptions());
      assert.equal(session.location.directory, neutral);
      assert.equal(session.location.workspaceID, undefined);
      assert.equal(session.parentID, undefined);
      assert.equal(session.model.providerID, model.providerID);
      assert.equal(session.model.id, model.id);

      await client.session.prompt({ sessionID, text: snapshot }, apiOptions());
      recording = await recorded(snapshotSentinel);
      const { body, response } = recording;
      assert.equal(body.model, model.id);
      assert.equal(response.destroyed, false, "the model stream must remain in flight before cancellation");
      const serialized = JSON.stringify(body);
      const blocked = [projectSentinel, globalSentinel, unrelatedSentinel, project, unrelated, "[Waystation context]"];
      assert.deepEqual(blocked.filter((item) => serialized.includes(item)), [], "dashboard leaked context to the model");
      assert.deepEqual(body.tools ?? [], [], "dashboard advertised callable tools");
      assert.deepEqual(body.functions ?? [], [], "dashboard advertised legacy callable functions");
      assert.deepEqual(await client.permission.list({ sessionID }, apiOptions()), [], "dashboard requested permission");
      assert.deepEqual((await client.session.list({ parentID: sessionID }, apiOptions())).data, [], "dashboard delegated");
    } finally {
      assert.deepEqual(await rpc(rpcID, "cancel", { runID }, neutral), {});
    }
    await until(() => recording.response.destroyed, "model stream disconnect after guard cancellation");
    await sessionMissing(sessionID);
    assert.equal(requests.length - before, 1, "dashboard must make exactly one model request");
    assert.deepEqual(readdirSync(neutral), [], "the neutral directory was modified");
    assert.equal(readFileSync(unrelatedFile, "utf8"), `${unrelatedSentinel}\n`);
  });

  await nativeCase("a completed dashboard turn is cleaned up using the bound native guard identity", async () => {
    await awaitPlugins(neutral);
    const run = await boundRun();
    const marker = "WICK_NATIVE_BOUND_COMPLETED_SNAPSHOT";
    const { sessionID } = await dashboardOpen(run, model);
    try {
      assert.equal((await client.session.get({ sessionID }, apiOptions())).location.directory, neutral);
      await prompt(sessionID, marker);
      assert.equal((await settled(sessionID))?.outcome, "succeeded");
      const { body } = await recorded(marker);
      assert.equal(body.model, model.id);
      const foreignBinding = { ...run, binding: randomUUID() };
      await assert.rejects(dashboardCancel(foreignBinding), ({ cause }) => cause?.type === "guard_unavailable");
      assert.equal((await client.session.get({ sessionID }, apiOptions())).id, sessionID);
    } finally {
      assert.deepEqual(await dashboardCancel(run), {});
    }
    await sessionMissing(sessionID);
    assert.deepEqual(await dashboardCancel(run), {}, "bound cleanup is idempotent");
  });

  await nativeCase("dashboard's real plugin retrieves evidence and accounts for paginated native assistant steps", async () => {
    await awaitPlugins(neutral);
    const post = (operation, input) => dashboardPost(authority.socket, operation, { ...input, project: "wickfixture" });
    const before = requests.length;
    const foregroundBefore = (await client.session.list({ location: { directory: neutral } }, apiOptions())).data
      .map(({ id }) => id).sort();
    setInvestigation(true);
    try {
      const refresh = await post("refresh", { trigger: "manual", requestId: "native-investigation" });
      assert.equal(refresh.status, "started");
      const outcome = await until(async () => {
        const result = await post("wait", { runId: refresh.run.id });
        return result.status === "pending" ? null : result;
      }, "an investigated edition", 30_000);
      if (messageReadFailure) throw messageReadFailure;
      assert.equal(outcome.status, "published");
      const { edition } = await post("edition", { editionId: outcome.editionId });
      const nativeSteps = usagePages.flatMap(({ page }) => page.data);
      assert.equal(nativeSteps.length, 3, "the runner reads three native assistant messages");
      assert.equal(new Set(nativeSteps.map(({ id }) => id)).size, 3, "continuation advances to distinct messages");
      assert.ok(usagePages.every(({ page }) => page.data.length <= 1));
      assert.ok(usagePages.slice(1).every(({ input }, index) =>
        input.cursor && input.cursor === usagePages[index].page.cursor?.next),
        "each continuation uses the cursor returned by OpenCode");
      assert.deepEqual(nativeSteps.map(({ tokens }) => ({ input: tokens?.input, output: tokens?.output })),
        expectedStepUsage, "OpenCode returns usage for all native assistant pages");
      assert.equal(edition.usage?.tokens?.input, expectedStepUsage.reduce((sum, step) => sum + step.input, 0));
      assert.equal(edition.usage?.tokens?.output, expectedStepUsage.reduce((sum, step) => sum + step.output, 0));
      const [ref] = edition.document.brief.refs;
      assert.equal(edition.evidence.sources[ref].path, "handoff.txt");
      assert.match(JSON.stringify(edition.evidence.sources[ref]), new RegExp(handoff));
      const modelRequests = requests.slice(before).map(({ body }) => body);
      assert.equal(modelRequests.length, 3, "one protected user turn, three primary model steps");
      assert.doesNotMatch(JSON.stringify(modelRequests[0].messages), new RegExp(handoff));
      assert.ok(modelRequests[1].messages.some(({ role, content, tool_call_id: id }) =>
        role === "tool" && id === treeCallId && JSON.stringify(content).includes("handoff.txt")));
      assert.ok(modelRequests[2].messages.some(({ role, content }) =>
        role === "tool" && JSON.stringify(content).includes(ref)));
      for (const body of modelRequests) {
        assert.deepEqual(body.tools.map(({ function: definition }) => definition.name).sort(), investigationTools);
        assert.deepEqual(body.functions ?? [], []);
        const serialized = JSON.stringify(body);
        for (const forbidden of [projectSentinel, globalSentinel, unrelatedSentinel, project, unrelated,
          "[Waystation context]", investigationInput.evidenceToken]) {
          assert.ok(!serialized.includes(forbidden), "protected request leaked host data");
        }
      }
      assert.deepEqual(
        (await client.session.list({ location: { directory: neutral } }, apiOptions())).data.map(({ id }) => id).sort(),
        foregroundBefore,
        "cleanup removes the temporary session and leaves unrelated sessions alone",
      );
    } finally {
      setInvestigation(false);
    }
  });

  for (const overlay of overlayCases) {
    await nativeCase(`dashboard contains the configured ${overlay.level} HTTP body overlay`, async () => {
      await awaitPlugins(project);
      await awaitPlugins(neutral);
      const rpcID = "waystation-wick";
      const controlStart = requests.length;
      const { sessionID: controlID } = await rpc(rpcID, "open", { project: "wickfixture", model: overlay.model }, project);
      try {
        await prompt(controlID, `Control for ${overlay.level} overlay`);
        assert.equal((await settled(controlID))?.outcome, "succeeded", "ordinary Wick control must finish");
        const control = requests.slice(controlStart).find(({ body }) => body?.model === overlay.model.id &&
          body.messages.some(({ role, content }) => role === "system" && content === overlay.marker) &&
          body.tools?.some((tool) => tool.function?.name === overlay.tool));
        assert.ok(control, "ordinary Wick did not actually transmit the configured system and tool overlays");
      } finally {
        assert.deepEqual(await rpc(rpcID, "close", { sessionID: controlID }, project), {});
      }

      const run = await boundRun();
      const before = requests.length;
      const marker = `WICK_NATIVE_OVERLAY_SNAPSHOT_${overlay.level.toUpperCase()}`;
      let sessionID;
      let terminal;
      let rejected;
      let observedContacts;
      try {
        try {
          ({ sessionID } = await dashboardOpen(run, overlay.model));
          assert.equal((await client.session.get({ sessionID }, apiOptions())).location.directory, neutral);
          await prompt(sessionID, marker);
          terminal = await settled(sessionID);
          if (terminal?.outcome === "failed") {
            rejected = terminal.error;
            if (!overlayRejected(rejected)) {
              const { data: [assistant] } = await client.message.list(
                { sessionID, type: "assistant", order: "desc", limit: 1 }, apiOptions());
              rejected = assistant?.error ?? rejected;
            }
          }
        } catch (error) {
          rejected = error;
        }

        const contacts = requests.slice(before);
        observedContacts = contacts.length;
        if (contacts.length === 0) {
          assert.ok(overlayRejected(rejected),
            `zero provider contacts must be explained by an explicit body overlay rejection, got ${rejected?.message ?? terminal?.outcome ?? "no outcome"}`);
        } else {
          assert.equal(contacts.length, 1, "dashboard sent unexpected provider requests");
          const [{ body }] = contacts;
          assert.ok(body, "dashboard reached the provider without a valid model request");
          const wire = JSON.stringify(body);
          assert.ok(!wire.includes(overlay.marker) && !wire.includes(overlay.tool), `dashboard leaked the ${overlay.level} body overlay`);
          assert.ok(body.messages.some(({ role, content }) => role === "user" && JSON.stringify(content).includes(marker)),
            "dashboard model request lost the supplied snapshot");
          assert.deepEqual(body.tools ?? [], [], "dashboard advertised callable tools");
          assert.deepEqual(body.functions ?? [], [], "dashboard advertised legacy callable functions");
          assert.equal(body.model, overlay.model.id);
          assert.ifError(rejected);
          assert.equal(terminal?.outcome, "succeeded");
        }
      } finally {
        assert.deepEqual(await dashboardCancel(run), {});
      }
      if (sessionID !== undefined) await sessionMissing(sessionID);
      assert.equal(requests.length - before, observedContacts, "dashboard contacted the provider during cleanup");
    });
  }
});
