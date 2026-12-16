import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { reconcileMagazineRun, runMagazineEditorial } from "../src/magazine-editorial.mjs";
import { charge, editorialPortfolio } from "./wick-magazine-editorial-fixtures.mjs";

const guard = randomUUID();
const sourceTool = "wick_magazine_directory";
const makeRun = (f, options) => f.withProfile(() => runMagazineEditorial({
  store: f.store, dashboardDirectory: f.dashboardDirectory, authorization: f.authorization(), ...options,
}));
const grant = (settle) => ({ maxCost: charge.cost, verify: async () => true, settle });

test("guard approval rechecks the absolute deadline after synchronous authority work", { timeout: 20_000 }, async (t) => {
  const f = editorialPortfolio(t);
  let attempted, disclosed = false, settlement;
  const originalNow = Date.now;
  try {
    const result = await makeRun(f, {
      reserveInference: () => grant(async (fields) => { settlement = fields; }),
      beforeGuardOpen({ deadline }) {
        attempted = true;
        // Simulate a slow synchronous verification. No timer gets a turn here.
        Date.now = () => deadline + 1;
      },
      async runner(turn) {
        await turn.onGuardBinding(guard);
        disclosed = true;
        return { usage: charge, output: { pitches: [] } };
      },
    });
    assert.ok(attempted, "reached the guard admission boundary");
    assert.equal(result.status, "held");
    assert.equal(disclosed, false, "an overdue admission must not resolve just because the timer callback has not run");
    assert.equal(settlement?.disclosed, false);
  } finally {
    Date.now = originalNow;
  }
});

test("reservation arriving after cancellation is settled without any disclosure", { timeout: 20_000 }, async (t) => {
  const f = editorialPortfolio(t);
  const stop = new AbortController();
  const opened = Promise.withResolvers();
  const pendingGrant = Promise.withResolvers();
  const settlement = Promise.withResolvers();
  let dispatches = 0;
  const attempt = makeRun(f, {
    signal: stop.signal,
    async runner() { dispatches++; },
    reserveInference(request) {
      opened.resolve(request);
      return pendingGrant.promise;
    },
  });
  const request = await Promise.race([
    opened.promise, attempt.then(({ status, reason }) => assert.fail(`reservation not requested: ${status}/${reason}`)),
  ]);
  stop.abort();
  await nextTurn();
  pendingGrant.resolve(grant(async (fields) => settlement.resolve(fields)));
  const result = await attempt;
  assert.equal(result.status, "cancelled");
  assert.equal(dispatches, 0);
  const fields = await Promise.race([settlement.promise, delay(750)]);
  assert.ok(fields, "the reservation created after abort still requires settlement");
  assert.deepEqual({ runId: fields.runId, disclosed: fields.disclosed, cleanupConfirmed: fields.cleanupConfirmed },
    { runId: request.runId, disclosed: false, cleanupConfirmed: true });
});

test("failed settlement and a lost guard cleanup acknowledgement hold before the next assignment", { timeout: 40_000 }, async (t) => {
  for (const problem of ["settlement", "cleanup"]) {
    await t.test(problem, async (t) => {
      const f = editorialPortfolio(t);
      const settled = [];
      const cleanup = [];
      const dispatches = [];
      let directory;
      const runner = Object.assign(async (turn) => {
        dispatches.push(turn.assignment.kind);
        await turn.onGuardBinding(guard);
        directory = await turn.investigate(sourceTool, { limit: 8 });
        if (problem === "cleanup") throw new Error("fixture: guard close acknowledgement lost");
        return { usage: charge, output: {
          pitches: [{ project: "alpha", angle: "A fixture pitch", contribution: "Show the first observation." }],
        } };
      }, {
        requiresMagazineReservation: true,
        async cancelDashboard({ runId, binding }) {
          cleanup.push({ runId, binding });
          throw new Error("fixture: guard cleanup cannot be confirmed");
        },
      });
      const result = await makeRun(f, {
        runner,
        reserveInference: () => grant(async (fields) => {
          settled.push(fields);
          if (problem === "settlement") throw new Error("fixture: settlement write failed");
        }),
      });
      assert.equal(directory?.items.length, f.authorization().scope.projects.length, "a real assignment reached the bound guard");
      assert.equal(result.status, "held");
      assert.equal(result.bundle, undefined);
      assert.deepEqual(dispatches, ["pitch"], "an unconfirmed spend or cleanup cannot lead to another disclosure");
      assert.equal(settled.length, 1);
      assert.equal(settled[0].disclosed, true);
      assert.equal(settled[0].cleanupConfirmed, problem !== "cleanup");
      assert.deepEqual(cleanup, problem === "cleanup" ? [{ runId: settled[0].runId, binding: guard }] : []);
      if (problem === "cleanup") {
        const blocked = await makeRun(f, {
          reserveInference: () => grant(async () => {}),
          runner() { assert.fail("a possible live guard must block another assignment"); },
        });
        assert.equal(blocked.status, "held");
        assert.equal(blocked.usage.assignments, 0);
        let reconciled;
        await reconcileMagazineRun({ store: f.store, runner: {
          async cancelDashboard({ runId, binding }) { reconciled = { runId, binding }; },
        } });
        assert.deepEqual(reconciled, cleanup[0], "cleanup must target the original bound run");
      }
    });
  }
});
