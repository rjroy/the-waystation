import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWickOpenCodeRunner } from "../src/wick-opencode.mjs";

const magazineDirectory = "/fixture/host-owned/magazine";
const location = { directory: magazineDirectory };
const runId = "51fb87ee-c65d-4672-9207-cfd1fc538163";
const originalBinding = "69011442-acf0-42e0-948f-abd3f223ef12";
const replacementBinding = "bc30992a-dcc6-40ea-b3d6-1bfc822a7715";
const endpoint = { url: "http://fixture-wick.invalid" };
const sessionID = "ses_fixture_magazine";
const evidenceToken = Buffer.alloc(32, 9).toString("base64url");
const assignment = { kind: "pitch", input: {} };
const authorization = {
  scope: { project: "alpha", projects: ["alpha"] },
  provider: { endpoint: "https://inference.fixture.invalid/v1", model: "openai/gpt-6.2-sol#medium", revision: "fixture" },
  budget: { maxAssignments: 1, maxCost: 1, maxActiveMs: 60_000 },
  knowledge: [],
};
const output = { pitches: [] };
const usage = { cost: 0.01 };
const assistant = {
  id: "msg_fixture", type: "assistant", time: { completed: 1 }, finish: "stop",
  cost: usage.cost, content: [{ type: "text", text: JSON.stringify(output) }],
};
const recovery = { magazineDirectory, runId, binding: originalBinding };
const input = (onGuardBinding) => ({
  magazineDirectory, runId, deadline: Date.now() + 60_000, evidenceToken, assignment, authorization, onGuardBinding,
});

const activationUnavailable = () => ({ type: "rpc.unavailable" });

function fixture(binding = originalBinding, {
  identity, open, cancel, prompt, waitForRetry, assistantPage = () => ({ data: [assistant] }),
} = {}) {
  const calls = [];
  const cancellations = [];
  const runner = createWickOpenCodeRunner({
    async discover() { return endpoint; },
    async headers() { return {}; },
    async waitForRetry(ms, signal) {
      calls.push("retry-wait");
      await waitForRetry?.(ms, signal);
    },
    async makeClient() {
      return {
        rpc(contract) {
          assert.equal(contract.id, "waystation-wick-magazine");
          return {
            async identity(params, options) {
              calls.push("identity");
              assert.deepEqual(params, {});
              assert.deepEqual(options.location, location);
              await identity?.(options);
              return { binding };
            },
            async open(params, options) {
              calls.push("open");
              assert.equal(params.runID, runId);
              assert.equal(params.binding, binding);
              assert.equal(params.assignment, assignment.kind);
              assert.equal(params.evidenceToken, evidenceToken);
              assert.deepEqual(params.provider, authorization.provider);
              assert.match(params.promptDigest, /^[a-f0-9]{64}$/);
              assert.deepEqual(options.location, location);
              await open?.(options);
              return { sessionID };
            },
            async cancel(params, options) {
              calls.push("cancel");
              cancellations.push(params);
              assert.deepEqual(options.location, location);
              if (params.binding !== binding) throw { type: "guard_unavailable" };
              return cancel ? cancel(options) : {};
            },
          };
        },
        session: {
          async prompt(params) {
            calls.push("prompt");
            assert.equal(params.sessionID, sessionID);
            assert.ok(!params.text.includes(evidenceToken), "the capability must not reach the model");
            await prompt?.();
          },
        },
        experimental: { session: { async wait() {} } },
        message: {
          async list(params) {
            return params.type === "idle" ? { data: [{ outcome: "succeeded" }] } : assistantPage(params);
          },
        },
      };
    },
  });
  return { runner, calls, cancellations };
}

const configDenied = {
  type: "guard_unavailable",
  message: "Fixture configuration overrides the selected model",
};

test("magazine admission deferral redacts the transport cause and reports confirmed bound cleanup", async () => {
  const f = fixture(originalBinding, {
    open() { throw configDenied; },
  });

  await assert.rejects(f.runner(input(async () => {})), (error) => {
    assert.equal(error.code, "WICK_DEFERRED");
    assert.equal(error.cause, undefined);
    assert.equal(error.cleanupConfirmed, true);
    return true;
  });
  assert.deepEqual(f.calls, ["identity", "open", "cancel"]);
  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
});

test("magazine abort during admission retains its reason and confirms cleanup with a fresh signal", async () => {
  const controller = new AbortController();
  const reason = new Error("Fixture producer cancelled during guard admission");
  let cleanupSignal;
  const f = fixture(originalBinding, {
    async open({ signal }) {
      assert.equal(signal, controller.signal);
      await setImmediate();
      controller.abort(reason);
      signal.throwIfAborted();
    },
    cancel({ signal }) {
      cleanupSignal = signal;
      signal.throwIfAborted();
      return {};
    },
  });

  await assert.rejects(f.runner({ ...input(async () => {}), signal: controller.signal }), (error) => {
    assert.equal(error, reason);
    assert.equal(error.cleanupConfirmed, true);
    return true;
  });
  assert.notEqual(cleanupSignal, controller.signal);
  assert.equal(cleanupSignal.aborted, false);
  assert.deepEqual(f.calls, ["identity", "open", "cancel"]);
  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
});

for (const [label, cancel] of [
  ["rejects cancellation", () => { throw { type: "guard_unavailable" }; }],
  ["returns an invalid acknowledgment", () => ({ confirmed: true })],
]) {
  test(`magazine admission does not report confirmed cleanup when the bound guard ${label}`, async () => {
    const f = fixture(originalBinding, { open() { throw configDenied; }, cancel });

    await assert.rejects(f.runner(input(async () => {})), (error) => {
      assert.equal(error.code, "WICK_DEFERRED");
      assert.match(error.message, /did not confirm cleanup/i);
      assert.notEqual(error.cleanupConfirmed, true);
      return true;
    });
    assert.deepEqual(f.calls, ["identity", "open", "cancel"]);
    assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
  });
}

test("magazine runner waits for a cold guard to activate before making one admission", async () => {
  let probes = 0;
  const f = fixture(originalBinding, {
    identity() {
      if (++probes === 1) throw activationUnavailable();
    },
  });
  const result = await f.runner(input(async (binding) => {
    assert.equal(binding, originalBinding);
    f.calls.push("persisted");
  }));

  assert.deepEqual(result, { output, usage });
  assert.deepEqual(f.calls, ["identity", "retry-wait", "identity", "persisted", "open", "prompt", "cancel"]);
  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
});

for (const step of ["open", "prompt"]) {
  test(`magazine runner does not retry ${step} when availability is lost after activation`, async () => {
    let probes = 0;
    const f = fixture(originalBinding, {
      identity() {
        if (++probes === 1) throw activationUnavailable();
      },
      [step]() { throw activationUnavailable(); },
    });

    await assert.rejects(f.runner(input(async () => { f.calls.push("persisted"); })), { code: "WICK_DEFERRED" });
    assert.deepEqual(f.calls, [
      "identity", "retry-wait", "identity", "persisted", "open", ...(step === "prompt" ? ["prompt"] : []), "cancel",
    ]);
    assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
  });
}

test("magazine activation retries are capped even if the clock does not advance", async (t) => {
  t.mock.method(Date, "now", () => 1_000);
  const tripwire = 20;
  let probes = 0;
  const f = fixture(originalBinding, {
    identity() {
      // Make an overlong retry loop fail the test without relying on wall time.
      if (++probes <= tripwire) throw activationUnavailable();
    },
  });

  await assert.rejects(f.runner(input(async () => { f.calls.push("persisted"); })), { code: "WICK_DEFERRED" });
  assert.ok(probes > 1 && probes <= tripwire, `expected bounded identity retries, got ${probes} attempts`);
  assert.equal(f.calls.filter((call) => call === "retry-wait").length, probes - 1);
  assert.ok(f.calls.every((call) => ["identity", "retry-wait"].includes(call)));
});

test("magazine activation stops when its run deadline passes during the retry wait", async (t) => {
  let now = 1_000;
  const deadline = now + 60_000;
  t.mock.method(Date, "now", () => now);
  let probes = 0;
  const f = fixture(originalBinding, {
    identity() {
      if (++probes === 1) throw activationUnavailable();
    },
    waitForRetry() { now = deadline + 1; },
  });

  await assert.rejects(f.runner({
    ...input(async () => { f.calls.push("persisted"); }), deadline,
  }), { code: "WICK_DEFERRED" });
  assert.deepEqual(f.calls, ["identity", "retry-wait"]);
});

test("magazine activation honors abort during the retry wait without admitting a run", async () => {
  const controller = new AbortController();
  const reason = new Error("Fixture producer cancelled while the guard was activating");
  let probes = 0;
  let waitSignal;
  const f = fixture(originalBinding, {
    identity() {
      if (++probes === 1) throw activationUnavailable();
    },
    waitForRetry(_ms, signal) {
      waitSignal = signal;
      controller.abort(reason);
      signal?.throwIfAborted();
    },
  });

  await assert.rejects(f.runner({
    ...input(async () => { f.calls.push("persisted"); }), signal: controller.signal,
  }), reason);
  assert.equal(waitSignal?.reason, reason);
  assert.deepEqual(f.calls, ["identity", "retry-wait"]);
});

test("magazine runner waits for guard binding persistence before opening and binds cleanup", async () => {
  const f = fixture();
  const result = await f.runner(input(async (binding) => {
    f.calls.push("persist-start");
    assert.equal(binding, originalBinding);
    await setImmediate();
    f.calls.push("persisted");
  }));

  assert.deepEqual(result, { output, usage });
  assert.deepEqual(f.calls, ["identity", "persist-start", "persisted", "open", "prompt", "cancel"]);
  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
});

test("magazine runner accounts for unique completed steps across assistant history pages", async () => {
  const first = { ...assistant, cost: 0.125, tokens: { input: 4, output: 5, reasoning: 1, cache: { read: 1, write: 0 } } };
  const tool = {
    ...first, id: "msg_tool", finish: "tool-calls", content: [], cost: 0.25,
    tokens: { input: 7, output: 1, reasoning: 2, cache: { read: 0, write: 2 } },
  };
  const lists = [];
  const f = fixture(originalBinding, {
    assistantPage(params) {
      lists.push(params);
      return params.cursor === "page-two"
        ? { data: [first, tool, { ...tool, id: "msg_unfinished", time: {}, cost: 10 }] }
        : { data: [first], cursor: { next: "page-two" } };
    },
  });
  const settled = [];
  const result = await f.runner({ ...input(async () => {}), onUsage: (amount) => settled.push(amount) });
  assert.deepEqual(result, {
    output, usage: { cost: 0.375, tokens: { input: 11, output: 6, reasoning: 3, cache: { read: 1, write: 2 } } },
  });
  assert.deepEqual(settled, [result.usage]);
  assert.equal(lists.length, 2);
  assert.equal(lists[0].order, "desc");
  assert.equal(Object.hasOwn(lists[1], "order"), false, "cursor requests must not resend order");
  assert.equal(lists[1].cursor, "page-two");
  assert.deepEqual(f.calls, ["identity", "open", "prompt", "cancel"]);
});

test("magazine runner fences a run when an aborted open never acknowledges the new session", async () => {
  const controller = new AbortController();
  const opened = Promise.withResolvers();
  const f = fixture(originalBinding, {
    async open({ signal }) {
      opened.resolve();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    cancel({ signal }) {
      assert.notEqual(signal, controller.signal);
      signal.throwIfAborted();
      return {};
    },
  });
  const pending = f.runner({ ...input(async () => {}), signal: controller.signal });
  await Promise.race([opened.promise, pending.then(() => assert.fail("open must not complete before cancellation"))]);
  const reason = new Error("Cancelled before the guard answered");
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason && error.cleanupConfirmed === true);
  assert.deepEqual(f.calls, ["identity", "open", "cancel"]);
  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
});

test("magazine runner does not open when async guard binding persistence fails", async () => {
  const f = fixture();
  const failure = new Error("Fixture could not persist guard binding");
  await assert.rejects(f.runner(input((binding) => {
    f.calls.push("persist-start");
    assert.equal(binding, originalBinding);
    // Yield without creating an unhandled rejection if the runner drops this promise.
    const persistence = setImmediate().then(() => { throw failure; });
    persistence.catch(() => {});
    return persistence;
  })));

  assert.deepEqual(f.calls.slice(0, 2), ["identity", "persist-start"]);
  assert.ok(!f.calls.includes("open"));
  assert.ok(!f.calls.includes("prompt"));
});

test("magazine recovery sends the persisted binding when confirming cancellation", async () => {
  const f = fixture();
  await f.runner.cancelMagazine(recovery);

  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
  assert.ok(!f.calls.includes("open"));
  assert.ok(!f.calls.includes("prompt"));
});

test("magazine recovery does not accept an unknown-run acknowledgment from a replacement guard", async () => {
  // Discovery still resolves to the same endpoint and directory after replacement.
  const f = fixture(replacementBinding);
  await assert.rejects(f.runner.cancelMagazine(recovery), { code: "WICK_DEFERRED" });

  // The runner can reject before cancel or let the replacement reject the old binding.
  if (f.cancellations.length) {
    assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
  }
  assert.ok(!f.calls.includes("open"));
  assert.ok(!f.calls.includes("prompt"));
});
