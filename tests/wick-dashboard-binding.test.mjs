import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWickOpenCodeRunner } from "../src/wick-opencode.mjs";

const dashboardDirectory = "/fixture/host-owned/dashboard";
const location = { directory: dashboardDirectory };
const runId = "51fb87ee-c65d-4672-9207-cfd1fc538163";
const originalBinding = "69011442-acf0-42e0-948f-abd3f223ef12";
const replacementBinding = "bc30992a-dcc6-40ea-b3d6-1bfc822a7715";
const endpoint = { url: "http://fixture-wick.invalid" };
const sessionID = "ses_fixture_dashboard";
const evidence = {
  projects: [{ project: "alpha" }],
  issues: [{ id: "alpha-1", project: "alpha", name: "Fixture issue" }],
  series: [],
};
const document = {
  version: 1,
  brief: { text: "Fixture briefing.", refs: ["alpha-1"] },
  blocks: [],
};
const recovery = { dashboardDirectory, runId, binding: originalBinding };
const input = (onGuardBinding) => ({
  dashboardDirectory, runId, deadline: Date.now() + 60_000, evidence, onGuardBinding,
});

const activationUnavailable = () => ({ type: "rpc.unavailable" });

function fixture(binding = originalBinding, { identity, open, cancel, prompt, waitForRetry } = {}) {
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
          assert.equal(contract.id, "waystation-wick-dashboard");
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
              assert.deepEqual(options.location, location);
              await open?.(options);
              return { sessionID };
            },
            async cancel(params, options) {
              calls.push("cancel");
              cancellations.push(params);
              assert.deepEqual(options.location, location);
              // Model the old unknown-run acknowledgment when no binding is sent.
              if (params.binding !== undefined && params.binding !== binding) {
                throw { type: "guard_unavailable" };
              }
              return cancel ? cancel(options) : {};
            },
          };
        },
        session: {
          async prompt(params) {
            calls.push("prompt");
            assert.equal(params.sessionID, sessionID);
            await prompt?.();
          },
        },
        experimental: { session: { async wait() {} } },
        message: {
          async list({ type }) {
            return type === "idle"
              ? { data: [{ outcome: "succeeded" }] }
              : { data: [{ time: { completed: 1 }, finish: "stop",
                content: [{ type: "text", text: JSON.stringify(document) }] }] };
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

test("Dashboard admission deferral retains its cause and reports confirmed bound cleanup", async () => {
  const f = fixture(originalBinding, {
    open() { throw configDenied; },
  });

  await assert.rejects(f.runner(input(async () => {})), (error) => {
    assert.equal(error.code, "WICK_DEFERRED");
    assert.equal(error.cause, configDenied);
    assert.equal(error.cleanupConfirmed, true);
    return true;
  });
  assert.deepEqual(f.calls, ["identity", "open", "cancel"]);
  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
});

test("Dashboard abort during admission retains its reason and confirms cleanup with a fresh signal", async () => {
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
  test(`Dashboard admission does not report confirmed cleanup when the bound guard ${label}`, async () => {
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

test("Dashboard runner waits for a cold guard to activate before making one admission", async () => {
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

  assert.deepEqual(result, document);
  assert.deepEqual(f.calls, ["identity", "retry-wait", "identity", "persisted", "open", "prompt", "cancel"]);
  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
});

for (const step of ["open", "prompt"]) {
  test(`Dashboard runner does not retry ${step} when availability is lost after activation`, async () => {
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

test("Dashboard activation retries are capped even if the clock does not advance", async (t) => {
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

test("Dashboard activation stops when its run deadline passes during the retry wait", async (t) => {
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

test("Dashboard activation honors abort during the retry wait without admitting a run", async () => {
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

test("Dashboard runner waits for guard binding persistence before opening and binds cleanup", async () => {
  const f = fixture();
  const result = await f.runner(input(async (binding) => {
    f.calls.push("persist-start");
    assert.equal(binding, originalBinding);
    await setImmediate();
    f.calls.push("persisted");
  }));

  assert.deepEqual(result, document);
  assert.deepEqual(f.calls, ["identity", "persist-start", "persisted", "open", "prompt", "cancel"]);
  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
});

test("Dashboard runner does not open when async guard binding persistence fails", async () => {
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

test("Dashboard recovery sends the persisted binding when confirming cancellation", async () => {
  const f = fixture();
  await f.runner.cancelDashboard(recovery);

  assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
  assert.ok(!f.calls.includes("open"));
  assert.ok(!f.calls.includes("prompt"));
});

test("Dashboard recovery does not accept an unknown-run acknowledgment from a replacement guard", async () => {
  // Discovery still resolves to the same endpoint and directory after replacement.
  const f = fixture(replacementBinding);
  await assert.rejects(f.runner.cancelDashboard(recovery), { code: "WICK_DEFERRED" });

  // The runner can reject before cancel or let the replacement reject the old binding.
  if (f.cancellations.length) {
    assert.deepEqual(f.cancellations, [{ runID: runId, binding: originalBinding }]);
  }
  assert.ok(!f.calls.includes("open"));
  assert.ok(!f.calls.includes("prompt"));
});
