import { randomBytes, randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { validateDashboardDocument } from "./dashboard-document.mjs";
import { uuidPattern } from "./knowledge-transaction.mjs";
import { magazinePageDigest, validateMagazineBundle } from "./magazine-document.mjs";
import { openMagazineEvidence } from "./magazine-evidence-worker.mjs";
import {
  directoryTool, draftPageTool, jsonBytes, knowledgeIndexTool, label, magazineAggregateBytes, magazineOutput,
  magazineResultBytes, magazineToolAllowed, validMagazineAssignment, validMagazineAuthorization, validMagazinePageRequest,
} from "./magazine-assignment.mjs";
import {
  magazineDigest, magazineEvidenceAuthority, registerMagazineInvestigation, unavailableMagazineEvidence,
} from "./magazine-investigation.mjs";
import { legacyProducerNeedsRecovery, openMagazineProducerLock, tryMagazineProducerLock } from "./magazine-producer-lock.mjs";
import { storePath } from "./work-query.mjs";

const lease = 300_000;
const activeJobs = new Set();
const unconfirmedRuns = new Map();
const emptyEvidence = () => ({ projects: [], issues: [], series: [], sources: {} });
const log = (event, fields) => console.error(`waystation-magazine ${JSON.stringify({ event, ...fields })}`);
class EditorialHold extends Error {}
export class MagazinePause extends Error {}
const requireEditorial = (condition, code) => { if (!condition) throw new EditorialHold(code); };

function preflightFailure(error) {
  // Only report fixed categories and a source coordinate. Exception messages
  // and paths can contain data supplied by the model, provider or authority.
  const failure = error instanceof ReferenceError ? "reference_error" :
    error instanceof TypeError ? "type_error" :
    error instanceof RangeError ? "range_error" :
    error instanceof Error && error.message.startsWith("Invalid magazine:") ? "bundle_validation" :
    error instanceof Error && error.message === "Invalid dashboard document" ? "page_validation" : "unexpected_error";
  const frame = typeof error?.stack === "string" ? error.stack.split("\n")[1] : undefined;
  const match = /\/(magazine-editorial|magazine-document|dashboard-client|dashboard-document|dashboard-figures)\.mjs:(\d+):\d+\)?$/u
    .exec(frame ?? "");
  return { failure, ...(match ? { source: `${match[1]}:${match[2]}` } : {}) };
}

function pageRecord(page, sources, project) {
  const document = structuredClone(page.document);
  const evidence = { ...emptyEvidence(), projects: [{ project }] };
  const selected = new Set();
  function visit(node) {
    if (node.type === "group") node.children.forEach(visit);
    else for (const ref of node.refs ?? []) selected.add(ref);
  }
  // Validate shape and run-local refs before collecting dependencies from nodes.
  validateDashboardDocument(document, { ...emptyEvidence(), sources: Object.fromEntries(sources) }, { requireRefs: true });
  document.children.forEach(visit);
  for (const ref of selected) {
    requireEditorial(sources.has(ref), "foreign_reference");
    evidence.sources[ref] = sources.get(ref);
  }
  return {
    pageId: randomUUID(), rendererVersion: 2, document, evidence,
    digest: magazinePageDigest(document, evidence),
  };
}

function descriptor({ pageId, digest, rendererVersion }) {
  return { pageId, digest, rendererVersion };
}

function card({ id, project, angle, contribution, revision, pages, verdict }) {
  return {
    id, project, angle, contribution, revision, pages: pages.map(descriptor),
    reviewState: verdict?.decision ?? "unreviewed",
    ...(verdict ? { reviewReason: verdict.reason } : {}),
  };
}

function inspectable(page, critique) {
  const items = [];
  const references = new Map(Object.keys(page.evidence.sources).map((ref, i) => [ref, `evidence-${i + 1}`]));
  function addNodes(children, parent = []) {
    children.forEach((node, index) => {
      const address = [...parent, index];
      if (node.type === "group") {
        const { children: nested, ...group } = node;
        items.push({ kind: "block", address, block: group });
        addNodes(nested, address);
        return;
      }
      const block = { ...node, ...(node.refs ? { refs: node.refs.map((ref) => references.get(ref)) } : {}) };
      const item = { kind: "block", address, block };
      if (jsonBytes(item) <= 12 * 1024) items.push(item);
      else {
        // Split a large figure or text node without losing marks or splitting a
        // Unicode code point. Windows together carry the exact private node.
        const codePoints = [...JSON.stringify(block)];
        for (let offset = 0; offset < codePoints.length; offset += 1024) {
          items.push({ kind: "block_json", address, offset, text: codePoints.slice(offset, offset + 1024).join("") });
        }
      }
    });
  }
  addNodes(page.document.children);
  for (const [ref, source] of Object.entries(page.evidence.sources)) {
    items.push({ kind: "source", evidenceId: references.get(ref), ...source });
  }
  if (critique) items.push({ kind: "critique", decision: critique.decision, reason: critique.reason });
  return items;
}

function runNotebook() {
  const cursors = new Map();
  const delivered = new Map();
  const reviewWindows = new Map();
  return {
    page(tool, input, items, { deliveryKey, reviewing } = {}) {
      const { cursor, limit = 8, ...selector } = input;
      const digest = magazineDigest([tool, selector, limit, items]);
      const continuation = cursors.get(cursor);
      if (cursor !== undefined && continuation?.digest !== digest) return unavailableMagazineEvidence;
      const start = continuation?.next ?? 0;
      const window = [];
      let next = start;
      const newCursor = randomUUID();
      const reviewReceipt = reviewing ? { receipt: randomBytes(32).toString("base64url") } : {};
      while (next < items.length && window.length < limit) {
        if (jsonBytes({ items: [...window, items[next]], cursor: newCursor, ...reviewReceipt }) > magazineResultBytes) {
          if (!window.length) return unavailableMagazineEvidence;
          break;
        }
        window.push(items[next++]);
      }
      const response = { items: window, cursor: next < items.length ? newCursor : null, ...reviewReceipt };
      return {
        response,
        admitted() {
          if (response.cursor) cursors.set(newCursor, { digest, next });
          if (deliveryKey) {
            const indices = delivered.get(deliveryKey) ?? new Set();
            for (let index = start; index < next; index++) indices.add(index);
            delivered.set(deliveryKey, indices);
          }
          if (reviewing) reviewWindows.set(reviewReceipt.receipt, {
            pageId: reviewing.pageId, digest: reviewing.digest, revision: selector.revision, start, end: next,
          });
        },
      };
    },
    viewed(key, size) { return delivered.get(key)?.size === size; },
    reviewed(candidate, receipts) {
      if (!receipts?.length) return false;
      const pages = new Map(candidate.pages.map((page) => [page.pageId, { page, indices: new Set() }]));
      for (const receipt of receipts) {
        const window = reviewWindows.get(receipt);
        const covered = window && pages.get(window.pageId);
        if (!covered || covered.page.digest !== window.digest || window.revision !== candidate.revision) return false;
        for (let index = window.start; index < window.end; index++) covered.indices.add(index);
      }
      return [...pages.values()].every(({ page, indices }) => indices.size === inspectable(page).length);
    },
  };
}

function buildBundle(scope, selection, candidates, publishedAt) {
  const editionId = randomUUID();
  const title = selection.decision === "standalone" ? candidates[0].angle : "Wick Magazine";
  const coverPage = {
    pageId: randomUUID(), rendererVersion: 2,
    document: { version: 2, children: [
      { type: "heading", text: title },
      ...(selection.decision === "special" ? [{ type: "text", role: "imagination", text: selection.reason, refs: [] }] : []),
    ] },
    evidence: emptyEvidence(),
  };
  coverPage.digest = magazinePageDigest(coverPage.document, coverPage.evidence);
  const record = ({ pageId, digest, document, evidence }, storyId) =>
    ({ editionId, storyId, pageId, digest, scope, document, evidence });
  return validateMagazineBundle({
    manifest: {
      version: 1, editionId, scope, publishedAt, title, cover: descriptor(coverPage),
      stories: candidates.map(({ id, angle, pages }) => ({
        storyId: id, title: angle, teaser: "Read the story.", pages: pages.map(descriptor),
      })),
    },
    pages: [record(coverPage, null), ...candidates.flatMap(({ id, pages }) => pages.map((page) => record(page, id)))],
  });
}

// The direct pilot also needs a fence when it has no durable press.
export async function reconcileMagazineRun({ store, runner, signal, receipt }) {
  const key = storePath(store);
  const previous = unconfirmedRuns.get(key);
  const run = receipt ?? previous;
  if (!run) return true;
  requireEditorial(await runner.cancelMagazine({ ...run, signal }) !== false, "cleanup_unconfirmed");
  if (previous?.runId === run.runId && previous.binding === run.binding && unconfirmedRuns.get(key) === previous) {
    unconfirmedRuns.delete(key);
  }
  return true;
}

// Checkout facts are observations, not an atomic lock across repositories.
export function checkMagazineEditorialEvidence({ store, magazineDirectory, authorization, receipt }) {
  requireEditorial(validMagazineAuthorization(authorization) && receipt?.version === 1, "invalid_receipt");
  const authority = magazineEvidenceAuthority(storePath(store), authorization.scope, authorization.knowledge, magazineDirectory);
  requireEditorial(authority.binding === receipt.binding, "evidence_or_scope_changed");
  authority.revalidate(receipt.dependencies);
}

async function waitForAssignment(attempt, signal) {
  let abort;
  const interrupted = new Promise((_, reject) => {
    abort = () => reject(new EditorialHold("assignment_interrupted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([attempt, interrupted]); }
  finally { signal.removeEventListener("abort", abort); }
}

async function settleReservation(grant, fields) {
  const signal = AbortSignal.timeout(10_000);
  const acknowledged = await waitForAssignment(Promise.resolve().then(() => grant.settle({ ...fields, signal })), signal);
  requireEditorial(acknowledged !== false, "settlement_unconfirmed");
}

// Only the local press may supply durable lifecycle callbacks. No callbacks,
// approval, or resumed state are selected by model output or reader input.
export async function runMagazineEditorial({
  store: configuredStore, magazineDirectory, authorization: approval, runner, signal,
  reserveInference, beforeGuardOpen, production,
}) {
  const usage = { assignments: 0, cost: 0, uncertainCost: 0, ...production?.usage };
  const audit = { decisions: [], coverage: [] };
  const status = (value, reason, result = {}) => ({
    status: value, ...(reason ? { reason } : {}), usage: { ...usage }, audit, ...result,
  });
  if (signal?.aborted) return status("cancelled", "cancelled");
  if (!validMagazineAuthorization(approval) || !isAbsolute(magazineDirectory ?? "") || typeof runner !== "function") {
    return status("held", "invalid_authorization");
  }
  const authorization = structuredClone(approval);
  const { scope, budget, knowledge } = authorization;
  const store = storePath(configuredStore);
  if (activeJobs.has(store) || unconfirmedRuns.has(store)) return status("held", "producer_unavailable");
  if (runner.requiresMagazineReservation && typeof reserveInference !== "function") {
    return status("held", "spend_unverified");
  }
  activeJobs.add(store);
  const now = production?.clock ?? (() => Date.now());
  const startedAt = now();
  const jobDeadline = Math.min(production?.deadline ?? Infinity, startedAt + budget.maxActiveMs);
  const state = production?.resume?.state ?? {};
  const dependencies = new Map(production?.resume?.dependencies);
  const capabilities = new Set();
  let authority;
  let stage = "capture";

  function eligible(deadline = jobDeadline) {
    signal?.throwIfAborted();
    requireEditorial(now() < deadline, "production_budget");
  }

  async function revalidate(extra = []) {
    try { await authority.revalidate([...dependencies.values(), ...extra]); }
    catch { throw new EditorialHold("evidence_or_scope_changed"); }
    eligible();
  }

  function checkpoint() {
    eligible();
    if (production) production.checkpoint({ state, binding: authority.binding, dependencies: [...dependencies] }, usage);
  }

  function investigation({ assignment, candidate, slate, notebook, sources, reads, live, token, evidenceState }) {
    let calls = 0;
    let usedBytes = 0;
    const observe = (record) => {
      if (!record) return;
      const key = JSON.stringify([record.tool, record.params]);
      if (reads.has(key) && reads.get(key).digest !== record.digest) {
        evidenceState.invalidated = true;
        throw new EditorialHold("evidence_or_scope_changed");
      }
      reads.set(key, record);
    };
    return async (tool, args) => {
      if (!live() || calls >= 24 || evidenceState.invalidated) return unavailableMagazineEvidence;
      calls++;
      let reply, admit;
      try {
        if (!magazineToolAllowed(assignment.kind, tool) || !args || typeof args !== "object" ||
            jsonBytes(args) > 64 * 1024 || JSON.stringify(args).includes(token) ||
            (candidate && args.project !== undefined && args.project !== candidate.project)) return unavailableMagazineEvidence;
        args = structuredClone(args);
        try { await authority.revalidate([]); }
        catch { throw new EditorialHold("evidence_or_scope_changed"); }
        if (tool === directoryTool || tool === knowledgeIndexTool || tool === draftPageTool) {
          if (!validMagazinePageRequest(tool, args)) return unavailableMagazineEvidence;
          let items;
          let deliveryKey, reviewing;
          if (tool === directoryTool) {
            items = authority.directory;
            deliveryKey = directoryTool;
          }
          else if (tool === knowledgeIndexTool) {
            const found = await authority.read(tool, args);
            if (!found.items) return unavailableMagazineEvidence;
            observe(found.dependency);
            items = found.items;
          } else {
            const entry = candidate ?? slate?.find(({ id }) => id === args.candidateId);
            const page = entry?.pages.find(({ pageId }) => pageId === args.pageId);
            if (!page || entry.id !== args.candidateId || entry.revision !== args.revision) return unavailableMagazineEvidence;
            try { await authority.revalidate(entry.dependencies ?? []); }
            catch { throw new EditorialHold("evidence_or_scope_changed"); }
            items = inspectable(page, assignment.kind === "review" ? undefined : entry.verdict);
            if (assignment.kind === "review") reviewing = page;
          }
          const packet = notebook.page(tool, args, items, { deliveryKey, reviewing });
          reply = packet.response ?? packet;
          admit = packet.admitted;
        } else {
          const found = await authority.read(tool, args);
          observe(found.dependency);
          if (!found.source) return unavailableMagazineEvidence;
          const ref = `source-${randomUUID()}`;
          reply = { ref, ...found.source };
          admit = () => sources.set(ref, found.source);
        }
        const json = JSON.stringify(reply);
        const bytes = Buffer.byteLength(json);
        if (!live() || bytes > magazineResultBytes || usedBytes + bytes > magazineAggregateBytes ||
            [...capabilities].some((capability) => json.includes(capability))) return unavailableMagazineEvidence;
        usedBytes += bytes;
        admit?.();
        return reply;
      } catch (error) {
        if (error instanceof EditorialHold) evidenceState.invalidated = true;
        return unavailableMagazineEvidence;
      }
    };
  }

  async function assign(kind, input, { candidate, slate } = {}) {
    stage = kind;
    const assignment = { kind, input };
    requireEditorial(validMagazineAssignment(assignment), "assignment_input_limit");
    eligible();
    requireEditorial(usage.assignments < budget.maxAssignments, "production_budget");
    const remainingCost = budget.maxCost - usage.cost - usage.uncertainCost;
    requireEditorial(remainingCost > 0, "spend_budget");
    await revalidate();
    const runId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    capabilities.add(token);
    const dispatchedAt = now();
    const deadline = Math.min(jobDeadline, dispatchedAt + lease);
    const stop = new AbortController();
    const turnSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const timer = setTimeout(() => stop.abort(), Math.max(0, deadline - now()));
    timer.unref();
    const notebook = runNotebook(), sources = new Map(), reads = new Map();
    let binding, admitting = false, cleanupConfirmed = false, reservation, actualCost, dispatched = false, unregister;
    const evidenceState = { invalidated: false };
    const live = () => !!binding && !cleanupConfirmed && !turnSignal.aborted && now() < deadline;
    const checkTurn = () => { turnSignal.throwIfAborted(); eligible(deadline); };
    const investigate = investigation({ assignment, candidate, slate, notebook, sources, reads, live, token, evidenceState });
    let fd;
    try {
      fd = openMagazineProducerLock(store);
      requireEditorial(tryMagazineProducerLock(store, fd) && !legacyProducerNeedsRecovery(store), "shared_slot_busy");
      checkTurn();
      if (reserveInference) {
        // This callback is a trusted authority integration, never RPC input
        // or a model assertion. It must enforce the cap at the provider.
        production?.reserving({ runId, kind, deadline, maxCost: remainingCost });
        checkTurn();
        const pending = Promise.resolve().then(() => {
          checkTurn();
          return reserveInference({
            runId, provider: structuredClone(authorization.provider), scope: structuredClone(scope),
            maxCost: remainingCost, deadline, signal: turnSignal,
          });
        });
        try { reservation = await waitForAssignment(pending, turnSignal); }
        catch (error) {
          // Losing the abort race does not mean the provider declined. Never
          // dispatch a late reservation; release it even after returning.
          if (turnSignal.aborted) void pending.then(async grant => {
            await settleReservation(grant, { runId, cost: null, disclosed: false, cleanupConfirmed: true });
            production?.lateSettlement(runId);
          }, () => {}).catch(() => log("late_settlement_unconfirmed", { runId }));
          throw error;
        }
        requireEditorial(Number.isFinite(reservation?.maxCost) && reservation.maxCost > 0 &&
          reservation.maxCost <= remainingCost && typeof reservation.verify === "function" &&
          typeof reservation.settle === "function", "spend_unverified");
        production?.reserved(runId, reservation.maxCost);
      }
      checkTurn();
      usage.assignments++;
      dispatched = true;
      log("dispatch", { runId, kind, assignments: usage.assignments });
      const attempt = Promise.resolve().then(() => {
        checkTurn();
        return runner({
          magazineDirectory, runId, deadline, signal: turnSignal, evidenceToken: token,
          authorization: structuredClone(authorization), assignment: structuredClone(assignment),
          investigate, onUsage: (reported) => { actualCost = reported?.cost; },
          async onGuardBinding(identity) {
            checkTurn();
            requireEditorial(!admitting && typeof identity === "string" && uuidPattern.test(identity), "guard_unverified");
            admitting = true;
            await beforeGuardOpen?.({ runId, binding: identity, deadline, signal: turnSignal });
            checkTurn();
            if (reservation) requireEditorial(await reservation.verify({
              runId, binding: identity, provider: structuredClone(authorization.provider), signal: turnSignal,
            }) === true, "provider_or_spend_unverified");
            checkTurn();
            await revalidate();
            checkTurn();
            production?.bound(runId, identity);
            checkTurn();
            binding = identity;
            unregister = registerMagazineInvestigation(store, runId, token, investigate);
          },
        });
      });
      let result;
      try {
        result = await waitForAssignment(attempt, turnSignal);
        cleanupConfirmed = true; // Runner resolves only after guard removal.
      } catch (error) {
        cleanupConfirmed = error?.cleanupConfirmed === true;
        throw error;
      }
      actualCost = result?.usage?.cost;
      checkTurn();
      requireEditorial(binding, "guard_unverified");
      requireEditorial(Number.isFinite(actualCost) && actualCost >= 0 &&
        actualCost <= (reservation?.maxCost ?? remainingCost), "spend_unverified");
      const output = magazineOutput(kind, structuredClone(result.output));
      requireEditorial(![...capabilities].some((value) => JSON.stringify(output).includes(value)), "invalid_output");
      requireEditorial(!evidenceState.invalidated, "evidence_or_scope_changed");
      await revalidate([...reads.values()]);
      checkTurn();
      for (const [key, value] of reads) dependencies.set(key, value);
      return { output, sources, notebook, reads: [...reads.values()] };
    } finally {
      stop.abort();
      unregister?.();
      clearTimeout(timer);
      let reservationSettled = !reservation;
      try {
        if (binding && !cleanupConfirmed && runner.cancelMagazine) {
          const run = { magazineDirectory, runId, binding };
          unconfirmedRuns.set(store, run);
          const cleanupSignal = AbortSignal.timeout(10_000);
          try { cleanupConfirmed = await waitForAssignment(
            reconcileMagazineRun({ store, runner, signal: cleanupSignal }), cleanupSignal); }
          catch { /* Keep the cleanup fence. Never retry inference. */ }
        }
        if (Number.isFinite(actualCost) && actualCost >= 0) usage.cost += actualCost;
        else if (reservation && binding) usage.uncertainCost += reservation.maxCost;
        if (typeof reservation?.settle === "function") {
          await settleReservation(reservation, {
            runId, disclosed: !!binding, cleanupConfirmed: !binding || cleanupConfirmed,
            cost: Number.isFinite(actualCost) && actualCost >= 0 ? actualCost : null,
          });
          reservationSettled = true;
        }
      } finally {
        try {
          if (reservation) production?.settled(runId, {
            cleanupConfirmed: !binding || cleanupConfirmed, reservationSettled, disclosed: !!binding,
          }, usage);
        } finally { if (fd !== undefined) closeSync(fd); }
        if (dispatched) log("completed", { runId, kind, cleanupConfirmed, reservationSettled,
          elapsedMs: now() - dispatchedAt });
      }
      requireEditorial(!binding || cleanupConfirmed || !runner.requiresMagazineReservation, "cleanup_unconfirmed");
      if (cleanupConfirmed && reservationSettled) eligible(deadline);
    }
  }

  async function compose(candidate, editorNote) {
    const previous = candidate.pages.length ? card(candidate) : undefined;
    const { output, sources, reads } = await assign("article", {
      candidate: previous ?? card(candidate),
      ...(candidate.combinedFrom ? { combinedFrom: candidate.combinedFrom } : {}),
      ...(editorNote ? { editorNote } : {}),
    }, { candidate });
    requireEditorial(output.candidateId === candidate.id, "unknown_candidate");
    candidate.pages = output.pages.map((page) => pageRecord(page, sources, candidate.project));
    candidate.dependencies = reads;
    candidate.revision = randomUUID();
    candidate.verdict = undefined;
    const coverage = audit.coverage.find(({ project }) => project === candidate.project);
    coverage.state = sources.size ? "examined" : reads.length ? "sources_not_observed" : coverage.state;
    coverage.checkedAt = now();
    if (output.projectCard) {
      coverage.card = {
        findings: output.projectCard.findings.map(({ text, sourceId }) => {
          requireEditorial(sources.has(sourceId), "foreign_reference");
          const { tool, path } = sources.get(sourceId);
          return { text, locator: { tool, ...(path && { path }) } };
        }),
        questions: output.projectCard.questions,
      };
    }
  }

  async function review(candidate) {
    const { output, notebook } = await assign("review", { candidate: card(candidate) }, { candidate });
    requireEditorial(output.candidateId === candidate.id && output.revision === candidate.revision &&
      candidate.pages.length === output.pageDigests.length &&
      candidate.pages.every((page, i) => page.digest === output.pageDigests[i]) &&
      notebook.reviewed(candidate, output.receipts),
    "stale_or_incomplete_review");
    const { receipts: _receipts, ...verdict } = output;
    candidate.verdict = verdict;
    audit.decisions.push({ kind: "review", candidateId: candidate.id, revision: candidate.revision,
      decision: output.decision, reason: output.reason });
  }

  async function pitch() {
    const { output: pitched, notebook } = await assign("pitch", {
      scope: { project: scope.project, count: scope.projects.length },
    });
    requireEditorial(notebook.viewed(directoryTool, authority.directory.length), "directory_not_examined");
    requireEditorial(pitched.pitches.length > 0, "no_pitches");
    const candidates = pitched.pitches.map((pitch) => {
      requireEditorial(scope.projects.includes(pitch.project), "unknown_project");
      return { ...pitch, id: randomUUID(), revision: randomUUID(), pages: [] };
    });
    audit.decisions.push({ kind: "pitch", candidates: candidates.map(card) });
    return candidates;
  }

  async function commission(candidates) {
    const { output: commissioned } = await assign("commission", { candidates: candidates.map(card) });
    const chosen = commissioned.candidateIds.map((id) => candidates.find((candidate) => candidate.id === id));
    requireEditorial(chosen.every(Boolean), "unknown_candidate");
    const commissionedIds = new Set(commissioned.candidateIds);
    for (const combination of commissioned.combinations ?? []) {
      const combined = combination.candidateIds.map((id) => candidates.find((candidate) => candidate.id === id));
      requireEditorial(combined.every((candidate) => candidate?.project === combined[0]?.project &&
        candidate && !commissionedIds.has(candidate.id)), "invalid_combination");
      for (const { id } of combined) commissionedIds.add(id);
      const candidate = {
        id: randomUUID(), revision: randomUUID(), project: combined[0].project, angle: combination.angle,
        contribution: combination.contribution, pages: [],
        combinedFrom: combined.map(({ id, angle, contribution }) => ({ id, angle, contribution })),
      };
      candidates.push(candidate);
      chosen.push(candidate);
    }
    requireEditorial(chosen.length > 0, "no_commissions");
    audit.decisions.push({ kind: "commission", candidateIds: chosen.map(({ id }) => id) });
    return chosen.map(({ id }) => id);
  }

  try {
    authority = await openMagazineEvidence({ store, scope, knowledge, magazineDirectory, exactScope: !!production });
    if (production) {
      requireEditorial(authority.binding === production.binding &&
        (!production.resume || production.resume.binding === authority.binding), "evidence_or_scope_changed");
      await revalidate();
    }
    audit.coverage = authority.directory.map(({ project, state }) => ({ project, state }));
    if (!state.candidates) {
      state.candidates = await pitch();
      checkpoint();
    }
    const { candidates } = state;
    if (!state.chosen) {
      state.chosen = await commission(candidates);
      checkpoint();
    }
    const chosen = state.chosen.map(id => candidates.find(candidate => candidate.id === id));
    requireEditorial(validMagazineAssignment({
      kind: "select", input: { slateRevision: "pending", slate: candidates.map(card) },
    }), "slate_input_limit");
    for (const candidate of chosen) {
      if (!candidate.pages.length) {
        await compose(candidate);
        checkpoint();
      }
    }
    for (const candidate of chosen) {
      if (!candidate.verdict) {
        await review(candidate);
        checkpoint();
      }
      if (candidate.verdict.decision === "revise" && !candidate.revised && !state.selection) {
        await compose(candidate);
        candidate.revised = true;
        checkpoint();
        await review(candidate);
        checkpoint();
      }
      requireEditorial(candidate.verdict.decision !== "hold", "review_held");
    }
    async function select() {
      const slate = candidates.map(card);
      const slateRevision = magazineDigest(slate);
      const { output } = await assign("select", { slateRevision, slate }, { slate: candidates });
      requireEditorial(output.slateRevision === slateRevision, "stale_selection");
      audit.decisions.push({ kind: "select", ...output });
      return output;
    }
    if (!state.selection) {
      state.selection = await select();
      checkpoint();
    }
    let selection = state.selection;
    if (selection.decision === "revise") {
      const target = candidates.find(({ id }) => id === selection.order[0]);
      requireEditorial(!state.edited && selection.order.length === 1 && target?.verdict, "revision_unavailable");
      if (!state.editing) {
        requireEditorial(usage.assignments + 3 <= budget.maxAssignments, "revision_unavailable");
        await compose(target, selection.reason);
        state.editing = true;
        checkpoint();
        await review(target);
        checkpoint();
      }
      requireEditorial(target.verdict.decision === "accept", "revision_unaccepted");
      selection = await select();
      state.selection = selection;
      state.edited = true;
      checkpoint();
    }
    requireEditorial(["issue", "special", "standalone"].includes(selection.decision), "editor_held");
    const ordered = selection.order.map((id) => candidates.find((candidate) => candidate.id === id));
    requireEditorial((selection.decision === "standalone" ? ordered.length === 1 : ordered.length > 1) &&
      ordered.every((candidate) => candidate?.verdict?.decision === "accept" && label(candidate.angle, 256)),
    "invalid_issue_selection");
    requireEditorial(ordered.every((candidate) => candidate.pages.some(({ evidence }) => Object.keys(evidence.sources).length)),
      "selected_story_without_evidence");
    await revalidate();
    stage = "preflight";
    let bundle;
    try { bundle = buildBundle(scope, selection, ordered, now()); }
    catch (error) {
      log("preflight_failed", { operation: "build_bundle", ...preflightFailure(error) });
      throw new EditorialHold("bundle_preflight_failed");
    }
    eligible();
    const result = status(selection.decision === "standalone" ? "standalone" : "ready", null, { bundle });
    const receipt = structuredClone({ version: 1, binding: authority.binding, dependencies: [...dependencies.values()] });
    Object.defineProperties(result, {
      preflight: { value: () => {
        checkMagazineEditorialEvidence({ store, magazineDirectory, authorization, receipt });
        eligible();
      } },
      receipt: { value: receipt },
    });
    log(result.status, { assignments: usage.assignments, cost: usage.cost, elapsedMs: now() - startedAt });
    return result;
  } catch (error) {
    // A press pause unwinds through worker teardown, not a failed stage.
    if (error instanceof MagazinePause) throw error;
    const reason = signal?.aborted ? "cancelled" : error instanceof EditorialHold ? error.message : "stage_failed";
    log("held", { stage, reason, assignments: usage.assignments, cost: usage.cost, uncertainCost: usage.uncertainCost,
      ...(stage === "preflight" && reason === "stage_failed" ? preflightFailure(error) : {}) });
    return status(signal?.aborted ? "cancelled" : "held", reason);
  } finally {
    activeJobs.delete(store);
    await authority?.close();
  }
}
