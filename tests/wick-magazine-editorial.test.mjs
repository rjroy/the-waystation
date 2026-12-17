import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";
import { validateMagazineBundle } from "../src/magazine-document.mjs";
import { figure, page, prose } from "./herdr-wick-publication-fixtures.mjs";
import { copy, magazineScope, portfolio, privateSentinel, unsupportedConnection } from "./herdr-wick-magazine-fixtures.mjs";
import {
  charge, editorialPortfolio, guide, inputCap, knowledgeSecret, recordingRunner, unreviewed,
} from "./wick-magazine-editorial-fixtures.mjs";

async function editorialHost() {
  const path = new URL("../src/magazine-editorial.mjs", import.meta.url);
  try { await access(path); }
  catch (error) {
    if (error.code === "ENOENT") assert.fail("Missing phase 2 capability: a host that runs bounded magazine assignments");
    throw error;
  }
  const { runMagazineEditorial } = await import(path);
  assert.equal(typeof runMagazineEditorial, "function", "The pilot needs a direct host entry point, not a live read route");
  return runMagazineEditorial;
}

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const directory = "wick_magazine_directory";
const knowledgeIndex = "wick_magazine_knowledge_index";
const draftPage = "wick_magazine_draft_page";
const checkoutRead = "wick_dashboard_read";
const knowledgeRead = "wick_dashboard_knowledge";
const titleFor = { alpha: copy.short, beta: copy.feature, dormant: copy.secondPage };
const pitch = (project, angle, contribution = "Give the reader a distinct discovery.") =>
  ({ project, angle, contribution });

function evidence(reply) {
  assert.match(reply?.ref ?? "", /^source-/);
  assert.equal(typeof reply.excerpt, "string");
  return reply;
}

function denied(reply) {
  assert.ok(reply?.error, `unexpected allowance: ${JSON.stringify(reply)}`);
  assert.ok(!reply.ref && !reply.excerpt && !reply.items);
}

function privateCopy(value) {
  const text = JSON.stringify(value);
  for (const marker of [privateSentinel, knowledgeSecret]) assert.ok(!text.includes(marker), marker);
}

async function paged(read, request, { dropLast = false } = {}) {
  const items = [];
  const seen = new Set();
  const receipts = [];
  let cursor;
  do {
    const result = await read({ ...request, ...(cursor === undefined ? {} : { cursor }) });
    assert.ok(Array.isArray(result?.items), JSON.stringify(result));
    assert.ok(!result.ref, "a handoff page is not evidence");
    assert.ok(bytes(result) <= 16 * 1024, "one guarded tool response must fit");
    privateCopy(result);
    if (dropLast && !result.cursor) {
      assert.ok(seen.size > 0 && result.items.some(({ kind }) => kind === "source"),
        "a nonempty final window reached the transport but not the reviewer");
      return { items, pages: seen.size, receipts, dropped: true };
    }
    items.push(...result.items);
    if (result.receipt !== undefined) {
      assert.equal(typeof result.receipt, "string");
      assert.ok(result.receipt && !receipts.includes(result.receipt), "each delivered window has its own opaque receipt");
      receipts.push(result.receipt);
    }
    cursor = result.cursor ?? undefined;
    if (cursor !== undefined) {
      assert.equal(typeof cursor, "string");
      assert.ok(!seen.has(cursor), "paging never repeats a continuation");
      seen.add(cursor);
      assert.ok(seen.size < 20, "fixture paging must terminate within one turn's call limit");
    }
  } while (cursor !== undefined);
  return { items, pages: seen.size + 1, receipts };
}

function script(f, options = {}) {
  const {
    projects = ["alpha", "beta"], big = false, thin = false, revise = false, staleVerdict = false,
    staleSelection = false, incompleteReview = false, unsupported = false, afterRead,
    overflow = false, checkDiscovery = false, foreignRef, droppedReview = false, excludedKnowledge = [],
    dropEvidence = () => false, extraPage = false,
  } = options;
  const refs = new Map();
  const documents = new Map();
  const reviews = [];
  const run = recordingRunner(async ({ assignment: { kind, input }, investigate, authorization, runId, deadline,
    evidenceToken, signal }) => {
    assert.ok(bytes(input) <= inputCap, `${kind} input exceeds the 32 KiB UTF-8 cap`);
    assert.ok(Number.isSafeInteger(deadline) && deadline > Date.now() && deadline - Date.now() <= 300_000);
    assert.match(evidenceToken, /^[\w-]{43}$/);
    assert.equal(signal.aborted, false);
    assert.ok(!JSON.stringify(input).includes(evidenceToken), "never put the capability in model-visible instructions");
    assert.ok(!JSON.stringify(input).includes(f.store), "filesystem routing is not model input");
    privateCopy(input);
    switch (kind) {
      case "pitch": {
        const view = await paged((args) => investigate(directory, args), { limit: 2 });
        if (authorization.scope.projects.length > 2) assert.ok(view.pages > 1);
        assert.deepEqual(view.items.map(({ project }) => project).sort(), [...authorization.scope.projects].sort());
        if (authorization.scope.projects.includes("silent")) {
          assert.match(view.items.find(({ project }) => project === "silent")?.state ?? "",
            /unknown|unexamined|unavailable|missing|no_sources/);
        }
        if (authorization.scope.project !== null) denied(await investigate(knowledgeIndex, { project: "dormant" }));
        if (checkDiscovery) {
          for (const path of excludedKnowledge) denied(await investigate(knowledgeRead, { project: "dormant", path }));
          const index = await paged((args) => investigate(knowledgeIndex, args), { project: "dormant", limit: 1 });
          const leakedPaths = index.items.filter(({ path }) => excludedKnowledge.includes(path))
            .map(({ path }) => Buffer.byteLength(path) > 512 ? "path over 512 bytes" : path);
          assert.deepEqual(leakedPaths, [], "discovery must not name paths that the read policy denies");
          assert.equal(index.items.length, 1, "only reviewed items in the explicit pilot allowlist are discoverable");
          const [{ path, reviewDigest }] = index.items;
          assert.equal(path, guide);
          assert.match(reviewDigest, /^[a-f0-9]{64}$/);
          assert.match(evidence(await investigate(knowledgeRead, { project: "dormant", path })).excerpt, /untouched source copy/);
          const redacted = await paged((args) => investigate(knowledgeIndex, args),
            { project: "dormant", query: knowledgeSecret });
          assert.deepEqual(redacted.items, [], "the secret must not be searchable through match metadata");
          for (const path of [unreviewed, f.omittedReviewed]) denied(await investigate(knowledgeRead, { project: "dormant", path }));
          for (const project of ["global", "outside"]) {
            denied(await investigate(knowledgeRead, { project, path }));
            denied(await investigate(knowledgeIndex, { project }));
          }
        }
        if (overflow) return { pitches: Array.from({ length: 40 }, (_, index) =>
          pitch("alpha", `Alternative ${index} ${"é".repeat(200)}`, `An angle ${"é".repeat(250)}.`)) };
        if (thin) return { pitches: [] };
        return { pitches: [...projects.map((project) => pitch(project, titleFor[project])),
          pitch("alpha", unsupportedConnection, "A tentative link, not yet supported by either project.")] };
      }
      case "commission": {
        const candidates = input.candidates.filter(({ angle }) => !angle.includes(unsupportedConnection));
        assert.equal(candidates.length, projects.length);
        for (const candidate of candidates) assert.ok(candidate.id, "the host assigns candidate IDs");
        return { candidateIds: candidates.map(({ id }) => id) };
      }
      case "article": {
        const { candidate } = input;
        const { project, id, angle } = candidate;
        assert.ok(projects.includes(project), JSON.stringify(candidate));
        denied(await investigate(checkoutRead, { project: "outside", path: portfolio.alpha.path }));
        denied(await investigate(checkoutRead, { project: project === "alpha" ? "beta" : "alpha", path: portfolio.alpha.path }));
        let record;
        if (project === "dormant") {
          const index = await paged((args) => investigate(knowledgeIndex, args), { project });
          assert.equal(index.items.length, 1, "a dormant project can find its reviewed sources without a path guess");
          record = evidence(await investigate(knowledgeRead, { project, path: index.items[0].path }));
        } else {
          record = evidence(await investigate(checkoutRead, { project, path: portfolio[project].path }));
        }
        const ref = unsupported ? "source-invented-link" : foreignRef?.(refs, project) ?? record.ref;
        refs.set(project, { ...record, runId, evidenceToken });
        await afterRead?.({ project, record, investigate });
        const text = unsupported ? unsupportedConnection : record.excerpt;
        const revising = documents.has(id);
        const revisionCopy = (revising ? "Revised: " : "") + text;
        const tail = big ? Array.from({ length: 29 }, (_, i) =>
          prose("imagination", `Draft detail ${i}: ${"é".repeat(650)}.`, [])) : [];
        const heading = { type: "heading", text: angle };
        const document = dropEvidence(project, revising)
          ? page(heading, prose("imagination", "Imagine another path through the story.", []))
          : page(heading, prose("fact", revisionCopy, [ref]),
            ...(project === "alpha" ? [{ ...figure("Movement in the margin"), refs: [ref] }] : []), ...tail);
        if (big) assert.ok(bytes(document) > inputCap && bytes(document) < 64 * 1024);
        documents.set(id, document);
        const pages = [{ document }];
        if (extraPage && project === "alpha") pages.push({ document: page({ type: "heading", text: "Interlude" }) });
        return { candidateId: id, pages };
      }
      case "review": {
        const { candidate } = input;
        const [{ pageId, digest }] = candidate.pages;
        const { id: candidateId, revision } = candidate;
        const earlier = reviews.find((entry) => entry.candidateId === candidateId);
        assert.ok(pageId && digest && revision !== undefined);
        const address = { candidateId, revision, pageId, limit: 5 };
        denied(await investigate(draftPage, { ...address, pageId: "not-host-issued" }));
        denied(await investigate(draftPage, { ...address, candidateId: "not-host-issued" }));
        if (earlier) {
          assert.notEqual(earlier.revision, revision, "a changed draft reopens review at a new revision");
          denied(await investigate(draftPage, { ...address, revision: earlier.revision }));
        }
        const receipts = [];
        if (incompleteReview) {
          const first = await investigate(draftPage, address);
          assert.ok(first.cursor, "the reviewer has seen only the first window of the draft");
          if (first.receipt !== undefined) receipts.push(first.receipt);
        } else {
          const inspection = await paged((args) => investigate(draftPage, args), address, { dropLast: droppedReview });
          const body = JSON.stringify(inspection.items);
          if (droppedReview) {
            assert.ok(inspection.dropped);
            assert.match(body, /Draft detail 0:/);
            assert.doesNotMatch(body, /Draft detail 28:/, "the last window never reached the reviewer");
          } else if (!dropEvidence(candidate.project, !!earlier)) {
            assert.ok(body.includes(projectExcerpt(candidate.project)), "review sees source excerpts with the retained draft");
          }
          if (big && !droppedReview) {
            assert.ok(inspection.pages > 1);
            assert.match(body, /Draft detail 0:/);
            assert.match(body, /Draft detail 28:/);
          }
          assert.ok(!body.includes(refs.get(candidate.project).evidenceToken));
          assert.ok(inspection.items.every((item) => !item.ref), "private inspection items cannot mint evidence refs");
          receipts.push(...inspection.receipts);
          for (const extra of candidate.pages.slice(1)) {
            const window = await paged((args) => investigate(draftPage, args), { ...address, pageId: extra.pageId });
            assert.ok(!window.items.some(({ kind }) => kind === "source"), "interlude has no citations of its own");
            receipts.push(...window.receipts);
          }
        }
        const verdict = {
          candidateId, revision: staleVerdict && earlier ? earlier.revision : revision,
          pageDigests: staleVerdict && earlier ? earlier.pageDigests : candidate.pages.map((entry) => entry.digest),
          decision: revise && !earlier ? "revise" : "accept",
          reason: revise && !earlier ? "Lead with the discovery." : "The factual copy is supported by the original source.",
          ...(receipts.length ? { receipts } : {}),
        };
        reviews.push(verdict);
        return verdict;
      }
      case "select": {
        assert.equal(input.slate.length, projects.length + 1, "selection sees the complete slate, including the deferred lead");
        const uncommissioned = input.slate.find(({ angle }) => angle === unsupportedConnection);
        assert.ok(uncommissioned && uncommissioned.pages.length === 0);
        const selected = projects.map((project) => input.slate.find((entry) => entry.angle === titleFor[project]));
        for (const candidate of selected) {
          assert.ok(candidate.id && candidate.angle && candidate.contribution && candidate.pages.length && candidate.reviewState);
        }
        return { slateRevision: staleSelection ? "unseen-slate" : input.slateRevision,
          decision: selected.length === 1 ? "standalone" : "issue",
          order: selected.map(({ id }) => id), reason: "These reads stand on their own." };
      }
      default: assert.fail(`unexpected assignment ${kind}`);
    }
  });
  return { ...run, refs, reviews, documents };
}

const projectExcerpt = (project) => portfolio[project].excerpt;

async function pilot(t, options = {}, authorize = (f) => f.authorization(), signal) {
  const runMagazineEditorial = await editorialHost();
  const f = editorialPortfolio(t);
  const run = script(f, typeof options === "function" ? options(f) : options);
  const authorization = authorize(f);
  const result = await f.withProfile(() => runMagazineEditorial({
    store: f.store, dashboardDirectory: f.dashboardDirectory, authorization, runner: run.runner, signal,
  }));
  assert.deepEqual(run.faults, [], "host rejection must not hide a broken recording runner expectation");
  return { ...run, f, authorization, result };
}

function hold(result) {
  assert.equal(result.status, "held", JSON.stringify(result).slice(0, 256));
  assert.ok(!result.bundle, "an incomplete issue cannot become a bundle");
}

test("the guarded editorial host develops independent stories and hands only selected V2 pages to the validator",
  { timeout: 30_000 }, async (t) => {
    const { result, turns, refs, authorization } = await pilot(t, { big: true, checkDiscovery: true, extraPage: true });
    assert.equal(result.status, "ready");
    const { bundle } = result;
    assert.ok(validateMagazineBundle(bundle));
    assert.deepEqual(bundle.manifest.scope, magazineScope);
    assert.deepEqual(bundle.manifest.stories.map(({ title }) => title), [copy.short, copy.feature]);
    for (const project of ["alpha", "beta"]) {
      const story = bundle.manifest.stories.find(({ title }) => title === titleFor[project]);
      const [record] = bundle.pages.filter(({ storyId }) => storyId === story.storyId);
      assert.deepEqual(Object.keys(record.evidence.sources), [refs.get(project).ref]);
      assert.match(record.evidence.sources[refs.get(project).ref].excerpt, /readers noticed|damaged backups/);
    }
    const interlude = bundle.pages.find(({ document }) => document.children[0].text === "Interlude");
    assert.ok(interlude, "a sourced story may include a navigation or imagination page with no citations");
    assert.deepEqual(interlude.evidence.sources, {});
    const published = JSON.stringify(bundle);
    assert.ok(!published.includes(unsupportedConnection));
    privateCopy(bundle);
    assert.equal(turns[0].assignment.kind, "pitch");
    assert.equal(turns[1].assignment.kind, "commission");
    assert.equal(turns.at(-1).assignment.kind, "select");
    assert.equal(turns.filter(({ assignment }) => assignment.kind === "article").length, 2);
    assert.equal(turns.filter(({ assignment }) => assignment.kind === "review").length, 2);
    assert.equal(new Set(turns.map(({ runId }) => runId)).size, turns.length);
    assert.equal(new Set(turns.map(({ evidenceToken }) => evidenceToken)).size, turns.length);
    for (const turn of turns) {
      assert.deepEqual(turn.authorization, authorization);
      assert.ok(!published.includes(turn.evidenceToken));
    }
    denied(await turns.find(({ assignment }) => assignment.kind === "article")
      .investigate(checkoutRead, { project: "alpha", path: portfolio.alpha.path }));
    assert.equal(result.usage.assignments, turns.length);
    assert.equal(result.usage.cost, turns.length * charge.cost);
  });

test("the pilot holds rather than padding thin coverage or trimming an oversized slate", { timeout: 60_000 }, async (t) => {
  for (const [label, options] of [["thin portfolio", { thin: true }], ["over 32 KiB", { overflow: true }]]) {
    await t.test(label, async (t) => {
      const { result, turns } = await pilot(t, options);
      hold(result);
      assert.deepEqual(turns.map(({ assignment }) => assignment.kind), ["pitch"]);
    });
  }
});

test("a pinned pilot receives no portfolio handoff and cannot open sources in a different project",
  { timeout: 30_000 }, async (t) => {
    const scope = { project: "alpha", projects: ["alpha"] };
    const { result, turns } = await pilot(t, { projects: ["alpha"] }, (f) => f.authorization({ scope }));
    assert.equal(result.status, "standalone");
    assert.ok(validateMagazineBundle(result.bundle));
    assert.deepEqual(result.bundle.manifest.scope, scope);
    assert.ok(turns.every(({ assignment: { input } }) => !/Cold Store|Field Archive|Silent Project/.test(JSON.stringify(input))));
  });

test("a pinned observation read stays scoped even when another project has issues", { timeout: 30_000 }, async (t) => {
  const observationTool = "wick_dashboard_observations";
  const ownName = "Alpha observed a change in reading order";
  const { result } = await pilot(t, (f) => {
    const own = f.issue("create", { project: "alpha", type: "task", status: "observation", name: ownName });
    const outside = f.issue("create", {
      project: "beta", type: "task", status: "observation", name: privateSentinel,
    });
    return { projects: ["alpha"], async afterRead({ investigate }) {
      denied(await investigate(observationTool, { project: "beta" }));
      const record = evidence(await investigate(observationTool, { project: "alpha" }));
      assert.equal(record.project, "alpha");
      assert.ok(record.excerpt.includes(own.id) && record.excerpt.includes(ownName));
      assert.ok(!record.excerpt.includes(outside.id));
      privateCopy(record);
    } };
  }, (f) => f.authorization({ scope: { project: "alpha", projects: ["alpha"] } }));
  assert.equal(result.status, "standalone");
});

test("reviewed knowledge discovery follows the known-path disclosure policy", { timeout: 30_000 }, async (t) => {
  const disallowed = ["workshop/credentials.md", `${"a".repeat(175)}/${"b".repeat(175)}/${"c".repeat(175)}.md`];
  assert.ok(Buffer.byteLength(disallowed[1]) > 512);
  const { result } = await pilot(t, (f) => {
    for (const path of disallowed) f.review("dormant", path, "Fixture reviewed repair instructions");
    return { checkDiscovery: true, excludedKnowledge: disallowed };
  }, (f) => f.authorization({
    knowledge: [...f.authorization().knowledge, ...disallowed.map((path) => ({ project: "dormant", path }))],
  }));
  assert.equal(result.status, "ready", "ordinary reviewed knowledge still works");
});

test("the host rejects forged and mixed-run evidence, incomplete review and stale slate decisions",
  { timeout: 100_000 }, async (t) => {
    for (const [label, options] of [
      ["unsupported claim and fake evidence", { unsupported: true }],
      ["a valid citation from another assignment", { foreignRef: (refs, project) => project === "beta" ? refs.get("alpha")?.ref : undefined }],
      ["unseen draft windows", { big: true, incompleteReview: true }],
      ["verdict for a slate the editor was not given", { staleSelection: true }],
    ]) {
      await t.test(label, async (t) => {
        const { result, turns } = await pilot(t, options);
        hold(result);
        assert.ok(turns.some(({ assignment }) => assignment.kind === "article"), "failure must follow a real composition attempt");
      });
    }
  });

test("admitting the final review window at the authority does not prove delivery to the reviewer",
  { timeout: 30_000 }, async (t) => {
    const { result, turns, reviews } = await pilot(t, { projects: ["alpha"], big: true, droppedReview: true });
    assert.equal(reviews.length, 1, "the reviewer still returned an accept verdict for the advertised digest");
    assert.equal(reviews[0].decision, "accept");
    hold(result);
    assert.ok(!turns.some(({ assignment }) => assignment.kind === "select"), "the partial verdict must not reach selection");
  });

test("research that leaves no cited evidence in the final story cannot qualify for publication",
  { timeout: 60_000 }, async (t) => {
    for (const [label, options] of [
      ["an evidence-free story in an otherwise sourced issue", { dropEvidence: (project) => project === "beta" }],
      ["a revision that removed the earlier citations", {
        projects: ["alpha"], revise: true, dropEvidence: (_project, revising) => revising,
      }],
    ]) {
      await t.test(label, async (t) => {
        const { result, turns, refs } = await pilot(t, options);
        const project = options.revise ? "alpha" : "beta";
        assert.ok(refs.has(project), "the composing run really did retrieve a source");
        assert.equal(turns.filter(({ assignment }) => assignment.kind === "article").length, 2);
        hold(result);
      });
    }
  });

test("revisions cost a fresh assignment and require a review of the replacement digest", { timeout: 100_000 }, async (t) => {
  for (const [label, expected, options, budget] of [
    ["reviewed replacement", "standalone", {}, 8],
    ["stale digest on replacement", "held", { staleVerdict: true }, 8],
    ["exhausted before the replacement review", "held", {}, 5],
  ]) {
    await t.test(label, async (t) => {
      const { result, turns, reviews } = await pilot(t, { projects: ["alpha"], revise: true, ...options },
        (f) => f.authorization({ budget: { ...f.authorization().budget, maxAssignments: budget, maxCost: budget * charge.cost } }));
      assert.equal(result.status, expected);
      assert.equal(turns.filter(({ assignment }) => assignment.kind === "article").length, 2);
      assert.equal(turns.filter(({ assignment }) => assignment.kind === "review").length, budget === 5 ? 1 : 2);
      assert.equal(result.usage.assignments, turns.length);
      assert.equal(result.usage.cost, turns.length * charge.cost);
      if (expected === "held") hold(result);
      else {
        assert.ok(validateMagazineBundle(result.bundle));
        assert.match(JSON.stringify(result.bundle), /Revised:/);
        assert.notDeepEqual(reviews[0].pageDigests, reviews[1].pageDigests);
      }
    });
  }
});

test("spend exhaustion partway through the slate cannot turn missing reviews into approvals",
  { timeout: 30_000 }, async (t) => {
    const { result, turns } = await pilot(t, {}, (f) =>
      f.authorization({ budget: { ...f.authorization().budget, maxCost: 5 * charge.cost } }));
    hold(result);
    assert.equal(turns.filter(({ assignment }) => assignment.kind === "article").length, 2);
    assert.equal(turns.filter(({ assignment }) => assignment.kind === "review").length, 1);
    assert.ok(!turns.some(({ assignment }) => assignment.kind === "select"));
    assert.equal(result.usage.cost, 5 * charge.cost);
  });

test("handoff invalidates work if bytes or authorization change after first read", { timeout: 100_000 }, async (t) => {
  for (const [label, configure] of [
    ["untracked bytes outside the excerpt, with unchanged HEAD", (f) => ({
      projects: ["alpha"], afterRead() {
        const head = f.git("alpha", "rev-parse", "HEAD");
        assert.equal(f.git("alpha", "ls-files", "--", portfolio.alpha.path), "");
        f.write("alpha", portfolio.alpha.path, `${portfolio.alpha.excerpt}${"\n".repeat(110)}new tail\n`);
        assert.equal(f.git("alpha", "rev-parse", "HEAD"), head);
      },
    })],
    ["review digest revoked while the displayed excerpt stays redacted", (f) => ({
      projects: ["dormant"], async afterRead({ investigate }) {
        f.revokeReview();
        denied(await investigate(knowledgeRead, { project: "dormant", path: guide }));
      },
    })],
    ["registered membership changes while research is in flight", (f) => ({
      projects: ["alpha"], afterRead() { f.revokeProject("alpha"); },
    })],
    ["same closed issue matches returned in a different query order", (f) => {
      const search = (investigate) => investigate("wick_dashboard_search_closed", { project: "alpha", query: "margin" });
      const create = (name, description) => {
        const { id, revision } = f.issue("create", { project: "alpha", type: "task", name, description });
        return f.issue("patch", { id, revision, changes: { status: "closed" } });
      };
      const first = create("Margin observations", "Other details");
      const second = create("Reader feedback", "Notes on the margin");
      return {
        projects: ["alpha"], async afterRead({ investigate }) {
          const reply = evidence(await search(investigate));
          assert.ok(reply.excerpt.indexOf(first.id) >= 0 && reply.excerpt.indexOf(second.id) > reply.excerpt.indexOf(first.id));
          f.issue("patch", { id: first.id, revision: first.revision,
            changes: { name: "Observations", description: "Notes on the margin" } });
          f.issue("patch", { id: second.id, revision: second.revision,
            changes: { name: "Margin reader feedback" } });
          // Do not refresh the dependency in this run. This is a lead recorded at
          // first read even though the final page cites a different source.
        },
      };
    }],
  ]) {
    await t.test(label, async (t) => {
      const { result, turns } = await pilot(t, configure);
      hold(result);
      assert.ok(turns.some(({ assignment }) => assignment.kind === "article"));
      assert.ok(!turns.some(({ assignment }) => assignment.kind === "select"), "do not send stale research to the editor");
    });
  }
});

test("a late model response cannot turn a cancelled assignment into a reviewable result", { timeout: 30_000 }, async (t) => {
  const stop = new AbortController();
  const { result, turns } = await pilot(t, {
    projects: ["alpha"], afterRead() { stop.abort(new Error("fixture cancellation during research")); },
  }, undefined, stop.signal);
  assert.equal(result.status, "cancelled");
  assert.ok(!result.bundle);
  assert.deepEqual(turns.map(({ assignment }) => assignment.kind), ["pitch", "commission", "article"]);
});
