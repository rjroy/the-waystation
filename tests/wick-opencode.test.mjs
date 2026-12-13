import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  recommendation = `Start with ${issueID}.`, outcome = "succeeded", onWait } = {}) {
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

async function mountPlugin(t, { assertPermission = async () => {}, renameFixture = false } = {}) {
  const dir = mkdtempSync("/tmp/opencode/wick-guard-test-");
  const repo = join(dir, "repo");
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
    }
  });
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = join(dir, "no-gitconfig");
  mkdirSync(repo);
  const command = (file, args) => execFileSync(file, args, { cwd: repo, timeout: 10_000 });
  command("git", ["init", "-q"]);
  command("git", ["remote", "add", "origin", `git@github.com:fixture/${renameFixture ? "alpha" : project}.git`]);
  const store = join(dir, "store");
  const otherRepo = join(dir, "beta");
  const admin = (...args) => execFileSync(process.execPath, [cli, ...args], {
    cwd: dir, timeout: 10_000, env: { ...process.env, WAYSTATION_MODE: "local", WAYSTATION_STORE: store },
  });
  const mockWork = (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (req.method !== "POST" || req.url !== "/v1/work" ||
          body.repository !== "github.com/fixture/wickfixture" || Object.hasOwn(body, "project")) {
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
  const location = { directory: repo, project: { id: "fixture-opencode-project", directory: repo, canonical: repo } };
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
  const ctx = {
    location,
    options: { serviceUrl: endpoint.url },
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
        const session = { ...input, id, location: input.location ?? location };
        sessions.set(id, session);
        return session;
      },
      async get({ sessionID }) { return sessions.get(sessionID); },
      async interrupt() {},
      async update({ sessionID, ...values }) { Object.assign(sessions.get(sessionID), values); },
      async remove({ sessionID }) {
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
  const dispose = await plugin.setup(ctx);
  let cleanedUp = false;
  async function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    await dispose();
  }
  if (typeof dispose === "function") t.after(cleanup);
  const guard = () => [...rpcs].find(({ contract }) => contract.methods.open && contract.methods.close)?.handlers;
  async function dispatch(domain, name, event) {
    for (const hook of hooks[domain].get(name) ?? []) await hook(event);
    return event;
  }
  const context = {
    location: { directory: repo },
    signal: new AbortController().signal,
    error(code, message) { return { fixtureError: code, message }; },
  };
  return {
    repo, get rpc() { return guard(); }, cleanup, context, created, removed, sessions, dispatch, selectAgent, lifecycle,
    tools, otherRepo, renameProject: () => admin("rename-project", "alpha", "ap"),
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
