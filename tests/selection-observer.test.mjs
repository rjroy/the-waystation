import assert from "node:assert/strict";
import test from "node:test";
import { createSelectionObserver } from "../src/selection-observer.mjs";

const terminal = { coreId: "core-test", terminalId: "terminal-test" };
const publisherId = "publisher-test";
const session = (sessionID) => ({ type: "session", sessionID });
const turn = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture(t, overrides = {}) {
  let route = { type: "home" };
  let time = 0;
  const reports = [];
  const observer = createSelectionObserver({
    readRoute: () => route,
    resolveTerminal: async () => terminal,
    publish: async (report) => { reports.push(report); },
    now: () => time,
    renewMs: 1000,
    publisherId,
    ...overrides,
  });
  t.after(() => observer.dispose());
  return {
    ...observer,
    reports,
    route: (value) => { route = value; },
    time: (value) => { time = value; },
  };
}

function assertReports(reports, sessions) {
  assert.deepEqual(reports.map((report) => report.sessionId), sessions);
  for (const [index, report] of reports.entries()) {
    assert.deepEqual(Object.keys(report).sort(), ["coreId", "publisherId", "sequence", "sessionId", "terminalId"]);
    assert.equal(report.coreId, terminal.coreId);
    assert.equal(report.terminalId, terminal.terminalId);
    assert.equal(report.publisherId, publisherId);
    assert.ok(Number.isSafeInteger(report.sequence));
    if (index) assert.ok(report.sequence > reports[index - 1].sequence);
  }
}

test("reports session changes and clears once on leaving a session", async (t) => {
  const f = fixture(t);
  f.route(session("A"));
  await f.poll();
  f.route(session("B"));
  await f.poll();
  f.route({ type: "home" });
  await f.poll();
  f.route({ type: "plugin", name: "example" });
  await f.poll();
  assertReports(f.reports, ["A", "B", null]);
});

test("renews an unchanged session only after the renewal interval, never home", async (t) => {
  const f = fixture(t);
  f.route(session("A"));
  await f.poll();
  f.time(999);
  await f.poll();
  assertReports(f.reports, ["A"]);
  f.time(1000);
  await f.poll();
  assertReports(f.reports, ["A", "A"]);
  f.route({ type: "home" });
  await f.poll();
  f.time(10000);
  await f.poll();
  assertReports(f.reports, ["A", "A", null]);
});

test("does not report without a verified terminal identity", async (t) => {
  let identity = null;
  const f = fixture(t, { resolveTerminal: async () => identity });
  f.route(session("A"));
  await f.poll();
  assert.deepEqual(f.reports, []);
  identity = terminal;
  await f.poll();
  assertReports(f.reports, ["A"]);
});

test("an unknown route invalidates a session awaiting terminal verification", async (t) => {
  const identity = deferred();
  let route = session("A");
  let resolutions = 0;
  const f = fixture(t, {
    readRoute: () => {
      if (route instanceof Error) throw route;
      return route;
    },
    resolveTerminal: () => ++resolutions === 1 ? identity.promise : Promise.resolve(terminal),
  });
  const first = Promise.resolve(f.poll());
  route = new Error("route unavailable");
  const unknown = Promise.resolve(f.poll());
  identity.resolve(terminal);
  await Promise.all([first, unknown]);
  assert.deepEqual(f.reports, []);
  route = session("B");
  await f.poll();
  assertReports(f.reports, ["B"]);
});

test("unknown routes neither clear nor renew a selection, but home clears it", async (t) => {
  let route = session("A");
  const f = fixture(t, {
    readRoute: () => {
      if (route instanceof Error) throw route;
      return route;
    },
  });
  await f.poll();
  f.time(10000);
  for (const unknown of [undefined, {}, { type: "session" }, new Error("route unavailable")]) {
    route = unknown;
    await f.poll();
    assertReports(f.reports, ["A"]);
  }
  route = { type: "home" };
  await f.poll();
  assertReports(f.reports, ["A", null]);
});

test("serializes delivery and coalesces intermediate routes to the latest", async (t) => {
  const first = deferred();
  const reports = [];
  let active = 0;
  let maxActive = 0;
  const f = fixture(t, {
    publish: async (report) => {
      reports.push(report);
      active++;
      maxActive = Math.max(maxActive, active);
      try { if (reports.length === 1) await first.promise; }
      finally { active--; }
    },
  });
  f.route(session("A"));
  const pending = Promise.resolve(f.poll());
  await turn();
  f.route(session("B"));
  const second = Promise.resolve(f.poll());
  f.route(session("C"));
  const third = Promise.resolve(f.poll());
  await turn();
  assert.equal(reports.length, 1);
  first.resolve();
  await Promise.all([pending, second, third]);
  await f.poll();
  await turn();
  assert.equal(maxActive, 1);
  assertReports(reports, ["A", "C"]);
});

test("offline retry sends only the latest route and disposal stops reporting", async (t) => {
  const first = deferred();
  const reports = [];
  const f = fixture(t, {
    publish: async (report) => {
      reports.push(report);
      if (reports.length === 1) await first.promise;
    },
  });
  f.route(session("A"));
  const pending = Promise.resolve(f.poll()).catch(() => {});
  await turn();
  f.route(session("B"));
  const second = Promise.resolve(f.poll()).catch(() => {});
  f.route(session("C"));
  const third = Promise.resolve(f.poll()).catch(() => {});
  first.reject(new Error("offline"));
  await Promise.all([pending, second, third]);
  await f.poll();
  await turn();
  assertReports(reports, ["A", "C"]);
  f.dispose();
  f.route({ type: "home" });
  f.time(10000);
  await f.poll();
  assertReports(reports, ["A", "C"]);
});
