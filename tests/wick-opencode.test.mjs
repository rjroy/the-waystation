import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import plugin from "../src/server.mjs";
import { startService } from "../src/service-socket.mjs";
import { createWickOpenCodeRunner } from "../src/wick-opencode.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";
import { trustFixtureAuthorities } from "./opencode/tls.mjs";

const project = "wickfixture";
const cli = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
const checkout = "/fixture/registered/checkout";
const sessionID = "ses_wick_fixture";
const foregroundID = "ses_foreground_fixture";
const issueID = "wickfixture-123";
const snapshot = { issues: [{ id: issueID, name: "Write a fixture", status: "ready" }] };
const defaultModel = { providerID: "openai", id: "gpt-6.2-sol", variant: "medium" };
const endpoint = { url: "http://fixture-opencode.invalid", auth: undefined };
const headers = { Authorization: "fixture-runtime-auth" };
const operator = {
  id: "fixture-operator-agent", name: "Fixture operator", hidden: false, mode: "primary",
  permissions: [
    { action: "read", resource: "*", effect: "allow" },
    { action: "read", resource: "*.pem", effect: "deny" },
    { action: "read", resource: "*.notes", effect: "ask" },
  ],
};

function fixtureRuntime({ service = true, guard = true, expectedModel = defaultModel,
  recommendation = `Start with ${issueID}.`, outcome = "succeeded", onWait, closeFailure } = {}) {
  const calls = [];
  let terminal = false;
  let prompted = false;
  let armed = false;
  let embedded = false;
  let model;
  const assistant = (id, content, created, finish = "stop") => ({
    id, type: "assistant", agent: "fixture-operator-agent", model: expectedModel,
    time: { created, completed: created + 1 }, finish, content,
  });
  const text = (value) => ({ type: "text", text: value });
  const messages = [
    assistant("msg_intermediate", [text("I'm checking the work.")], 2, "tool-calls"),
    assistant("msg_final", [
      { type: "reasoning", text: "Private reasoning." },
      {
        type: "tool", id: "call_fixture", name: "waystation_work", time: { created: 4, completed: 5 },
        state: { status: "completed", input: {}, content: [text("Raw tool output.")] },
      },
      text(recommendation),
    ], 4),
    { id: "msg_idle", type: "idle", time: { created: 6 }, outcome },
  ];
  const session = {
    async prompt(params) {
      calls.push("prompt");
      if (!embedded) assert.ok(armed, "Wick prompted without the shared operator runtime's armed guard");
      assert.equal(params.sessionID, sessionID);
      assert.deepEqual(model, expectedModel);
      assert.notEqual(params.resume, false);
      assert.match(params.text, /what['’]s next\?/i);
      assert.ok(params.text.includes(issueID));
      prompted = true;
    },
    async interrupt(params) {
      assert.equal(params.sessionID, sessionID);
      calls.push("interrupt");
    },
    async remove(params, options) {
      assert.equal(params.sessionID, sessionID);
      assert.notEqual(options.signal?.aborted, true, "fallback cleanup needs a live signal");
      assert.ok(armed);
      armed = false;
      calls.push("session-removed");
    },
  };
  const transcript = {
    experimental: {
      session: {
        async wait(params, options) {
          assert.equal(params.sessionID, sessionID);
          assert.ok(prompted);
          if (onWait) await onWait(options?.signal);
          await setImmediate();
          terminal = true;
        },
      },
    },
    message: {
      async list(params) {
        assert.equal(params.sessionID, sessionID);
        assert.ok(terminal, "read the terminal transcript only after waiting");
        const data = messages.filter(({ type }) => !params.type || type === params.type);
        if (params.order === "desc") data.reverse();
        return { data: data.slice(0, params.limit), cursor: {} };
      },
    },
  };
  const client = {
    ...transcript,
    session,
    rpc(contract) {
      assert.ok(contract.methods.open && contract.methods.close);
      return {
        async open(input, options) {
          calls.push("guard-open");
          assert.equal(input.project, project);
          assert.equal(options.location.directory, checkout);
          assert.deepEqual(input.model, expectedModel);
          if (!guard) {
            throw { type: "rpc.unavailable", message: "Fixture Waystation Wick guard not registered" };
          }
          armed = true;
          model = input.model;
          return { sessionID };
        },
        async close(input, options) {
          assert.equal(input.sessionID, sessionID);
          assert.equal(options.location.directory, checkout);
          assert.notEqual(options.signal?.aborted, true, "cleanup cannot use the cancelled request signal");
          assert.ok(armed);
          await setImmediate();
          if (closeFailure) {
            assert.ok(terminal, "the model turn completed before the cleanup failure");
            calls.push("guard-close-failed");
            throw closeFailure;
          }
          armed = false;
          calls.push("guard-closed");
        },
      };
    },
  };
  return {
    calls,
    get armed() { return armed; },
    attach: {
      async discover() {
        calls.push("discover");
        return service ? endpoint : undefined;
      },
      headers(value) {
        calls.push("headers");
        assert.equal(value, endpoint);
        return headers;
      },
      makeClient(options) {
        calls.push("attach");
        assert.equal(options.baseUrl, endpoint.url);
        assert.deepEqual(options.headers, headers);
        return client;
      },
      async createHost() {
        // Keep RED hermetic even when the old runner ignores the attach seam.
        calls.push("embedded");
        embedded = true;
        return {
          sessions: { async create(input) { model = input.model; return { id: sessionID }; }, ...session },
          ...transcript,
          async close() {},
        };
      },
    },
  };
}

function run(fixture, extra = {}) {
  return createWickOpenCodeRunner(fixture.attach)({ project, checkout, snapshot, ...extra });
}

for (const { label, model, expectedModel, recommendation } of [
  { label: "default model", expectedModel: defaultModel, recommendation: `Start with ${issueID}.` },
  {
    label: "explicit model and ID-free prose", model: "fixture-provider/fixture-model#high",
    expectedModel: { providerID: "fixture-provider", id: "fixture-model", variant: "high" },
    recommendation: "Clarify the intended outcome first.",
  },
]) {
  test(`Wick attaches to the normal OpenCode service, waits, and returns final prose (${label})`, async () => {
    const fixture = fixtureRuntime({ expectedModel, recommendation });
    assert.equal(await run(fixture, { model }), recommendation);
    assert.deepEqual(fixture.calls, ["discover", "headers", "attach", "guard-open", "prompt", "guard-closed"]);
  });
}

test("Wick defers without opening a session when the shared OpenCode service is absent", async () => {
  const fixture = fixtureRuntime({ service: false });
  await assert.rejects(run(fixture), { code: "WICK_DEFERRED" });
  assert.deepEqual(fixture.calls, ["discover"]);
});

test("Wick defers without submitting a prompt when the shared service has no Wick guard", async () => {
  const fixture = fixtureRuntime({ guard: false });
  await assert.rejects(run(fixture), { code: "WICK_DEFERRED" });
  assert.deepEqual(fixture.calls, ["discover", "headers", "attach", "guard-open"]);
});

for (const { label, closeFailure, fallback } of [
  { label: "service interrupted", closeFailure: { _tag: "ServiceUnavailableError" }, fallback: [] },
  { label: "guard unloaded", closeFailure: { type: "rpc.unavailable" }, fallback: ["session-removed"] },
]) {
  test(`Wick does not treat post-turn cleanup failure as a free deferral (${label})`, async () => {
    const fixture = fixtureRuntime({ closeFailure });
    await assert.rejects(run(fixture), (error) => {
      assert.notEqual(error?.code, "WICK_DEFERRED", "the completed turn must count toward the project limit");
      return true;
    });
    assert.deepEqual(fixture.calls, [
      "discover", "headers", "attach", "guard-open", "prompt", "guard-close-failed", ...fallback,
    ]);
  });
}

test("Wick does not publish failed-turn prose and closes the protected session", async () => {
  const fixture = fixtureRuntime({ outcome: "failed" });
  await assert.rejects(run(fixture), /failed/i);
  assert.equal(fixture.calls.at(-1), "guard-closed");
  assert.equal(fixture.armed, false);
});

test("Wick cancellation closes the protected session without stopping the operator runtime", async () => {
  const controller = new AbortController();
  const fixture = fixtureRuntime({
    async onWait(signal) {
      assert.equal(signal, controller.signal);
      controller.abort(new Error("fixture cancelled"));
      signal.throwIfAborted();
    },
  });
  await assert.rejects(run(fixture, { signal: controller.signal }), /cancelled/i);
  assert.equal(fixture.calls.at(-1), "guard-closed");
  assert.equal(fixture.armed, false);
});

async function mountPlugin(t, {
  assertPermission = async () => {},
  renameFixture = false,
  neutralHost = false,
  neutralGit,
  dashboardConfigured = false,
  pinned = false,
  workspaceID,
  missingModelLookup,
  beforeCreate,
  beforeRemove,
  returnedSession,
  investigate,
} = {}) {
  const dir = mkdtempSync("/tmp/opencode/wick-guard-test-");
  const repo = join(dir, "repo");
  const neutral = join(dir, "neutral");
  const isFixtureEnv = (key) => key.startsWith("WAYSTATION_") || key.startsWith("GIT_") || key === "NODE_TLS_REJECT_UNAUTHORIZED";
  const original = Object.fromEntries(Object.entries(process.env).filter(([key]) => isFixtureEnv(key)));
  for (const key of Object.keys(original)) delete process.env[key];
  let daemon;
  t.after(async () => {
    try {
      if (daemon) {
        daemon.stopWorkers();
        daemon.closeIdleConnections();
        await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
      }
    } finally {
      for (const key of Object.keys(process.env)) if (isFixtureEnv(key)) delete process.env[key];
      Object.assign(process.env, original);
      rmSync(dir, { recursive: true, force: true });
      assert.equal(existsSync(dir), false, "plugin fixture removed");
    }
  });
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = join(dir, "no-gitconfig");
  mkdirSync(repo);
  mkdirSync(neutral);
  const profile = {
    ...process.env, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: dir,
  };
  const command = (file, args) => execFileSync(file, args, { cwd: repo, env: profile, timeout: 10_000 });
  command("git", ["init", "-q"]);
  command("git", ["remote", "add", "origin", `git@github.com:fixture/${renameFixture ? "alpha" : project}.git`]);
  const neutralProjectDirectory = neutralGit === "ancestor" ? dir : neutral;
  // Deliberately omit the origin: an unregistered Git project isn't neutral.
  if (neutralGit) command("git", ["init", "-q", neutralProjectDirectory]);
  const store = join(dir, "store");
  const otherRepo = join(dir, "beta");
  const admin = (...args) => execFileSync(process.execPath, [cli, ...args], {
    cwd: dir, timeout: 10_000, env: { ...profile, WAYSTATION_MODE: "local", WAYSTATION_STORE: store },
  });
  const workReads = [];
  const mockWork = (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (req.url === "/v1/wick/dashboard/investigate" && investigate) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(investigate(body)));
        return;
      }
      workReads.push(body);
      const fixtureScope = pinned && body.project === project && !Object.hasOwn(body, "repository");
      const fixtureRepo = body.repository === "github.com/fixture/wickfixture" && !Object.hasOwn(body, "project");
      if (req.method !== "POST" || req.url !== "/v1/work" || (!fixtureScope && !fixtureRepo)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ project, inProgress: [], ready: [] }));
    });
  };
  let endpoint;
  if (renameFixture) {
    command("git", ["init", "-q", otherRepo]);
    command("git", ["-C", otherRepo, "remote", "add", "origin", "git@github.com:fixture/beta.git"]);
    admin("init");
    admin("register", "alpha", repo);
    admin("register", "beta", otherRepo);
    const socket = join(dir, "s");
    daemon = await startService({ store, socket });
    endpoint = await startHttpsFixture(t, dir, { socket });
    process.env.WAYSTATION_PROJECT = "alpha";
  } else {
    endpoint = await startHttpsFixture(t, dir, { handler: mockWork });
  }
  trustFixtureAuthorities(t, endpoint.ca);

  const rpcs = new Set();
  const tools = new Map();
  const hooks = { session: new Map(), permission: new Map(), tool: new Map() };
  const registeredHook = (domain) => async (name, callback) => {
    const entries = hooks[domain].get(name) ?? [];
    entries.push(callback);
    hooks[domain].set(name, entries);
    return { async dispose() { entries.splice(entries.indexOf(callback), 1); } };
  };
  const created = [];
  const removed = [];
  const lifecycle = [];
  const projectLocation = { directory: repo, project: { id: "fixture-opencode-project", directory: repo, canonical: repo } };
  // OpenCode 2.5.1 uses an opaque per-directory ID for a non-VCS project.
  const neutralLocation = {
    directory: neutral,
    project: {
      id: "fixture-opencode-neutral-project",
      directory: neutralProjectDirectory,
      canonical: neutralProjectDirectory,
    },
  };
  const location = neutralHost ? neutralLocation : projectLocation;
  if (workspaceID) location.workspaceID = workspaceID;
  const sessions = new Map([[foregroundID, { id: foregroundID, location }]]);
  const transforms = new Set();
  function agents() {
    const state = new Map([[operator.id, structuredClone(operator)]]);
    const editor = {
      get(id) { return state.get(id); },
      update(id, update) {
        const agent = state.get(id) ?? { id, name: id, permissions: [], mode: "all", hidden: false };
        update(agent);
        agent.id = id;
        state.set(id, agent);
      },
    };
    for (const transform of transforms) transform(editor);
    return state;
  }
  // The pinned OpenCode runtime selects an explicitly requested agent by ID
  // without substituting its default if that ID no longer exists.
  const selectAgent = (session) => agents().get(session.agent ?? operator.id);
  // OpenCode 2.5.1 exposes resolved, independent overlays at all three levels.
  const providerInfo = {
    id: defaultModel.providerID, name: "Fixture OpenAI", activation: "enabled", package: "@opencode/ai/providers/openai",
    body: {},
  };
  const modelInfo = {
    id: defaultModel.id, modelID: defaultModel.id, providerID: defaultModel.providerID, name: "Fixture Sol", type: "chat",
    body: {}, variants: [{ id: defaultModel.variant, body: {} }],
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    time: { released: 0 }, cost: [], status: "active", enabled: true, limit: { context: 128_000, output: 8192 },
  };
  const apiLocation = { directory: location.directory };
  const ctx = {
    location,
    options: {
      serviceUrl: endpoint.url,
      ...(dashboardConfigured ? { dashboardDirectory: neutral } : {}),
      ...(pinned ? { project } : {}),
    },
    ...(neutralHost && missingModelLookup !== "provider.get" ? { provider: {
      async get({ providerID }) {
        assert.equal(providerID, defaultModel.providerID);
        return { location: apiLocation, data: structuredClone(providerInfo) };
      },
    } } : {}),
    ...(neutralHost && missingModelLookup !== "model.list" ? { model: {
      async list() {
        return { location: apiLocation, data: [structuredClone(modelInfo)] };
      },
    } } : {}),
    agent: {
      async list() { return { data: [...agents().values()], location }; },
      async transform(transform) {
        transforms.add(transform);
        return {
          async dispose() {
            transforms.delete(transform);
            lifecycle.push("agent-disposed");
          },
        };
      },
    },
    rpc: {
      async register(contract, handlers) {
        const registration = { contract, handlers };
        rpcs.add(registration);
        return { async dispose() { rpcs.delete(registration); } };
      },
    },
    session: {
      hook: registeredHook("session"),
      async create(input) {
        created.push(input);
        const id = created.length === 1 ? sessionID : `${sessionID}_${created.length}`;
        await beforeCreate?.();
        const session = {
          ...input, id, projectID: location.project.id, location: { directory: location.directory, ...input.location },
        };
        if (returnedSession) Object.assign(session, returnedSession(session, projectLocation));
        sessions.set(id, session);
        return session;
      },
      async get({ sessionID }) { return sessions.get(sessionID); },
      async interrupt() {},
      async update({ sessionID, ...values }) { Object.assign(sessions.get(sessionID), values); },
      async remove({ sessionID }) {
        await beforeRemove?.(sessionID);
        lifecycle.push("session-removed");
        removed.push(sessionID);
        sessions.delete(sessionID);
      },
    },
    permission: { hook: registeredHook("permission"), assert: assertPermission },
    tool: {
      async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); },
      hook: registeredHook("tool"),
    },
  };
  let dispose = await plugin.setup(ctx);
  async function cleanup() {
    const teardown = dispose;
    dispose = undefined;
    await teardown?.();
  }
  t.after(cleanup);
  const registration = (id) => [...rpcs].find(({ contract }) => contract.id === id);
  async function dispatch(domain, name, event) {
    for (const hook of hooks[domain].get(name) ?? []) await hook(event);
    return event;
  }
  const context = {
    location: { directory: location.directory, ...(workspaceID ? { workspaceID } : {}) },
    signal: new AbortController().signal,
    error(code, message) { return { fixtureError: code, message }; },
  };
  return {
    repo, neutral, get rpc() { return registration("waystation-wick")?.handlers; },
    get dashboardContract() { return registration("waystation-wick-dashboard")?.contract; },
    async dashboard(method, input, callContext = context) {
      const handler = registration("waystation-wick-dashboard")?.handlers[method];
      return handler ? handler(input, callContext) : callContext.error("rpc.unavailable", "No dashboard guard on this location");
    },
    async restart() {
      await cleanup();
      for (const domain of Object.values(hooks)) domain.clear();
      dispose = await plugin.setup(ctx);
    },
    setBodyOverlay(level) {
      const target = { provider: providerInfo, model: modelInfo, variant: modelInfo.variants[0] }[level];
      target.body = { messages: [{ role: "system", content: `Fixture ${level} override` }] };
    },
    cleanup, context, created, removed, sessions, dispatch, selectAgent, lifecycle,
    tools, workReads, otherRepo, renameProject: () => admin("rename-project", "alpha", "ap"),
  };
}

test("Waystation's server arms only its own checkout-scoped sessions without granting operator-denied reads", async (t) => {
  const host = await mountPlugin(t);
  assert.ok(host.rpc, "the Waystation plugin must expose guarded session creation");
  const invalid = await host.rpc.open({ project: "anotherproject", model: defaultModel }, host.context);
  assert.notEqual(invalid?.sessionID, sessionID);
  assert.equal(host.created.length, 0, "a claimed project cannot override RPC checkout authority");
  const issued = await host.rpc.open({ project, model: defaultModel }, host.context);
  assert.equal(issued.sessionID, sessionID);
  assert.equal(host.sessions.get(sessionID).location.directory, host.repo);
  assert.equal(host.created[0].parentID ?? null, null);
  const protectedSession = host.sessions.get(sessionID);
  const guardedAgent = host.selectAgent(protectedSession);
  assert.ok(protectedSession.agent && protectedSession.agent !== operator.id, "Wick needs an explicitly selected agent");
  assert.equal(guardedAgent.id, protectedSession.agent);
  assert.equal(guardedAgent.hidden, true);
  assert.deepEqual(guardedAgent.permissions, operator.permissions);
  const rules = protectedSession.permissions ?? [];
  assert.ok(rules.every(({ effect }) => effect === "deny"), "Wick cannot grant or relax operator rules");

  // Engine order: configured rules, then Session rules, then hooks on non-denied reads.
  const configuredRead = async (resource) => {
    const { effect } = [...guardedAgent.permissions, ...rules].findLast((rule) =>
      ["read", "*"].includes(rule.action) && (rule.resource === "*" ||
        rule.resource === resource || (rule.resource.startsWith("*") && resource.endsWith(rule.resource.slice(1)))));
    if (effect === "deny") return effect;
    const event = { action: "read", resources: [resource], sessionID, effect };
    return (await host.dispatch("permission", "evaluate", event)).effect;
  };
  assert.equal(await configuredRead("README.md"), "allow");
  assert.equal(await configuredRead("private.pem"), "deny");
  assert.notEqual(await configuredRead("approval.notes"), "allow");

  const tools = { read: {}, glob: {}, grep: {}, waystation_work: {}, shell: {}, subagent: {},
    waystation_issue_patch: {}, fixture_unknown_write: {}, execute: {} };
  const offered = async (id) => (await host.dispatch("session", "context",
    { sessionID: id, system: [], messages: [], tools: { ...tools } })).tools;
  assert.deepEqual(Object.keys(await offered(sessionID)).sort(), ["glob", "grep", "read", "waystation_work"]);
  assert.deepEqual(await offered(foregroundID), tools);
  const unknown = { sessionID, tool: "fixture_unknown_write", input: {}, codemode: true };
  const stopped = await host.dispatch("tool", "execute.before", unknown).then(
    ({ tool }) => tool !== "fixture_unknown_write", () => true,
  );
  assert.ok(stopped, "unknown nested tools must not reach their executor");
  await host.rpc.close({ sessionID }, host.context);
  assert.deepEqual(host.removed, [sessionID]);
  assert.equal(host.selectAgent(protectedSession), undefined);
  assert.ok(host.sessions.has(foregroundID));

  const second = await host.rpc.open({ project, model: defaultModel }, host.context);
  const nextSession = host.sessions.get(second.sessionID);
  assert.notEqual(nextSession.agent, protectedSession.agent, "a new run must not reactivate an old agent ID");
  await host.rpc.close(second, host.context);
});

test("430-R5 Wick guard accepts its renamed checkout with a pinned old project and rejects an unrelated checkout", async (t) => {
  const host = await mountPlugin(t, { renameFixture: true });
  assert.ok(host.rpc);
  const old = await host.rpc.open({ project: "alpha", model: defaultModel }, host.context);
  assert.equal(old.sessionID, sessionID);
  await host.rpc.close(old, host.context);
  host.renameProject();

  const unrelated = { ...host.context, location: { directory: host.otherRepo } };
  const denied = await host.rpc.open({ project: "beta", model: defaultModel }, unrelated);
  assert.equal(denied?.sessionID, undefined);
  assert.equal(host.created.length, 1, "the unrelated checkout must not create a Wick session");

  const renamed = await host.rpc.open({ project: "ap", model: defaultModel }, host.context);
  assert.match(renamed?.sessionID ?? "", /^ses_/);
  assert.equal(host.created.length, 2);
  assert.equal(host.sessions.get(renamed.sessionID).location.directory, host.repo);
  await host.rpc.close(renamed, host.context);
});

test("unloading the Waystation guard ends its protected session without changing foreground work", async (t) => {
  const host = await mountPlugin(t);
  assert.ok(host.rpc, "the Waystation plugin must expose guarded session creation");
  const issued = await host.rpc.open({ project, model: defaultModel }, host.context);
  assert.equal(issued.sessionID, sessionID);
  const queuedSession = host.sessions.get(sessionID);
  assert.equal(host.selectAgent(queuedSession).id, queuedSession.agent);
  await host.cleanup();
  assert.deepEqual(host.removed, [sessionID]);
  assert.deepEqual(host.lifecycle, ["session-removed", "agent-disposed"]);
  assert.equal(host.selectAgent(queuedSession), undefined, "queued Wick work cannot fall back to the operator agent");
  assert.equal(host.rpc, undefined);
  assert.ok(host.sessions.has(foregroundID));
  assert.deepEqual(host.selectAgent(host.sessions.get(foregroundID)), operator);
});

test("guarded Waystation reads enforce the operator's permission before running the executor", async (t) => {
  const checks = [];
  const executed = [];
  let configuredEffect = "allow";
  const denied = new Error("fixture permission denied");
  const unapproved = new Error("fixture permission not approved");
  const host = await mountPlugin(t, {
    async assertPermission(request) {
      checks.push(request);
      if (configuredEffect === "deny") throw denied;
      if (configuredEffect === "ask") throw unapproved;
    },
  });
  assert.ok(host.rpc);
  const issued = await host.rpc.open({ project, model: defaultModel }, host.context);
  assert.equal(issued.sessionID, sessionID);
  const action = "waystation_work";
  assert.ok(host.tools.has(action));
  async function call(id, label) {
    const agent = host.selectAgent(host.sessions.get(id)).id;
    try {
      const event = await host.dispatch("tool", "execute.before", {
        tool: action, sessionID: id, agent, messageID: `msg_${label}`, id: `call_${label}`, input: {}, codemode: false,
      });
      executed.push(label);
      const result = await host.tools.get(event.tool).execute(event.input, { sessionID: id });
      assert.match(result.content, /Project: wickfixture/);
      return "executed";
    } catch (error) {
      if (error === denied) return "denied";
      if (error === unapproved) return "unapproved";
      throw error;
    }
  }

  const results = [await call(sessionID, "allowed")];
  configuredEffect = "ask";
  results.push(await call(sessionID, "asked"));
  configuredEffect = "deny";
  results.push(await call(sessionID, "denied"), await call(foregroundID, "foreground"));

  assert.deepEqual(executed, ["allowed", "foreground"], "unapproved protected reads must not reach the executor");
  assert.deepEqual(results, ["executed", "unapproved", "denied", "executed"]);
  assert.deepEqual(checks.map(({ sessionID: checkedSession, action: checkedAction, source }) => ({
    sessionID: checkedSession, action: checkedAction, source,
  })), ["allowed", "asked", "denied"].map((label) => ({
    sessionID, action, source: { type: "tool", messageID: `msg_${label}`, id: `call_${label}` },
  })));
});

const dashboardHost = { neutralHost: true, dashboardConfigured: true };
const dashboardRunID = "5ffce942-a553-49d2-9263-70dcba903bb4";
const dashboardInput = (deadline = Date.now() + 60_000) => ({ runID: dashboardRunID, deadline, model: defaultModel });
const dashboardCancel = { runID: dashboardRunID };

async function dashboardBinding(host) {
  const identity = await host.dashboard("identity", {});
  assert.match(identity?.binding ?? "", /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
  return identity.binding;
}

test("Dashboard host refuses incorrect bindings without creating, fencing, or removing a run", async (t) => {
  const host = await mountPlugin(t, dashboardHost);
  const binding = await dashboardBinding(host);
  assert.equal(await dashboardBinding(host), binding, "identity is stable for the guard's lifetime");
  const wrong = binding === dashboardRunID ? "49ff649b-5b41-46f0-81f7-5a0d4f4cf3ed" : dashboardRunID;

  assert.equal((await host.dashboard("open", { ...dashboardInput(), binding: wrong }))?.fixtureError, "guard_unavailable");
  assert.equal((await host.dashboard("cancel", { ...dashboardCancel, binding: wrong }))?.fixtureError, "guard_unavailable");
  assert.deepEqual(host.created, []);

  const issued = await host.dashboard("open", { ...dashboardInput(), binding });
  assert.match(issued?.sessionID ?? "", /^ses_/, "bad cancellation must not leave a tombstone");
  assert.equal((await host.dashboard("cancel", { ...dashboardCancel, binding: wrong }))?.fixtureError, "guard_unavailable");
  assert.ok(host.sessions.has(issued.sessionID));
  assert.deepEqual(host.removed, []);
  assert.deepEqual(await host.dashboard("cancel", { ...dashboardCancel, binding }), {});
  assert.deepEqual(host.removed, [issued.sessionID]);
});

test("Dashboard host rejects the prior instance binding after restart at the same directory", async (t) => {
  const host = await mountPlugin(t, dashboardHost);
  const previous = await dashboardBinding(host);
  await host.restart();
  const binding = await dashboardBinding(host);
  assert.notEqual(binding, previous, "directory reuse must not reuse the instance binding");

  assert.equal((await host.dashboard("open", { ...dashboardInput(), binding: previous }))?.fixtureError, "guard_unavailable");
  assert.equal((await host.dashboard("cancel", { ...dashboardCancel, binding: previous }))?.fixtureError, "guard_unavailable");
  assert.deepEqual(host.created, []);
  const issued = await host.dashboard("open", { ...dashboardInput(), binding });
  assert.match(issued?.sessionID ?? "", /^ses_/);
  assert.equal((await host.dashboard("cancel", { ...dashboardCancel, binding: previous }))?.fixtureError, "guard_unavailable");
  assert.ok(host.sessions.has(issued.sessionID));
  assert.deepEqual(await host.dashboard("cancel", { ...dashboardCancel, binding }), {});
  assert.deepEqual(host.removed, [issued.sessionID]);
});

test("Dashboard host admits a fresh neutral session without project injection or ambient tools", async (t) => {
  const permissionChecks = [];
  const host = await mountPlugin(t, {
    ...dashboardHost,
    pinned: true,
    async assertPermission(event) { permissionChecks.push(event); },
  });
  const issued = await host.dashboard("open", dashboardInput());
  assert.match(issued?.sessionID ?? "", /^ses_/, "the configured neutral host must admit dashboard runs");
  const session = host.sessions.get(issued.sessionID);
  assert.equal(session.projectID, "fixture-opencode-neutral-project");
  assert.equal(session.location.directory, host.neutral);
  assert.equal(session.location.workspaceID, undefined);
  assert.equal(session.parentID ?? null, null);
  assert.deepEqual(session.model, defaultModel);
  assert.notEqual(session.agent, operator.id);
  assert.equal(host.selectAgent(session)?.hidden, true, "dashboard admission must select a protected agent");

  // The real RPC transport enforces its schema before calling the handlers.
  const schema = host.dashboardContract.methods.open.input;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(),
    ["binding", "deadline", "evidenceToken", "model", "runID"], "only an opaque capability, no caller-provided scope or paths");

  const snapshotMessage = { role: "user", content: [{ type: "text", text: "FIXTURE_BOUNDED_SNAPSHOT" }] };
  const offered = { read: {}, waystation_work: {}, waystation_knowledge_get: {}, subagent: {}, write: {}, execute: {} };
  const request = (id) => ({
    sessionID: id, agent: host.sessions.get(id).agent ?? operator.id, model: defaultModel,
    system: [], options: {}, messages: [structuredClone(snapshotMessage)], tools: { ...offered },
  });
  for (const stage of ["context", "generate", "compaction"]) {
    const event = await host.dispatch("session", stage, request(issued.sessionID));
    assert.deepEqual(event.tools, {}, `no tools may be offered without a capability at ${stage}`);
    assert.doesNotMatch(event.system.map(({ text }) => text).join("\n"), /\[Waystation context\]/);
    assert.deepEqual(event.messages, [snapshotMessage], "the supplied snapshot remains the only message");
  }
  assert.deepEqual(host.workReads, [], "dashboard context must not even look up the ambient pinned project");

  for (const action of Object.keys(offered)) {
    const permission = await host.dispatch("permission", "evaluate", {
      sessionID: issued.sessionID, agent: session.agent, action, resources: ["*"], effect: "ask",
    });
    assert.equal(permission.effect, "deny", `${action} must not prompt the operator`);
    await assert.rejects(host.dispatch("tool", "execute.before", {
      sessionID: issued.sessionID, agent: session.agent, tool: action, input: {}, codemode: true,
    }), `${action} must not reach an executor even if invoked directly`);
  }
  assert.deepEqual(permissionChecks, [], "blocked tools must not ask the host for authorization");

  await host.dispatch("session", "prompt", {
    sessionID: issued.sessionID, messageID: "msg_fixture_dashboard", delivery: "steer",
    prompt: { text: snapshotMessage.content[0].text },
  });
  await host.dispatch("session", "model.request", {
    sessionID: issued.sessionID, agent: session.agent, kind: "primary", model: defaultModel, headers: {},
  });

  const foreground = await host.dispatch("session", "context", request(foregroundID));
  assert.match(foreground.system.map(({ text }) => text).join("\n"), /Active project: wickfixture\./);
  assert.deepEqual(foreground.tools, offered);
  assert.deepEqual(host.workReads, [{ project }]);
  assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {});
  assert.deepEqual(host.removed, [issued.sessionID]);
  assert.ok(host.sessions.has(foregroundID));
});

const investigationTools = [
  "tree", "read", "search", "git_status", "git_diff", "git_log", "issue", "observations", "knowledge", "prior_edition",
].map((name) => `wick_dashboard_${name}`).sort();

test("Dashboard plugin exposes only run-bound investigative tools and keeps their results in the same turn", async (t) => {
  const evidenceToken = Buffer.alloc(32, 8).toString("base64url");
  const routed = [];
  const host = await mountPlugin(t, {
    ...dashboardHost, pinned: true,
    investigate(body) {
      routed.push(body);
      return { ref: "fixture-retrieved-reference", text: "Fixture retrieved content." };
    },
  });
  const { sessionID: id } = await host.dashboard("open", {
    ...dashboardInput(), binding: await dashboardBinding(host), evidenceToken,
  });
  assert.match(id ?? "", /^ses_/);
  const { agent } = host.sessions.get(id);
  const user = { role: "user", content: [{ type: "text", text: "Fixture investigation prompt" }] };
  await host.dispatch("session", "prompt", {
    sessionID: id, messageID: "msg_dashboard_user", delivery: "steer", prompt: { text: user.content[0].text },
  });
  const builtins = ["read", "glob", "grep", "shell", "write", "subagent", "execute", "waystation_work", "fixture_unknown"];
  const offered = Object.fromEntries([...host.tools, ...builtins.map((name) => [name, {}])]);
  const context = (sessionID, messages, agentID = agent) => ({
    sessionID, agent: agentID, model: defaultModel, options: {}, tools: { ...offered },
    system: [{ type: "text", text: "FIXTURE_AMBIENT_INSTRUCTIONS" }], messages: structuredClone(messages),
  });
  const first = await host.dispatch("session", "context", context(id, [user]));
  assert.deepEqual(Object.keys(first.tools).sort(), investigationTools);
  assert.deepEqual(first.system, []);
  assert.deepEqual(first.messages, [user]);
  const primary = { sessionID: id, agent, kind: "primary", model: defaultModel, headers: {} };
  await host.dispatch("session", "model.request", { ...primary });

  const action = "wick_dashboard_read";
  const input = { project: "alpha", path: "handoff.txt" };
  const event = { sessionID: id, agent, tool: action, input, messageID: "msg_step", id: "call_read", codemode: false };
  for (const tool of builtins) {
    await assert.rejects(host.dispatch("tool", "execute.before", { ...event, tool, codemode: true }), tool);
  }
  const definition = host.tools.get(action);
  assert.ok(definition, "the real plugin registers an executor");
  assert.equal(definition.input.additionalProperties, false);
  assert.deepEqual(Object.keys(definition.input.properties).sort(), ["path", "project", "startLine"]);
  assert.deepEqual([...definition.input.required].sort(), ["path", "project"], "startLine is optional");
  assert.equal(definition.input.properties.startLine.type, "integer");
  assert.equal(definition.input.properties.startLine.minimum, 1);
  await host.dispatch("tool", "execute.before", event);
  const invoke = (sessionID, caller, toolInput = input, signal = new AbortController().signal) =>
    definition.execute(toolInput, { sessionID, agent: caller, signal, id: event.id, messageID: event.messageID });
  const result = await invoke(id, agent);
  await host.dispatch("tool", "execute.after", { ...event, status: "completed", result });
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload, { ref: "fixture-retrieved-reference", text: "Fixture retrieved content." });
  assert.deepEqual(routed, [{ runId: dashboardRunID, evidenceToken, tool: action, input }]);

  const calls = [
    { role: "assistant", content: [{ type: "tool-call", name: action, id: event.id, input }] },
    { role: "tool", content: [{ type: "tool-result", name: action, id: event.id, result: { type: "text", value: result.content } }] },
  ];
  const next = await host.dispatch("session", "context", context(id, [user, ...calls]));
  assert.deepEqual(Object.keys(next.tools).sort(), investigationTools);
  assert.ok(JSON.stringify(next.messages).includes(payload.ref), "the next model step can cite the actual tool result");
  assert.ok(!JSON.stringify(next).includes(evidenceToken));
  await host.dispatch("session", "model.request", { ...primary });
  await assert.rejects(host.dispatch("session", "model.request", { ...primary, kind: "generate" }));
  await assert.rejects(host.dispatch("session", "prompt", {
    sessionID: id, messageID: "msg_dashboard_extra", delivery: "steer", prompt: { text: "Another prompt" },
  }));

  const foreground = await host.dispatch("session", "context", context(foregroundID, [user], operator.id));
  assert.deepEqual(Object.keys(foreground.tools).filter((tool) => investigationTools.includes(tool)), []);
  assert.ok(Object.hasOwn(foreground.tools, "read"));
  async function inaccessible(pending) {
    // Executors may throw or return a diagnostic, but never issue a ref or contact the authority.
    const output = await Promise.resolve(pending).catch(() => null);
    assert.doesNotMatch(JSON.stringify(output ?? null), /fixture-retrieved-reference/);
    assert.ok(!JSON.stringify(output ?? null).includes(evidenceToken));
    assert.equal(routed.length, 1);
  }
  await inaccessible(invoke(foregroundID, operator.id));
  await inaccessible(invoke(foregroundID, agent));
  await inaccessible(invoke(id, agent, { ...input, root: host.repo }));
  const stop = new AbortController();
  stop.abort();
  await inaccessible(invoke(id, agent, input, stop.signal));
  assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {});
  await inaccessible(invoke(id, agent));
  assert.ok(host.sessions.has(foregroundID));
});

for (const [label, options] of [
  ["no neutral directory is configured", { neutralHost: true }],
  ["the plugin is running in a different directory", { dashboardConfigured: true }],
  ["the host is a workspace", { ...dashboardHost, workspaceID: "fixture-workspace" }],
  ["the configured directory is a Git repository root", { ...dashboardHost, neutralGit: "root" }],
  ["the configured directory is below a Git repository root", { ...dashboardHost, neutralGit: "ancestor" }],
  ["the host has no provider.get API", { ...dashboardHost, missingModelLookup: "provider.get" }],
  ["the host has no model.list API", { ...dashboardHost, missingModelLookup: "model.list" }],
]) {
  test(`Dashboard host refuses admission when ${label}`, async (t) => {
    const host = await mountPlugin(t, options);
    const result = await host.dashboard("open", dashboardInput());
    assert.equal(result?.sessionID, undefined);
    assert.deepEqual(host.created, []);
  });
}

for (const level of ["provider", "model", "variant"]) {
  test(`Dashboard host refuses an unsafe ${level} body overlay added after admission`, async (t) => {
    const host = await mountPlugin(t, dashboardHost);
    const issued = await host.dashboard("open", dashboardInput());
    assert.match(issued?.sessionID ?? "", /^ses_/, "admission must succeed with clean model configuration");
    const { agent } = host.sessions.get(issued.sessionID);
    await host.dispatch("session", "prompt", {
      sessionID: issued.sessionID, messageID: "msg_fixture_dashboard", delivery: "steer",
      prompt: { text: "Fixture snapshot only" },
    });
    host.setBodyOverlay(level);
    await assert.rejects(host.dispatch("session", "model.request", {
      sessionID: issued.sessionID, agent, kind: "primary", model: defaultModel, headers: {},
    }), /\bbody\b.*\b(?:overlays?|overrides?)\b|\b(?:overlays?|overrides?)\b.*\bbody\b/i);
    assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {});
    assert.deepEqual(host.removed, [issued.sessionID]);
  });
}

for (const [label, returnedSession] of [
  ["directory", (_session, projectLocation) => ({ location: { directory: projectLocation.directory } })],
  ["project ID", (_session, projectLocation) => ({ projectID: projectLocation.project.id })],
]) {
  test(`Dashboard host removes a session returned by OpenCode with the wrong ${label}`, async (t) => {
    const host = await mountPlugin(t, { ...dashboardHost, returnedSession });
    const result = await host.dashboard("open", dashboardInput());
    assert.equal(result?.sessionID, undefined);
    assert.equal(host.created.length, 1, "exercise the host returning an unexpected identity after creation");
    assert.deepEqual(host.removed, [sessionID]);
    assert.equal(host.sessions.has(sessionID), false);
    assert.ok(host.sessions.has(foregroundID));
  });
}

test("Dashboard host rejects expired opens and cleans up at the original deadline without its caller", async (t) => {
  const host = await mountPlugin(t, dashboardHost);
  const now = Date.UTC(2026, 11, 13);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const expired = await host.dashboard("open", {
    ...dashboardInput(now), runID: "516a5ffa-ddec-4a46-a24a-14161e702f69",
  });
  assert.equal(expired?.sessionID, undefined);
  assert.deepEqual(host.created, []);

  // There is deliberately no close, cancellation, or caller activity before expiry.
  const issued = await host.dashboard("open", dashboardInput(now + 1200));
  assert.match(issued?.sessionID ?? "", /^ses_/);
  const session = host.sessions.get(issued.sessionID);
  assert.ok(session);
  t.mock.timers.tick(1199);
  await setImmediate();
  assert.deepEqual(host.removed, [], "the original deadline has not arrived");
  assert.ok(host.sessions.has(issued.sessionID));
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(host.removed, [issued.sessionID], "the host removes the session at the absolute deadline");
  assert.equal(host.sessions.has(issued.sessionID), false);
  assert.equal(host.selectAgent(session), undefined);
  assert.ok(host.sessions.has(foregroundID));
  assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {});
});

test("Dashboard host does not grant a fresh lease if session creation crosses the deadline", async (t) => {
  const create = Promise.withResolvers();
  const host = await mountPlugin(t, { ...dashboardHost, beforeCreate: () => create.promise });
  const now = Date.UTC(2026, 11, 13);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const opening = host.dashboard("open", dashboardInput(now + 1000));
  try {
    await setImmediate();
    assert.equal(host.created.length, 1, "session creation must be in flight before advancing time");
    t.mock.timers.tick(1000);
  } finally {
    create.resolve();
  }
  assert.equal((await opening)?.sessionID, undefined);
  assert.deepEqual(host.removed, [sessionID]);
  assert.equal(host.sessions.has(sessionID), false);
});

test("Dashboard host cancellation before admission fences a late open by run ID", async (t) => {
  const host = await mountPlugin(t, dashboardHost);
  assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {}, "cancel can confirm an unseen run");
  const late = await host.dashboard("open", dashboardInput());
  assert.equal(late?.sessionID, undefined);
  assert.deepEqual(host.created, [], "the tombstone must fence late admission even with a future deadline");
  assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {});
});

test("Dashboard host cancellation fences an in-flight open and never confirms before cleanup", async (t) => {
  const create = Promise.withResolvers();
  const host = await mountPlugin(t, { ...dashboardHost, beforeCreate: () => create.promise });
  const opening = host.dashboard("open", dashboardInput());
  let cancelling;
  let confirmation;
  try {
    await setImmediate();
    assert.equal(host.created.length, 1, "create must be in flight when cancellation arrives");
    cancelling = host.dashboard("cancel", dashboardCancel).then((result) => { confirmation = result; });
    await setImmediate();
    assert.notDeepEqual(confirmation, {}, "cleanup is not confirmed while OpenCode can still create the session");
  } finally {
    create.resolve();
  }
  assert.equal((await opening)?.sessionID, undefined, "an in-flight cancellation must not issue a promptable session");
  await cancelling;
  assert.deepEqual(host.removed, [sessionID]);
  assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {});
  assert.equal((await host.dashboard("open", dashboardInput()))?.sessionID, undefined);
  assert.equal(host.created.length, 1);
});

test("Dashboard host cannot confirm cancellation after failed removal until cleanup is retried", async (t) => {
  let unavailable = true;
  const host = await mountPlugin(t, {
    ...dashboardHost,
    beforeRemove() {
      if (unavailable) throw new Error("Fixture OpenCode removal unavailable");
    },
  });
  const issued = await host.dashboard("open", dashboardInput());
  assert.match(issued?.sessionID ?? "", /^ses_/);
  try {
    assert.equal((await host.dashboard("cancel", dashboardCancel))?.fixtureError, "guard_unavailable");
    assert.ok(host.sessions.has(issued.sessionID));
    assert.equal((await host.dashboard("open", dashboardInput()))?.sessionID, undefined);
    assert.equal(host.created.length, 1);
  } finally {
    unavailable = false;
  }
  assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {});
  assert.deepEqual(await host.dashboard("cancel", dashboardCancel), {});
  assert.deepEqual(host.removed, [issued.sessionID]);
  assert.ok(host.sessions.has(foregroundID));
});
