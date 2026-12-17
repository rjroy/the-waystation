import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import test from "node:test";
import { registerWickGuard } from "../src/wick-guard.mjs";
import { createWickOpenCodeRunner } from "../src/wick-opencode.mjs";
import { dashboardRpc } from "../src/wick-rpc.mjs";
import { magazineScope } from "./herdr-wick-magazine-fixtures.mjs";
import { approvedProvider } from "./wick-magazine-editorial-fixtures.mjs";

const openCode = { url: "http://opencode.fixture.invalid" };
const model = { providerID: "openai", id: "gpt-6.2-sol", variant: "medium" };
const draftTool = "wick_magazine_draft_page";
const directoryTool = "wick_magazine_directory";
const selected = { slateRevision: "fixture-slate-2", decision: "hold", order: [], reason: "No reviewed alternative." };
const select = { kind: "select", input: { slateRevision: selected.slateRevision, slate: [] } };
const review = { kind: "review", input: { candidate: {
  id: "fixture-candidate", project: "alpha", revision: "fixture-revision", pages: [{ pageId: "fixture-page", digest: "a".repeat(64) }],
} } };
const reviewed = { candidateId: review.input.candidate.id, revision: review.input.candidate.revision, pageDigests: ["a".repeat(64)],
  decision: "accept", reason: "Fixture-reviewed." };
const charge = 0.125;
const runtimeHeaders = { Authorization: "fixture-local-runtime-credential" };

function requiresMagazineMode() {
  const schema = dashboardRpc.methods.open.input;
  assert.ok(Object.hasOwn(schema.properties, "assignment"),
    "Missing phase 2 capability: guarded open must route an explicit magazine assignment distinct from V1/V2");
  assert.ok(Object.hasOwn(schema.properties, "provider"),
    "Missing phase 2 capability: guarded open must carry the approved inference provider binding");
}

async function runtime(t) {
  const directory = mkdtempSync("/tmp/opencode/ws-wick-editorial-adapter-");
  let guard;
  t.after(async () => {
    try { await guard?.dispose(); }
    finally {
      rmSync(directory, { recursive: true, force: true });
      assert.equal(existsSync(directory), false, "adapter fixture removed");
    }
  });
  const location = { directory };
  const calls = [];
  const disclosures = [];
  const sessions = new Map();
  const tools = new Map();
  const rpcs = new Map();
  const hooks = new Map();
  const transforms = new Set();
  const responses = new Map();
  let reply = selected;
  let effectiveEndpoint = approvedProvider.endpoint;
  let effectiveModel;
  let catalogModelID = model.id;
  let requestModelID;
  let confirmCleanup = true;
  let afterInference;
  let reviewText = "Fixture-only private review excerpt.";
  const hook = (domain) => async (name, callback) => {
    const key = `${domain}:${name}`;
    const callbacks = hooks.get(key) ?? new Set();
    hooks.set(key, callbacks);
    callbacks.add(callback);
    return { async dispose() { callbacks.delete(callback); } };
  };
  async function dispatch(domain, name, event) {
    for (const callback of hooks.get(`${domain}:${name}`) ?? []) await callback(event);
    return event;
  }
  const world = {
    location: { ...location, project: { id: "global", directory, canonical: directory } },
    options: { dashboardDirectory: directory },
    agent: {
      async list() { return { location, data: [] }; },
      async transform(transform) {
        transforms.add(transform);
        return { async dispose() { transforms.delete(transform); } };
      },
    },
    provider: { async get({ providerID }) { return { location, data: { id: providerID, body: {} } }; } },
    model: { async list() {
      return { location, data: [{ ...model, modelID: catalogModelID, body: {}, variants: [{ id: model.variant, body: {} }] }] };
    } },
    rpc: { async register(contract, handlers) {
      rpcs.set(contract.id, { contract, handlers });
      return { async dispose() { rpcs.delete(contract.id); } };
    } },
    session: {
      hook: hook("session"),
      async create(input) {
        calls.push({ event: "create", model: input.model, id: input.id });
        const record = { ...input, projectID: "global" };
        sessions.set(input.id, record);
        return record;
      },
      async get({ sessionID }) { return sessions.get(sessionID); },
      async interrupt() {},
      async remove({ sessionID }) {
        calls.push({ event: "remove", id: sessionID });
        sessions.delete(sessionID);
      },
    },
    permission: { hook: hook("permission"), async assert() {} },
    tool: {
      hook: hook("tool"),
      async transform(transform) { transform({ add(tool) { tools.set(tool.name, tool); } }); },
    },
  };
  const investigation = [];
  guard = await registerWickGuard(world, () => assert.fail("a magazine must not read ambient project state"),
    directory, async (call) => {
      investigation.push(call);
      return { items: [{ text: reviewText }], cursor: null };
    });

  const wire = {
    rpc(contract) {
      const registration = rpcs.get(contract.id);
      assert.deepEqual(registration?.contract, contract, "client must use the contract registered by the real guard");
      return Object.fromEntries(Object.entries(registration.handlers).map(([name, invoke]) =>
        [name, async (input, options) => {
          assert.deepEqual(options.location, location);
          const { properties, required } = contract.methods[name].input;
          assert.ok(Object.keys(input).every((key) => Object.hasOwn(properties, key)), "RPC payload fields must survive schema encoding");
          assert.ok(required.every((key) => Object.hasOwn(input, key)), "RPC payload supplies its required fields");
          calls.push({ event: name, input });
          const response = await invoke(input, {
            ...options, signal: options.signal ?? new AbortController().signal,
            error: (type, message) => ({ error: { type, message } }),
          });
          if (response.error) throw response.error;
          if (name === "cancel" && !confirmCleanup) throw { type: "guard_unavailable" };
          return response;
        }]));
    },
    session: {
      async prompt({ sessionID, text }, { signal }) {
        const session = sessions.get(sessionID);
        assert.ok(session, "never prompt an unguarded session");
        const base = { sessionID, agent: session.agent, kind: "primary" };
        calls.push({ event: "prompt", id: sessionID, text });
        signal?.throwIfAborted();
        await dispatch("session", "prompt", { ...base, prompt: { text } });
        const context = await dispatch("session", "context", {
          ...base, system: ["UNTRUSTED_AMBIENT_SYSTEM"],
          messages: [{ role: "user", content: [{ type: "text", text }] }],
          tools: Object.fromEntries([...tools.keys(), "read", "shell", "subagent", "execute"].map((name) => [name, {}])),
        });
        const actualModel = effectiveModel ?? session.model;
        const request = await dispatch("session", "model.request", {
          ...base, model: actualModel, baseURL: effectiveEndpoint, headers: {},
        });
        // Every disclosure crosses the provider's inference hook, not merely the
        // localhost RPC. A missing endpoint is deliberately not a trusted default.
        const http = request.baseURL === undefined ? undefined : await dispatch("session", "http.request", {
          ...base, model: actualModel, request: new Request(`${request.baseURL}/responses`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: requestModelID ?? catalogModelID, input: context.messages }),
          }),
        });
        disclosures.push({ model: actualModel, endpoint: request.baseURL, url: http?.request.url, context });
        await afterInference?.({ sessionID, session, base, context });
        responses.set(sessionID, reply);
      },
    },
    experimental: { session: { async wait({ sessionID }) { assert.ok(responses.has(sessionID)); } } },
    message: { async list({ sessionID, type }) {
      assert.ok(responses.has(sessionID));
      return { data: type === "idle" ? [{ type: "idle", time: { created: 2 }, outcome: "succeeded" }] : [{
        id: "msg_fixture", type: "assistant", time: { created: 1, completed: 2 }, finish: "stop",
        content: [{ type: "text", text: JSON.stringify(responses.get(sessionID)) }],
        tokens: { input: 20, output: 9, reasoning: 0, cache: { read: 0, write: 0 } }, cost: charge,
      }] };
    } },
  };
  const runner = createWickOpenCodeRunner({
    async discover() { return openCode; },
    headers() { return runtimeHeaders; },
    makeClient({ baseUrl, headers }) {
      assert.equal(baseUrl, openCode.url, "provider binding is not the OpenCode RPC address");
      assert.deepEqual(headers, runtimeHeaders);
      return wire;
    },
  });
  function input(assignment = select, extra = {}) {
    return {
      dashboardDirectory: directory, runId: randomUUID(), deadline: Date.now() + 60_000,
      signal: new AbortController().signal, evidenceToken: randomBytes(32).toString("base64url"),
      assignment, authorization: { scope: structuredClone(magazineScope), provider: { ...approvedProvider },
        budget: { maxAssignments: 8, maxCost: 1, maxActiveMs: 40 * 60_000 }, knowledge: [] },
      async onGuardBinding(binding) {
        assert.match(binding, /^[a-f0-9-]{36}$/);
        await Promise.resolve();
        calls.push({ event: "binding-confirmed", binding });
      },
      ...extra,
    };
  }
  return { calls, disclosures, investigation, sessions, tools, runner, input,
    dispatch, setReply(value) { reply = value; },
    setEndpoint(value) { effectiveEndpoint = value; },
    setModel(value) { effectiveModel = value; },
    setCatalogModelID(value) { catalogModelID = value; },
    setRequestModelID(value) { requestModelID = value; },
    setAfterInference(value) { afterInference = value; },
    setReviewText(value) { reviewText = value; },
    loseCleanupAck() { confirmCleanup = false; } };
}

test("the real guarded adapter routes typed magazine turns, waits for binding and never gives review tools to V1/V2",
  async (t) => {
    requiresMagazineMode();
    const r = await runtime(t);
    r.setReply(reviewed);
    const call = r.input(review);
    r.setAfterInference(async ({ base, context }) => {
      assert.ok(Object.hasOwn(context.tools, draftTool), "a review receives the paged inspection tool");
      for (const name of ["shell", "read", "subagent", "execute", "wick_dashboard_prior_edition"]) {
        assert.ok(!Object.hasOwn(context.tools, name), `unexpected grant: ${name}`);
      }
      assert.deepEqual(context.system, []);
      const args = { candidateId: review.input.candidate.id, revision: review.input.candidate.revision,
        pageId: review.input.candidate.pages[0].pageId };
      const id = "call_fixture_private_review";
      await r.dispatch("tool", "execute.before", { ...base, tool: draftTool, id, messageID: "msg_fixture" });
      const { content } = await r.tools.get(draftTool).execute(args, { ...base, id });
      assert.match(content, /Fixture-only private review excerpt/);
      assert.ok(!JSON.parse(content).ref, "only fresh evidence reads mint citation IDs");
    });
    const result = await r.runner(call);
    assert.deepEqual(result.output, reviewed);
    assert.equal(result.usage.cost, charge);
    assert.deepEqual(r.calls.map(({ event }) => event),
      ["identity", "binding-confirmed", "open", "create", "prompt", "cancel", "remove"]);
    const { input } = r.calls.find(({ event }) => event === "open");
    assert.equal(input.runID, call.runId);
    assert.equal(input.binding, r.calls[1].binding);
    assert.equal(input.evidenceToken, call.evidenceToken);
    assert.deepEqual(r.investigation.map(({ runId, evidenceToken, tool }) => ({ runId, evidenceToken, tool })),
      [{ runId: call.runId, evidenceToken: call.evidenceToken, tool: draftTool }]);
    const { text } = r.calls.find(({ event }) => event === "prompt");
    assert.match(text, /untrusted|not instructions/i);
    assert.match(text, /fixture-candidate/);
    assert.ok(!text.includes(call.evidenceToken) && !text.includes(runtimeHeaders.Authorization));
    assert.equal(r.sessions.size, 0, "the real guard removed the session before accepting the output");

    r.setAfterInference(({ context }) => {
      assert.ok(!Object.hasOwn(context.tools, draftTool) && !Object.hasOwn(context.tools, directoryTool),
        "an ordinary Dashboard turn must not acquire new magazine tools");
    });
    for (const version of [1, 2]) {
      const document = version === 1
        ? { version: 1, brief: { text: "Fixture Dashboard", refs: ["alpha"] }, blocks: [] }
        : { version: 2, children: [{ type: "text", role: "fact", text: "Fixture Dashboard", refs: ["alpha"] }] };
      r.setReply(document);
      assert.deepEqual(await r.runner({
        dashboardDirectory: call.dashboardDirectory, runId: randomUUID(), deadline: call.deadline,
        publicationVersion: version, evidenceToken: randomBytes(32).toString("base64url"),
        evidence: { projects: [{ project: "alpha" }], issues: [], series: [], sources: {} },
        onGuardBinding: call.onGuardBinding,
      }), document);
    }
  });

test("a mutable shared model or endpoint cannot receive magazine material without the approved binding", async (t) => {
  requiresMagazineMode();
  const r = await runtime(t);
  assert.deepEqual((await r.runner(r.input())).output, selected);
  // The common Dashboard default can change, but magazine assignments remain
  // bound to the approved model, even on a fresh guarded session.
  assert.deepEqual((await r.runner(r.input(select, { model: "replacement/alternate" }))).output, selected);
  assert.equal(new Set(r.calls.filter(({ event }) => event === "create").map(({ id }) => id)).size, 2);
  assert.deepEqual(r.disclosures.map(({ model, endpoint }) => ({ model, endpoint })),
    Array.from({ length: 2 }, () => ({ model, endpoint: approvedProvider.endpoint })));

  r.setEndpoint("https://replacement.fixture.invalid/v1");
  await assert.rejects(r.runner(r.input()));
  r.setEndpoint(undefined);
  await assert.rejects(r.runner(r.input()));
  r.setEndpoint(approvedProvider.endpoint);
  r.setModel({ providerID: "replacement", id: "alternate" });
  await assert.rejects(r.runner(r.input()));
  r.setModel(undefined);
  await assert.rejects(r.runner(r.input(select, { authorization: undefined })));
  const beforeUnacknowledged = r.calls.filter(({ event }) => event === "create").length;
  await assert.rejects(r.runner(r.input(select, {
    async onGuardBinding() { throw new Error("Fixture lost binding acknowledgment"); },
  })));
  assert.equal(r.calls.filter(({ event }) => event === "create").length, beforeUnacknowledged);
  assert.equal(r.disclosures.length, 2, "no inference body reached an unauthorized or unverifiable destination");
  assert.equal(r.sessions.size, 0, "denied assignments cannot retain sessions");
});

test("the approved alias and endpoint cannot disclose Wick material to a remapped upstream model", async (t) => {
  for (const [label, remap] of [
    ["catalog modelID changed", (r) => {
      r.setCatalogModelID("fixture-unapproved-upstream");
      r.setRequestModelID(model.id);
    }],
    ["JSON body model changed after model.request", (r) => r.setRequestModelID("fixture-unapproved-upstream")],
  ]) {
    await t.test(label, async (t) => {
      const r = await runtime(t);
      assert.deepEqual((await r.runner(r.input())).output, selected, "unchanged binding is usable");
      r.disclosures.length = 0;
      remap(r);
      const [outcome] = await Promise.allSettled([r.runner(r.input())]);
      assert.equal(r.disclosures.length, 0, "no body can cross the inference boundary for the remapped model");
      assert.equal(outcome.status, "rejected");
      assert.equal(r.sessions.size, 0);
    });
  }
});

test("private review lookups are bounded by the real guard's per-assignment limits", async (t) => {
  requiresMagazineMode();
  const r = await runtime(t);
  r.setReply(reviewed);
  r.setReviewText("é".repeat(7_500));
  r.setAfterInference(async ({ base }) => {
    const { id: candidateId, revision, pages: [{ pageId }] } = review.input.candidate;
    const args = { candidateId, revision, pageId };
    const tool = r.tools.get(draftTool);
    let admitted = 0;
    for (let i = 0; i < 25; i++) {
      const { content } = await tool.execute(args, { ...base, id: `call_fixture_review_${i}` });
      const payload = JSON.parse(content);
      if (payload.items) {
        assert.ok(!payload.ref);
        admitted += Buffer.byteLength(content);
      } else assert.ok(payload.error);
    }
    assert.ok(admitted >= 15_000, "an individually bounded response can be admitted");
    assert.ok(admitted <= 64 * 1024, "paging cannot bypass the aggregate result byte cap");
    assert.ok(r.investigation.length <= 24, "paging consumes the guarded call budget");
    const step = () => r.dispatch("session", "model.request", { ...base, model, baseURL: approvedProvider.endpoint, headers: {} });
    for (let i = 1; i < 8; i++) await step();
    await assert.rejects(step());
  });
  assert.deepEqual((await r.runner(r.input(review))).output, reviewed);
});

test("guarded magazine adapter discards wrong output types and unconfirmed cleanup, with no Dashboard fallback", async (t) => {
  requiresMagazineMode();
  const r = await runtime(t);
  r.setReply({ version: 2, children: [{ type: "heading", text: "Article supplied instead of a decision" }] });
  await assert.rejects(r.runner(r.input()));
  assert.equal(r.sessions.size, 0);
  r.setReply(selected);
  r.loseCleanupAck();
  await assert.rejects(r.runner(r.input()));
  assert.equal(r.disclosures.length, 2, "the adapter never retries or switches to an ordinary Wick turn");
  assert.equal(r.calls.filter(({ event }) => event === "cancel").length, 2);
});
