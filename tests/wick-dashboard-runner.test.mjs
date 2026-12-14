import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWickOpenCodeRunner } from "../src/wick-opencode.mjs";

const dashboardDirectory = "/fixture/host-owned/dashboard";
const runId = "51fb87ee-c65d-4672-9207-cfd1fc538163";
const sessionID = "ses_fixture_dashboard";
const endpoint = { url: "http://fixture-wick.invalid" };
const headers = { Authorization: "fixture-runtime-auth" };
const defaultModel = { providerID: "openai", id: "gpt-6.2-sol", variant: "medium" };
const alternateModel = { providerID: "fixture-provider", id: "fixture-model", variant: "high" };
const evidence = {
  projects: [{ project: "alpha" }],
  issues: [{ id: "alpha-1", project: "alpha", name: "FIXTURE_SNAPSHOT_ONLY" }],
  series: [],
};
const document = {
  version: 1,
  brief: { text: "Fixture briefing.", refs: ["alpha-1"] },
  blocks: [{ type: "text", text: "What changed.", refs: ["alpha-1"] }],
};
const recoveryInput = { dashboardDirectory, runId };
const input = (extra = {}) => ({ ...recoveryInput, deadline: Date.now() + 60_000, evidence, ...extra });
const reply = JSON.stringify(document);
const cleanupUnavailable = { type: "guard_unavailable", message: "Fixture cleanup could not be confirmed" };

function fixture({
  service = true, response = reply, outcome = "succeeded", open, cancel, wait,
  earlierAssistants = [], finalUsage, assistantList,
} = {}) {
  const calls = [];
  const openings = [];
  const prompts = [];
  const cancellations = [];
  let waited = false;
  const runner = createWickOpenCodeRunner({
    async discover() {
      calls.push("discover");
      return service ? endpoint : undefined;
    },
    async headers(value) {
      calls.push("headers");
      assert.equal(value, endpoint);
      return headers;
    },
    async makeClient(options) {
      calls.push("attach");
      assert.equal(options.baseUrl, endpoint.url);
      assert.deepEqual(options.headers, headers);
      const unexpected = (name) => async () => {
        calls.push(name);
        assert.fail(`Dashboard must not call ${name}`);
      };
      return {
        rpc(contract) {
          calls.push(`rpc:${contract.id}`);
          if (contract.id !== "waystation-wick-dashboard") {
            return { open: unexpected("unprotected open"), close: unexpected("ordinary Wick close") };
          }
          return {
            async open(params, options) {
              calls.push("open");
              openings.push({ params, options });
              return open ? open(params, options) : { sessionID };
            },
            async cancel(params, options) {
              calls.push("cancel");
              cancellations.push({ params, options });
              const result = cancel ? await cancel(params, options) : {};
              calls.push("cancel-confirmed");
              return result;
            },
          };
        },
        session: {
          create: unexpected("session.create"),
          remove: unexpected("session.remove"),
          interrupt: unexpected("session.interrupt"),
          async prompt(params, options) {
            calls.push("prompt");
            assert.equal(params.sessionID, sessionID);
            prompts.push({ params, options });
          },
        },
        experimental: { session: {
          async wait(params, options) {
            calls.push("wait");
            assert.equal(params.sessionID, sessionID);
            assert.equal(prompts.length, 1);
            await wait?.(options);
            waited = true;
          },
        } },
        message: {
          async list(params) {
            assert.equal(params.sessionID, sessionID);
            assert.equal(waited, true, "the runner must wait for the guarded turn before reading it");
            if (params.type === "idle") {
              calls.push("idle");
              return { data: [{ type: "idle", time: { created: 4 }, outcome }] };
            }
            assert.equal(params.type, "assistant");
            calls.push("assistant");
            const messages = [...earlierAssistants, {
              id: "msg_dashboard_final", type: "assistant", time: { created: 2, completed: 3 }, finish: "stop",
              ...finalUsage,
              content: [
                { type: "reasoning", text: "Fixture private reasoning must not be parsed as output." },
                { type: "text", text: response },
              ],
            }];
            if (params.order !== "asc") messages.reverse();
            if (assistantList) return assistantList(params, messages);
            return { data: messages.slice(0, params.limit ?? messages.length) };
          },
        },
      };
    },
  });
  return { runner, calls, openings, prompts, cancellations };
}

function assertCancellation(f) {
  assert.equal(f.cancellations.length, 1, "cleanup must be confirmed by run ID");
  const [{ params, options }] = f.cancellations;
  assert.deepEqual(params, { runID: runId });
  assert.deepEqual(options.location, { directory: dashboardDirectory });
  assert.notEqual(options.signal?.aborted, true, "cleanup must not inherit a cancelled generation signal");
}

for (const [label, model, modelRef] of [
  ["shared default model", undefined, defaultModel],
  ["explicit model and variant", "fixture-provider/fixture-model#high", alternateModel],
]) {
  test(`Dashboard runner requests only a V1 document in one neutral guarded turn (${label})`, async () => {
    const f = fixture({ cancel: async () => { await setImmediate(); return {}; } });
    const request = input({
      model,
      project: "FIXTURE_LEGACY_PROJECT",
      snapshot: { secret: "FIXTURE_LEGACY_SNAPSHOT" },
      previousEdition: { secret: "FIXTURE_PREVIOUS_EDITION" },
    });
    assert.deepEqual(await f.runner(request), document);
    assert.deepEqual(f.calls, [
      "discover", "headers", "attach", "rpc:waystation-wick-dashboard", "open", "prompt", "wait",
      "idle", "assistant", "cancel", "cancel-confirmed",
    ]);
    const [{ params, options }] = f.openings;
    assert.deepEqual(params, { runID: runId, deadline: request.deadline, model: modelRef });
    assert.deepEqual(options.location, { directory: dashboardDirectory });
    const [{ params: { text } }] = f.prompts;
    assert.match(text, /(?:\bonly\b[^\n]*\bJSON\b|\bJSON\b[^\n]*\bonly\b)/i);
    assert.match(text, /\bversion["']?\s*(?::|=|\s)\s*1\b|\bV1\b/i);
    assert.match(text, /\bbrief\b/i);
    assert.match(text, /\bblocks\b/i);
    assert.match(text, /(?:(?:snapshot|evidence|record)\b[^\n]*\b(?:not instructions|untrusted)\b|\buntrusted\b[^\n]*\b(?:snapshot|evidence|record))/i);
    assert.match(text, /FIXTURE_SNAPSHOT_ONLY/);
    assert.doesNotMatch(text, /FIXTURE_(?:LEGACY|PREVIOUS)|what['’]s next|read project context/i);
    assert.ok(!text.includes(dashboardDirectory), "routing is not prompt evidence");
    assertCancellation(f);
  });
}

for (const [label, options, expected] of [
  ["shared service is absent", { service: false }, ["discover"]],
  ["dashboard guard is absent", { open() { throw { type: "rpc.unavailable" }; } },
    ["discover", "headers", "attach", "rpc:waystation-wick-dashboard", "open"]],
  ["dashboard guard denies admission", { open() { throw { type: "guard_unavailable" }; } },
    ["discover", "headers", "attach", "rpc:waystation-wick-dashboard", "open"]],
]) {
  test(`Dashboard runner defers without prompt or fallback when the ${label}`, async () => {
    const f = fixture(options);
    await assert.rejects(f.runner(input()), { code: "WICK_DEFERRED" });
    assert.deepEqual(f.calls.slice(0, expected.length), expected);
    assert.ok(f.calls.slice(expected.length).every((call) => ["cancel", "cancel-confirmed"].includes(call)));
    assert.deepEqual(f.prompts, []);
  });
}

test("Dashboard runner hands the evidence capability to the guard, never to the model or cleanup", async () => {
  const evidenceToken = Buffer.alloc(32, 9).toString("base64url");
  const ref = "retrieved-source-fixture";
  const answer = { ...document, brief: { ...document.brief, refs: [ref] } };
  const f = fixture({ response: JSON.stringify(answer) });
  const result = await f.runner(input({ evidenceToken }));
  // The daemon owns the live ref registry and checks existence at publication.
  assert.deepEqual(result, answer);
  assert.equal(f.openings[0].params.evidenceToken, evidenceToken);
  const { text } = f.prompts[0].params;
  assert.ok(!text.includes(evidenceToken));
  assert.match(text, /\btool(?:s| results?)?\b/i);
  assert.match(text, /\b(?:cite|refs|references)\b/i);
  assert.doesNotMatch(text, /\bdo not use tools\b/i);
  assertCancellation(f);
});

test("Dashboard runner accounts for usage from tool and final assistant steps", async () => {
  const evidenceToken = Buffer.alloc(32, 7).toString("base64url");
  const usage = [];
  const f = fixture({
    earlierAssistants: [{
      id: "msg_dashboard_read", type: "assistant", time: { created: 1, completed: 2 }, finish: "tool-calls",
      content: [
        { type: "text", text: "I will read the handoff." },
        {
          type: "tool", id: "call_dashboard_read", name: "wick_dashboard_read",
          time: { created: 1, completed: 2 },
          state: {
            status: "completed", input: { project: "alpha", path: "handoff.txt" },
            content: [{ type: "text", text: '{"ref":"source-fixture","excerpt":"Fixture handoff."}' }],
          },
        },
      ],
      tokens: { input: 20, output: 4, reasoning: 2, cache: { read: 10, write: 3 } },
      cost: 0.125,
    }],
    finalUsage: {
      tokens: { input: 30, output: 7, reasoning: 1, cache: { read: 18, write: 5 } },
      cost: 0.25,
    },
  });
  assert.deepEqual(await f.runner(input({ evidenceToken, onUsage: (entry) => usage.push(entry) })), document);
  assert.deepEqual(usage, [{
    tokens: { input: 50, output: 11, reasoning: 3, cache: { read: 28, write: 8 } },
    cost: 0.375,
  }]);
  assertCancellation(f);
});

test("Dashboard runner follows assistant cursors without resending order", async () => {
  const cursor = "opaque-assistant-continuation";
  const requests = [];
  const usage = [];
  const f = fixture({
    earlierAssistants: [{
      id: "msg_dashboard_previous", type: "assistant", time: { created: 1, completed: 2 }, finish: "tool-calls",
      content: [], cost: 0.125,
    }],
    finalUsage: { cost: 0.25 },
    assistantList(params, [final, previous]) {
      requests.push(params);
      if (params.cursor === undefined) return { data: [final], cursor: { next: cursor } };
      assert.equal(params.cursor, cursor);
      assert.equal(params.order, undefined, "OpenCode rejects cursor requests that also set order");
      return { data: [previous], cursor: { next: null } };
    },
  });
  assert.deepEqual(await f.runner(input({ onUsage: (value) => usage.push(value) })), document);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].order, "desc");
  assert.deepEqual(usage, [{ cost: 0.375 }]);
  assertCancellation(f);
});

test("Dashboard runner neither returns failed-turn output nor retries inference", async () => {
  const f = fixture({ outcome: "failed" });
  await assert.rejects(f.runner(input()));
  assert.equal(f.prompts.length, 1);
  assert.ok(f.calls.includes("idle"));
  assert.ok(!f.calls.includes("assistant"), "failed turns are not document candidates");
  assertCancellation(f);
});

// Astral characters make this a valid JSON document below 64 Ki characters,
// but over the 64 KiB UTF-8 wire limit.
const oversized = JSON.stringify({ ...document, brief: { ...document.brief, text: "🌱".repeat(17_000) } });
for (const [label, response] of [
  ["prose", "That was the briefing."],
  ["fenced JSON", `\`\`\`json\n${reply}\n\`\`\``],
  ["the wrong document version", JSON.stringify({ ...document, version: 2 })],
  ["more than 64 KiB of UTF-8", oversized],
]) {
  test(`Dashboard runner rejects ${label} without a repair turn and confirms cleanup`, async () => {
    const f = fixture({ response });
    await assert.rejects(f.runner(input()));
    assert.ok(f.calls.includes("assistant"), "exercise the actual model output, not an earlier admission failure");
    assert.equal(f.prompts.length, 1);
    assertCancellation(f);
    assert.equal(f.calls.at(-1), "cancel-confirmed");
  });
}

test("Dashboard runner discards an otherwise good document when cleanup cannot be confirmed", async () => {
  const f = fixture({ cancel() { throw cleanupUnavailable; } });
  await assert.rejects(f.runner(input()), { code: "WICK_DEFERRED" });
  assert.ok(f.calls.includes("assistant"));
  assertCancellation(f);
  assert.equal(f.calls.at(-1), "cancel");
});

test("Dashboard runner cancellation during the turn fences the run with a fresh cleanup signal", async () => {
  const controller = new AbortController();
  const reason = new Error("Fixture producer cancelled during wait");
  const f = fixture({
    wait({ signal }) {
      controller.abort(reason);
      signal.throwIfAborted();
    },
  });
  await assert.rejects(f.runner(input({ signal: controller.signal })), reason);
  assert.equal(f.prompts.length, 1);
  assert.ok(!f.calls.includes("assistant"));
  assertCancellation(f);
  assert.equal(f.calls.at(-1), "cancel-confirmed");
});

test("Dashboard runner fences a cancelled open even if its acknowledgment never returned", async () => {
  const controller = new AbortController();
  const reason = new Error("Fixture producer cancelled during guard admission");
  const f = fixture({
    open(_params, { signal }) {
      controller.abort(reason);
      signal.throwIfAborted();
    },
  });
  await assert.rejects(f.runner(input({ signal: controller.signal })), reason);
  assert.equal(f.openings.length, 1);
  assert.equal(f.prompts.length, 0);
  assertCancellation(f);
  assert.equal(f.calls.at(-1), "cancel-confirmed");
});

test("Dashboard runner can confirm recovery cancellation without an open, prompt, or session ID", async () => {
  const f = fixture();
  // Assert the RPC behavior rather than failing at method lookup on the original runner.
  await f.runner.cancelDashboard?.(recoveryInput);
  assert.deepEqual(f.calls, [
    "discover", "headers", "attach", "rpc:waystation-wick-dashboard", "cancel", "cancel-confirmed",
  ]);
  assertCancellation(f);
});

test("Dashboard runner defers recovery when the host cannot confirm cancellation", async () => {
  const f = fixture({ cancel() { throw cleanupUnavailable; } });
  await assert.rejects(async () => f.runner.cancelDashboard?.(recoveryInput), { code: "WICK_DEFERRED" });
  assertCancellation(f);
  assert.deepEqual(f.calls, ["discover", "headers", "attach", "rpc:waystation-wick-dashboard", "cancel"]);
});
