import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  investigateCheckout, investigateLocked, magazineEvidencePathAllowed, magazineKnowledgeSnapshotLocked, validInvestigation,
} from "./dashboard-investigation.mjs";
import { redactDashboardText as redact } from "./dashboard-redaction.mjs";
import { readIssueSnapshotLocked } from "./issue-store.mjs";
import { isMagazinePrivateTool, object, validMagazinePageRequest } from "./magazine-assignment.mjs";
import { readProjects } from "./project-records.mjs";
import { validateControlRecords, withStoreLockTimeout } from "./store-init.mjs";

export const unavailableMagazineEvidence = Object.freeze({ error: "investigation_unavailable" });
export const magazineDigest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const sessions = new Map();
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const runPattern = /^[a-f0-9-]{36}$/u;

// The existing Dashboard investigation transport carries the capability,
// not assignment authority. Dispatch by authority-local active run, never
// by a caller-supplied mode, project, or claimed provider.
export function registerMagazineInvestigation(store, runId, token, invoke) {
  const key = `${store}\0${runId}`;
  if (sessions.has(key)) throw new Error("Duplicate magazine investigation");
  const entry = { token: Buffer.from(token), invoke };
  sessions.set(key, entry);
  return () => { if (sessions.get(key) === entry) sessions.delete(key); };
}

export function magazineInvestigationFor(store, body) {
  if (!object(body) || typeof body.runId !== "string" || !runPattern.test(body.runId)) return;
  const entry = sessions.get(`${store}\0${body.runId}`);
  if (!entry) return;
  if (Object.keys(body).length !== 4 || !["runId", "evidenceToken", "tool", "input"].every((key) => Object.hasOwn(body, key)) ||
      typeof body.evidenceToken !== "string" || !tokenPattern.test(body.evidenceToken) ||
      !timingSafeEqual(entry.token, Buffer.from(body.evidenceToken))) return () => unavailableMagazineEvidence;
  return () => entry.invoke(body.tool, body.input);
}

function directoryIdentity(path) {
  try {
    const { dev, ino } = lstatSync(path, { bigint: true });
    return realpathSync(path) === path ? `${dev}:${ino}` : null;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

const policyVersion = 2;
const mutableTools = new Set(["wick_dashboard_issue", "wick_dashboard_search_closed", "wick_dashboard_observations",
  "wick_dashboard_knowledge", "wick_magazine_knowledge_index"]);

// Checkout investigation seals the whole file and returns numbered lines
// internally. Retain that seal but expose only the authored citation window.
function authoredExcerpt(result, startLine, endLine) {
  if (!result.source) return {};
  const count = endLine - startLine + 1;
  const [identity, text] = result.observation;
  const lines = text.split("\n", count);
  if (lines.length !== count) return {};
  const visibleLines = redact(lines.join("\n")).split("\n");
  const excerpt = visibleLines.join(" | ").trim();
  if (Buffer.byteLength(excerpt) > 4096) return {};
  // Anchors may land only in a contiguous fragment of visible file text,
  // not on line-number labels, redaction markers, or display separators.
  const anchorFragments = visibleLines.flatMap((line, index) =>
    line.slice(`${startLine + index}: `.length).split("[redacted]"));
  return { source: { ...result.source, excerpt }, observation: identity, anchorFragments };
}

export function magazineEvidenceAuthority(store, scope, eligiblePaths, dashboardDirectory, {
  alreadyLocked = false, exactScope = false,
} = {}) {
  const allowed = new Set(scope.projects);
  const eligible = new Map(scope.projects.map((project) => [project, new Set()]));
  for (const entry of eligiblePaths) {
    if (magazineEvidencePathAllowed(entry.path)) eligible.get(entry.project)?.add(entry.path);
  }
  const local = join(dirname(store), `.${basename(store)}.dashboard`);
  const excluded = join(dirname(store), `.${basename(store)}.magazine`);
  function captureLocked() {
    const { epoch, issuedIds } = validateControlRecords(store);
    const registrations = readProjects(join(store, "projects"));
    const projects = registrations.filter(({ slug }) => allowed.has(slug)).sort((a, b) => a.slug.localeCompare(b.slug));
    if (projects.length !== allowed.size ||
        (exactScope && scope.project === null && registrations.length !== allowed.size)) {
      throw new Error("Magazine scope revoked");
    }
    let issues, knowledge;
    return {
      scope, projects, registrations, local, dir: join(store, "dashboard"), epoch,
      get issueSnapshot() { return issues ??= readIssueSnapshotLocked(store, registrations, issuedIds); },
      get knowledgeSnapshot() { return knowledge ??= magazineKnowledgeSnapshotLocked(store, projects, eligible); },
    };
  }

  const locked = action => alreadyLocked ? action(captureLocked())
    : withStoreLockTimeout(store, () => action(captureLocked()), 1);

  function identity(view) {
    return magazineDigest([policyVersion, view.epoch, directoryIdentity(store), scope.project,
      view.projects.map((record) => [record, directoryIdentity(dirname(record.common)), directoryIdentity(record.common)])]);
  }
  const checkoutView = ({ projects, registrations, epoch, dir }) => ({ scope, projects, registrations, epoch, local, dir });
  const initial = locked((view) => ({
    identity: identity(view),
    checkout: checkoutView(view),
    directory: view.projects.map(({ slug, name, github, common }) => ({
      project: slug,
      ...(name ? { name: redact(name).replace(/\n/g, " ").slice(0, 256) } : {}),
      state: github && directoryIdentity(common) ? "unexamined" : "checkout_unavailable",
    })),
  }));
  const assertBinding = (view) => {
    if (identity(view) !== initial.identity) throw new Error("Magazine authority binding changed");
  };

  const authorized = action => locked(view => {
    assertBinding(view);
    return action(view);
  });

  function fetch(tool, params, snapshot) {
    const { endLine, ...query } = params;
    const access = snapshot ? action => action(snapshot) : authorized;
    if (tool === "wick_magazine_knowledge_index") {
      const paths = [...eligible.get(params.project)].sort();
      const items = [];
      for (let offset = 0; offset < paths.length; offset += 16) {
        items.push(...access(view => view.knowledgeSnapshot.index(params.project, paths.slice(offset, offset + 16), params.query)));
      }
      if (!snapshot) locked(assertBinding);
      return { items };
    }
    const found = access(view => investigateLocked(store, view, {
      tool, params, publicationVersion: 2, magazine: true,
    }));
    if (!found.checkout) return found;
    if (alreadyLocked || mutableTools.has(tool)) throw new Error("Cannot walk checkouts under the store lock");
    // Do not hold the store lock during the bounded checkout walk. Verify it
    // before and after, and use the very bytes the excerpt was taken from.
    const result = investigateCheckout(store, {
      checkout: found.checkout, archiveRoots: [...found.archiveRoots, excluded, ...(dashboardDirectory ? [dashboardDirectory] : [])],
      registrations: snapshot?.registrations,
    }, { tool, params: query, magazine: true });
    if (!snapshot) locked(assertBinding);
    return endLine === undefined ? result : authoredExcerpt(result, query.startLine, endLine);
  }

  function dependency(tool, params, result) {
    return { tool, params, digest: magazineDigest([policyVersion, initial.identity, tool, params, result]) };
  }

  function verify({ tool, params, digest }, view) {
    const result = fetch(tool, params, view);
    if (dependency(tool, params, result).digest !== digest) throw new Error("Magazine evidence changed");
  }

  function verifyBatch(dependencies, lockFd) {
    const checkouts = dependencies.filter(entry => !mutableTools.has(entry.tool));
    let inspected;
    if (checkouts.length) {
      // A commit authority is freshly opened after staging. Longer-lived
      // editorial authorities must recapture registrations for each pass.
      inspected = lockFd === undefined ? authorized(checkoutView) : initial.checkout;
      for (const entry of checkouts) verify(entry, inspected);
    }
    function verifyLocked(view) {
      assertBinding(view);
      // Even an out-of-scope registration can make a repository ambiguous.
      if (inspected && !isDeepStrictEqual(inspected.registrations, view.registrations)) {
        throw new Error("Magazine checkout registrations changed");
      }
      for (const entry of dependencies) if (mutableTools.has(entry.tool)) verify(entry, view);
      assertBinding(view);
    }
    if (lockFd === undefined) locked(verifyLocked);
    else withStoreLockTimeout(store, () => verifyLocked(captureLocked()), 1, lockFd);
  }

  return {
    binding: initial.identity,
    directory: initial.directory,
    read(tool, input, endLine) {
      if (!object(input) || !allowed.has(input.project) ||
          !(isMagazinePrivateTool(tool) ? validMagazinePageRequest(tool, input) : validInvestigation(tool, input, 2))) return {};
      if (input.path !== undefined && !magazineEvidencePathAllowed(input.path)) return {};
      if (endLine !== undefined && (tool !== "wick_dashboard_read" || input.startLine === undefined ||
          !Number.isSafeInteger(endLine) || endLine < input.startLine || endLine - input.startLine >= 100)) return {};
      const { cursor: _cursor, limit: _limit, ...params } = input;
      if (endLine !== undefined) params.endLine = endLine;
      const result = fetch(tool, params);
      return { ...result, dependency: dependency(tool, params, result) };
    },
    revalidate: dependencies => verifyBatch(dependencies),
    verifyForCommit(dependencies, lockFd) {
      if (!exactScope || !Number.isInteger(lockFd) || lockFd < 0) throw new Error("Invalid magazine commit lock");
      verifyBatch(dependencies, lockFd);
    },
  };
}
