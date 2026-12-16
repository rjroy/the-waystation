import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { figure, page, prose } from "./herdr-wick-publication-fixtures.mjs";
import { copy, portfolio } from "./herdr-wick-magazine-fixtures.mjs";
import { approvedProvider, charge } from "./wick-magazine-editorial-fixtures.mjs";

const binding = "d99ed701-4ba7-4c35-9709-284620eb3d05";

export function pressControls(dir) {
  const controlled = (name) => existsSync(join(dir, name));
  const record = (event, fields = {}) => appendFileSync(join(dir, "events"), JSON.stringify({ event, ...fields }) + "\n");
  const wait = async (gate) => {
    const deadline = performance.now() + 12_000;
    while (controlled(gate)) {
      if (performance.now() >= deadline) throw new Error(`Fixture gate timed out: ${gate}`);
      await delay(15);
    }
  };
  return { controlled, record, wait };
}

export function pressRunner(dir) {
  const { controlled, record, wait } = pressControls(dir);
  const runner = async (turn) => {
    if (!turn.assignment) {
      await turn.onGuardBinding?.(binding);
      record("dashboard", { runId: turn.runId });
      return { version: 1, brief: { text: "Legacy Dashboard control", refs: ["alpha"] }, blocks: [] };
    }
    const { assignment: { kind, input }, authorization: { provider }, runId, investigate } = turn;
    try {
      await turn.onGuardBinding(binding);
      record("inference", { kind, runId, provider });
      const [first, second] = ["alpha", "beta"];
      let output;
      if (kind === "pitch") {
        const directory = await investigate("wick_magazine_directory", { limit: 8 });
        assert.deepEqual(directory.items.map(({ project }) => project).sort(), [...turn.authorization.scope.projects].sort());
        if (controlled("pitch-issues.json")) {
          const issues = JSON.parse(readFileSync(join(dir, "pitch-issues.json"), "utf8"));
          for (const { id, project, name } of issues) {
            const result = await investigate("wick_dashboard_issue", { id, project });
            assert.match(result?.ref ?? "", /^source-/);
            assert.ok(result.excerpt.includes(name), "test issue reached the actual guarded investigation");
            record("issue-observed", { id });
          }
        }
        if (controlled("pitch-knowledge.json")) {
          const queries = JSON.parse(readFileSync(join(dir, "pitch-knowledge.json"), "utf8"));
          for (const { query, paths } of queries) {
            const result = await investigate("wick_magazine_knowledge_index", { project: "dormant", query, limit: 8 });
            assert.deepEqual(result?.items?.map(({ path }) => path).sort(), paths.toSorted());
            assert.ok(result.items.every(({ reviewDigest }) => /^[a-f0-9]{64}$/.test(reviewDigest)));
            record("knowledge-index-observed", { query, paths });
          }
        }
        await wait("hold-pitch"); // Deliberately ignore abort to exercise stale completion fencing.
        const pitches = [{ project: first, angle: copy.short, contribution: "An observation about reading." }];
        if (!controlled("standalone") && turn.authorization.scope.projects.includes(second)) {
          pitches.push({ project: second, angle: copy.feature, contribution: "A separate discovery about restoration." });
        }
        output = { pitches };
      } else if (kind === "commission") {
        output = { candidateIds: input.candidates.map(({ id }) => id) };
      } else if (kind === "article") {
        const { id, project, angle } = input.candidate;
        const source = portfolio[project];
        // The PATH shim delays the next real synchronous eligible-files Git query.
        if (controlled("slow-investigation") && project === "alpha") writeFileSync(join(dir, "slow-next-git"), "");
        const result = await investigate("wick_dashboard_read", { project, path: source.path });
        assert.match(result?.ref ?? "", /^source-/);
        assert.ok(result.excerpt.includes(source.excerpt));
        const document = page({ type: "heading", text: angle }, prose("fact", source.excerpt, [result.ref]),
          ...(project === "alpha" ? [{ ...figure("Movement in the margin"), refs: [result.ref] }] : []));
        output = { candidateId: id, pages: [{ document }] };
      } else if (kind === "review") {
        const { id: candidateId, revision, pages: [{ pageId, digest }] } = input.candidate;
        const receipts = [];
        let cursor;
        do {
          const result = await investigate("wick_magazine_draft_page", {
            candidateId, revision, pageId, limit: 8, ...(cursor ? { cursor } : {}),
          });
          assert.ok(result?.receipt);
          receipts.push(result.receipt);
          cursor = result.cursor;
        } while (cursor);
        output = { candidateId, revision, pageDigests: [digest], receipts, decision: "accept", reason: "The source supports the observation." };
      } else {
        assert.equal(kind, "select");
        output = { slateRevision: input.slateRevision, decision: input.slate.length === 1 ? "standalone" : "issue",
          order: input.slate.map(({ id }) => id), reason: "The selected pieces stand on their own." };
      }
      return { output, usage: charge };
    } catch (error) {
      if (error instanceof assert.AssertionError) record("fixture-error", { message: error.message });
      throw error;
    }
  };
  runner.requiresMagazineReservation = true;
  runner.cancelDashboard = async ({ runId, binding: received }) => {
    assert.equal(received, binding);
    record("guard-cleanup", { runId });
    if (controlled("lose-cleanup")) throw new Error("Fixture guard cleanup acknowledgement lost");
  };
  return runner;
}

export function pressReservation(dir) {
  const { controlled, record, wait } = pressControls(dir);
  return async ({ runId, provider, maxCost }) => {
    record("reservation-attempt", { runId, provider, maxCost });
    if (controlled("provider-unavailable") || maxCost < charge.cost ||
        !Object.entries(approvedProvider).every(([key, value]) => provider[key] === value)) {
      throw new Error("Fixture cannot authorize this provider or cost");
    }
    if (controlled("lose-grant-ack")) {
      record("grant-created", { runId, maxCost: charge.cost });
      throw new Error("Fixture provider created a reservation but the acknowledgement was lost");
    }
    return {
      maxCost: charge.cost,
      async verify() {
        if (controlled("hold-verification")) {
          record("verifying-grant", { runId });
          await wait("hold-verification");
        }
        return !controlled("provider-unavailable");
      },
      async settle({ cost, disclosed, cleanupConfirmed }) {
        record("settled", { runId, cost, disclosed, cleanupConfirmed });
        if (controlled("hold-settlement")) await wait("hold-settlement");
        if (controlled("lose-settlement")) throw new Error("Fixture settlement acknowledgement lost");
        if (controlled("arm-after-pitch")) {
          // The pitch is the first settlement. Its next real dependency read
          // is between durable checkpoint and the commission reservation.
          writeFileSync(join(dir, "verification-gate"), "");
        }
      },
    };
  };
}

export function pressClock(dir) {
  return () => Number(readFileSync(join(dir, "clock"), "utf8"));
}
