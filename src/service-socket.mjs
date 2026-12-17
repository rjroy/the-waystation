import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { debuglog } from "node:util";
import { issueIdPattern, readStoreEpoch, withStoreLockTimeout } from "./store-init.mjs";
import { orderWork, projectRecords, readIssueCreationIndexLocked, readIssueListLocked, readIssues, storePath } from "./work-query.mjs";
import { requestedProjectAliases, resolveIssueId, resolveProjectId } from "./project-records.mjs";
import { workIssue, workRow } from "./work-view.mjs";
import { isCanonicalGitHubRepository } from "./github-repository.mjs";
import { issueListPriorities, issueListStatuses } from "./issue-list.mjs";
import { observationOperationLocked } from "./observation-operation.mjs";
import { IssueScopeError, sessionOperationLocked } from "./refresh.mjs";
import { IssueClaimConflictError, IssueInputError, IssueNotFoundError, IssueRevisionConflictError,
  IssueTransferConflictError } from "./issue-store.mjs";
import { assertOrdinaryWriter, OrdinaryWriterDeniedError, ReviewWorkerDeniedError, WorkerAlreadyEnrolledError } from "./knowledge-authority.mjs";
import { KnowledgeConflictError, KnowledgeGrantDeniedError, KnowledgeNotFoundError, KnowledgeProposalUnavailableError,
  KnowledgeRevisionConflictError, dispatchKnowledgeLocked, readKnowledgeLocked, runKnowledgeOperationLocked } from "./knowledge-store.mjs";
import { authenticateKnowledgeHost, validateKnowledgeHosts } from "./knowledge-host-auth.mjs";
import { uuidPattern, validKnowledgePath, validKnowledgeScope } from "./knowledge-transaction.mjs";
import { creationOperation, creationRequest, resolveWickCheckout } from "./creation-checkouts.mjs";
import { reconcileWickLocked, stageWickFinish, startWickWorker, wickOptions, wickReadLocked } from "./wick-worker.mjs";
import { magazineInvestigationFor, unavailableMagazineEvidence } from "./magazine-investigation.mjs";
import { hasMagazineStore, magazineRead, pruneMagazineStore } from "./magazine-store.mjs";
import { projectSlug, object } from "./magazine-assignment.mjs";
import { validMagazineInput } from "./magazine-document.mjs";
import { magazinePublishBytes } from "./magazine-manual.mjs";
import { effectiveWickModel, saveWickModelLocked } from "./settings-store.mjs";
import { defaultWickModel, validWickModel } from "./wick-model.mjs";

const maxBody = 16 * 1024;
const maxResponseBytes = 1024 * 1024; // Match the service client's response body limit.
const workerFile = fileURLToPath(import.meta.url);
const log = debuglog("waystation");

export function validateSocketPath(socket) {
  if (typeof socket !== "string" || !isAbsolute(socket) || socket.includes("\0") || resolve(socket) !== socket) {
    throw new Error("WAYSTATION_SOCKET must be an absolute, normalized socket path");
  }
  const parent = dirname(socket);
  if (typeof process.getuid !== "function") throw new Error("Socket ownership cannot be verified");
  const root = parse(parent).root;
  const parts = parent.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (let index = -1; index < parts.length; index++) {
    if (index >= 0) current = join(current, parts[index]);
    const stat = lstatSync(current);
    const trustedOwner = stat.uid === process.getuid() || stat.uid === 0;
    const writable = (stat.mode & 0o022) !== 0;
    if (!stat.isDirectory() || stat.isSymbolicLink() || !trustedOwner ||
        (writable && (stat.mode & 0o1000) === 0)) {
      throw new Error("Socket ancestors must be trusted and not writable without sticky protection");
    }
    if (current === parent && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw new Error("Socket parent must be a private, owner-controlled directory");
    }
  }
}

async function listenPrivate(server, socket) {
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  server.keepAliveTimeout = 1000;
  // Restrict the socket at creation, before the listening callback can run.
  const oldUmask = process.umask();
  process.umask(oldUmask | 0o177);
  try {
    await new Promise((accept, reject) => {
      server.once("error", reject);
      server.listen(socket, accept);
    });
  } finally { process.umask(oldUmask); }
  chmodSync(socket, 0o600);
}

function operatorServer(command) {
  const server = createServer({ connectionsCheckingInterval: 1000 }, (req, res) => {
    const operation = /^\/(publish|commission|status|pause|resume|cancel)$/u.exec(req.url)?.[1];
    if (!operation || req.method !== "POST") return reply(res, 404, { error: "not_found" });
    if (req.headers["content-type"] !== "application/json") return reply(res, 415, { error: "json_required" });
    readBody(req, res, body => {
      try { reply(res, 200, { job: command(operation, body) }); }
      catch { reply(res, 409, { error: "magazine_operation_rejected" }); }
    }, operation === "publish" ? magazinePublishBytes : maxBody);
  });
  server.maxConnections = 16;
  return server;
}

function ensureAbsent(path) {
  try { lstatSync(path); } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("Socket path already exists; remove it only after verifying it is stale");
}

function reply(res, status, body, aliases) {
  let serialized = JSON.stringify(body);
  if (body && Object.hasOwn(body, "projectNames")) {
    const bytes = Buffer.byteLength(serialized);
    if (bytes > maxResponseBytes) {
      // Keep the original inventory even when its optional labels don't fit.
      const { projectNames: _projectNames, ...inventory } = body;
      serialized = JSON.stringify(inventory);
      log("Omitted optional project names from %d-byte service response", bytes);
    }
  }
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  if (aliases) headers["waystation-project-aliases"] = JSON.stringify(aliases);
  res.writeHead(status, headers);
  res.end(serialized);
}

function readBody(req, res, callback, limit = maxBody) {
  let size = 0;
  const chunks = [];
  const timer = setTimeout(() => {
    reply(res, 408, { error: "request_timeout" });
    req.destroy();
  }, 5000);
  const clear = () => clearTimeout(timer);
  req.once("close", clear);
  req.on("error", clear);
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > limit) {
      clear();
      reply(res, 413, { error: "body_too_large" });
      req.destroy();
    } else chunks.push(chunk);
  });
  req.once("end", () => {
    clear();
    let body;
    let nonfinite = false;
    try {
      const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
      body = JSON.parse(source, (_key, value) => {
        if (typeof value === "number" && !Number.isFinite(value)) nonfinite = true;
        return value;
      });
    }
    catch { reply(res, 400, { error: "invalid_json" }); return; }
    if (nonfinite) { reply(res, 400, { error: "invalid_request" }); return; }
    callback(body);
  });
}

function resolveProject(projects, scope) {
  if (scope.project) return resolveProjectId(projects, scope.project) ?? null;
  const matches = projects.filter(({ github }) => github === scope.repository);
  return matches.length > 1 ? false : matches[0]?.slug ?? null;
}

const aliasesFor = (projects, scope, ...refs) =>
  requestedProjectAliases(projects, scope?.project, scope?.expectedProject, ...refs);

function work(store, scope, references) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, scope);
    if (project === false) return { error: "repository_ambiguous" };
    if (!project || (scope.expectedProject && project !== resolveProjectId(projects, scope.expectedProject))) {
      return scope.repository ? { project: null, inProgress: [], ready: [] } : null;
    }
    const result = orderWork(readIssues(store, projects), project);
    const name = projects.find(({ slug }) => slug === project).name;
    return { body: { project, ...(name && name !== project ? { projectName: name } : {}),
      inProgress: result.inProgress.map(workRow), ready: result.ready.map(workRow) },
    aliases: aliasesFor(projects, scope, ...(references ?? [])) };
  }, 3);
}

function issueWork(store, scope, id) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, scope);
    if (project === false) return { error: "repository_ambiguous" };
    if (!project) return { error: "project_unregistered" };
    if (scope.expectedProject && project !== resolveProjectId(projects, scope.expectedProject)) return { error: "issue_unavailable" };
    const snapshot = orderWork(readIssues(store, projects), project);
    const issue = workIssue(snapshot, store, resolveIssueId(projects, id));
    return issue ? { issue, aliases: aliasesFor(projects, scope, id) } : { error: "issue_unavailable" };
  }, 3);
}

function wickRead(store, scope, id, request) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, scope);
    if (project === false) return { status: 409, body: { error: "repository_ambiguous" } };
    if (!project) return { status: 404, body: { error: "project_unregistered" } };
    if (scope.expectedProject && project !== resolveProjectId(projects, scope.expectedProject)) {
      return { status: 404, body: { error: "issue_unavailable" } };
    }
    const epoch = readStoreEpoch(store);
    const snapshot = id === undefined ? readIssueCreationIndexLocked(store, projects, epoch, request.index) : null;
    const dates = snapshot?.index.dates;
    const latestIssueCreatedAt = dates && Object.hasOwn(dates, project) ? dates[project] : null;
    const body = wickReadLocked(store, project, projects, {
      id: resolveIssueId(projects, id), enabled: request.enabled, epoch, latestIssueCreatedAt, records: snapshot?.records,
    });
    if (!body) return { status: 404, body: { error: "issue_unavailable" } };
    return { status: 200, body, aliases: aliasesFor(projects, scope, id), ...(snapshot?.records ? { index: snapshot.index } : {}) };
  }, 3);
}

function issueListRequest(body) {
  if (!plainObject(body)) return null;
  const scope = Object.hasOwn(body, "project")
    ? slug(body.project) && { project: body.project,
      ...(slug(body.expectedProject) ? { expectedProject: body.expectedProject } : {}) }
    : isCanonicalGitHubRepository(body.repository) && { repository: body.repository };
  if (!scope || Object.keys(body).some((key) => !Object.hasOwn(scope, key) &&
      !["status", "priority", "all", "after"].includes(key))) return null;
  const { status, priority, all, after } = body;
  if ((status !== undefined && !issueListStatuses.includes(status)) ||
      (priority !== undefined && !issueListPriorities.includes(priority)) ||
      (all !== undefined && typeof all !== "boolean") ||
      (after !== undefined && !referenceId(after))) return null;
  return { scope, filters: { status, priority, all }, after };
}

function issueListRead(store, { scope, filters, after }) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, scope);
    if (project === false) return { status: 409, body: { error: "repository_ambiguous" } };
    if (!project) return { status: 404, body: { error: "project_unregistered" } };
    if (scope.expectedProject && project !== resolveProjectId(projects, scope.expectedProject)) {
      return { status: 404, body: { error: "project_unregistered" } };
    }
    const aliases = aliasesFor(projects, scope, after);
    after = resolveIssueId(projects, after);
    const { issues } = readIssueListLocked(store, projects, project, filters);
    const rows = [];
    let bytes = Buffer.byteLength(JSON.stringify({ project, issues: [] }));
    for (let i = 0; i < issues.length; i++) {
      const row = issues[i];
      if (after !== undefined && row.id <= after) continue;
      const rowBytes = Buffer.byteLength(JSON.stringify(row)) + (rows.length ? 1 : 0);
      // Reserve the JSON member (and comma) for a cursor when more rows follow.
      const cursorBytes = i + 1 < issues.length ? Buffer.byteLength(JSON.stringify({ next: row.id })) - 1 : 0;
      if (bytes + rowBytes + cursorBytes > maxResponseBytes) {
        if (!rows.length) return { status: 413, body: { error: "issue_row_too_large" } };
        return { status: 200, body: { project, issues: rows, next: rows.at(-1).id }, aliases };
      }
      rows.push(row);
      bytes += rowBytes;
    }
    return { status: 200, body: { project, issues: rows }, aliases };
  }, 3);
}

const issueArguments = {
  get: ["id"], find: ["query", "targetProject"],
  create: ["type", "name", "parent", "blocked_by", "priority", "status", "description", "notes", "targetProject"],
  patch: ["id", "revision", "changes"], claim: ["id"],
  release: ["id", "epoch", "generation"], takeover: ["id", "previousSession", "epoch", "generation"],
  "transfer-preview": ["id", "destination"], "transfer-confirm": ["id", "destination", "token"],
};
const issueRequired = {
  get: ["id"], find: [], create: ["type", "name"], patch: ["id", "revision", "changes"],
  claim: ["id"], release: ["id", "epoch", "generation"],
  takeover: ["id", "previousSession", "epoch", "generation"],
  "transfer-preview": ["id", "destination"], "transfer-confirm": ["id", "destination", "token"],
};
const slug = (value) => typeof value === "string" && /^[a-z0-9]+$/.test(value) && value !== "global";
const sessionAssertion = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(value);
// Historical CLI claims accept any nonblank string as their stored owner.
const storedSession = (value) => typeof value === "string" && !!value.trim();

const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const referenceId = (value) => typeof value === "string" &&
  /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*(?![\s\S])/.test(value);

function refreshRequest(body) {
  if (!plainObject(body)) return null;
  const project = validKnowledgeScope(body.project) && body.project !== "global";
  const repository = isCanonicalGitHubRepository(body.repository);
  const scopeKeys = project ? ["project"] : ["repository", "expectedProject"];
  const fields = ["issueIds", "knowledgePaths", "issueRefs", "knowledgeRefs"];
  if (project === repository || (!project && (!validKnowledgeScope(body.expectedProject) || body.expectedProject === "global")) ||
      Object.keys(body).some((key) => ![...scopeKeys, ...fields].includes(key))) return null;
  const input = {};
  let count = 0;
  for (const field of fields) {
    if (!Object.hasOwn(body, field)) continue;
    if (!Array.isArray(body[field])) return null;
    count += body[field].length;
    input[field] = body[field];
  }
  if (count > 20 ||
      input.issueIds?.some((id) => !referenceId(id)) ||
      input.knowledgePaths?.some((path) => !validKnowledgePath(path)) ||
      input.issueRefs?.some((ref) => !plainObject(ref) || Object.keys(ref).length !== 2 ||
        !validKnowledgeScope(ref.project) || ref.project === "global" || !referenceId(ref.id)) ||
      input.knowledgeRefs?.some((ref) => !plainObject(ref) || Object.keys(ref).length !== 2 ||
        !validKnowledgeScope(ref.scope) || !validKnowledgePath(ref.path))) return null;
  return { scope: project ? { project: body.project } : { repository: body.repository, expectedProject: body.expectedProject }, input };
}

function knowledgeRead(store, request) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    if (request.scope !== "global" && !resolveProjectId(projects, request.scope)) {
      return { status: 404, body: { error: "project_unregistered" } };
    }
    try {
      return { status: 200, body: readKnowledgeLocked(store, request, projects),
        aliases: requestedProjectAliases(projects, request.scope) };
    } catch (error) {
      if (error instanceof KnowledgeNotFoundError) return { status: 404, body: { error: "knowledge_unavailable" } };
      throw error;
    }
  }, 3);
}

const exactFields = (value, fields) => plainObject(value) && Object.keys(value).length === fields.length &&
  fields.every((field) => Object.hasOwn(value, field));
const hostText = (value, limit) => typeof value === "string" && Buffer.byteLength(value) <= limit &&
  Buffer.from(value).toString("utf8") === value;
const hostRevision = (value) => typeof value === "string" && /^[a-f0-9]{64}(?![\s\S])/.test(value);

function hostChange(input, operation, proposal = false) {
  const fields = [...(proposal ? ["operation"] : []), "scope", "path",
    ...(operation === "add" ? [] : ["revision"]), ...(operation === "remove" ? [] : ["content"])];
  return exactFields(input, fields) && validKnowledgeScope(input.scope) && validKnowledgePath(input.path) &&
    (operation === "add" || hostRevision(input.revision)) &&
    (operation === "remove" || hostText(input.content, 32 * 1024));
}

function hostKnowledgeRequest(operation, body) {
  if (!plainObject(body) || Object.keys(body).length !== 2 || !plainObject(body.caller) ||
      Object.keys(body.caller).length !== 2 || !sessionAssertion(body.caller.session) ||
      !plainObject(body.caller.scope) || !plainObject(body.input)) return null;
  const scope = body.caller.scope;
  const project = validKnowledgeScope(scope.project) && scope.project !== "global";
  const repository = isCanonicalGitHubRepository(scope.repository);
  if (project === repository ||
      (project && (Object.keys(scope).length !== 1 || !Object.hasOwn(scope, "project"))) ||
      (repository && (Object.keys(scope).length !== 2 || !Object.hasOwn(scope, "expectedProject") ||
        !validKnowledgeScope(scope.expectedProject) || scope.expectedProject === "global"))) return null;
  const input = body.input;
  if (operation === "dispatch-bind") {
    if (!exactFields(input, ["reservation"]) || typeof input.reservation !== "string" ||
        !/^[A-Za-z0-9_-]{43}(?![\s\S])/.test(input.reservation)) return null;
  } else if (["dispatch-prepare", "dispatch-check"].includes(operation)) {
    const fields = ["proposal", "role", "workerSession", ...(operation === "dispatch-check" ? ["generation", "revision"] : [])];
    if (!exactFields(input, fields) || typeof input.proposal !== "string" || !uuidPattern.test(input.proposal) ||
        !["curator", "reviewer"].includes(input.role) || !sessionAssertion(input.workerSession) ||
        (operation === "dispatch-check" && (!Number.isSafeInteger(input.generation) || input.generation < 1 ||
          !hostRevision(input.revision)))) return null;
  } else if (["add", "patch", "remove"].includes(operation)) {
    if (!hostChange(input, operation)) return null;
  } else if (operation === "import") {
    if (!exactFields(input, ["project", "data"]) || !validKnowledgeScope(input.project) ||
        input.project === "global" || !hostText(input.data, 4 * 1024 * 1024) || !input.data.trim()) return null;
  } else {
    const fields = ["proposal", ...(operation === "proposal-get" ? [] : ["generation", "revision"]),
      ...(operation === "proposal-edit" ? ["changes"] : []), ...(operation === "reject" ? ["reason"] : [])];
    if (!exactFields(input, fields) || typeof input.proposal !== "string" || !uuidPattern.test(input.proposal) ||
        (operation !== "proposal-get" && (!Number.isSafeInteger(input.generation) || input.generation < 1 ||
          !hostRevision(input.revision))) ||
        (operation === "reject" && (!hostText(input.reason, 4096) || !input.reason.trim()))) return null;
    if (operation === "proposal-edit" &&
        (!Array.isArray(input.changes) || !input.changes.length || input.changes.length > 20 ||
          input.changes.some((change) => !plainObject(change) || !["add", "patch", "remove"].includes(change.operation) ||
            !hostChange(change, change.operation, true)))) return null;
    if (operation === "proposal-edit") {
      const paths = input.changes.map(({ path }) => path).sort();
      if (paths.some((path, index) => index > 0 && (path === paths[index - 1] || path.startsWith(`${paths[index - 1]}/`)))) return null;
    }
  }
  return { caller: { session: body.caller.session, scope }, input };
}

function hostKnowledgeOperation(store, operation, request) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, request.caller.scope);
    if (project === false) return { status: 409, body: { error: "repository_ambiguous" } };
    if (!project) return { status: 404, body: { error: "project_unregistered" } };
    if (request.caller.scope.repository && project !== resolveProjectId(projects, request.caller.scope.expectedProject)) {
      return { status: 404, body: { error: "project_unavailable" } };
    }
    if (["add", "patch", "remove"].includes(operation) && request.input.scope !== "global" &&
        !resolveProjectId(projects, request.input.scope)) {
      return { status: 400, body: { error: "invalid_request" } };
    }
    if ((operation === "import" && resolveProjectId(projects, request.input.project) !== project) ||
        (operation === "proposal-edit" && request.input.changes.some((change) => resolveProjectId(projects, change.scope) !== project))) {
      return { status: 400, body: { error: "invalid_request" } };
    }
    try {
      if (operation.startsWith("dispatch-")) {
        return { status: 200, body: dispatchKnowledgeLocked(store, operation, {
          input: request.input, project, caller: request.caller.session, host: request.host, snapshot: request.snapshot,
        }) };
      }
      if (["add", "patch", "remove", "import"].includes(operation)) assertOrdinaryWriter(store, request.caller.session);
      const sessionID = `host:${request.host}:${request.caller.session}`;
      return { status: 200, body: runKnowledgeOperationLocked(store, operation, request.input, { sessionID, expectedProject: project }),
        aliases: aliasesFor(projects, request.caller.scope, request.input.scope) };
    } catch (error) {
      if (error instanceof OrdinaryWriterDeniedError || error instanceof ReviewWorkerDeniedError ||
          error instanceof KnowledgeGrantDeniedError) return { status: 403, body: { error: "write_forbidden" } };
      if (error instanceof KnowledgeProposalUnavailableError) return { status: 404, body: { error: "proposal_unavailable" } };
      if (error instanceof KnowledgeRevisionConflictError) return { status: 409, body: { error: "revision_conflict" } };
      if (error instanceof KnowledgeConflictError) return { status: 409, body: { error: "knowledge_conflict" } };
      if (error instanceof WorkerAlreadyEnrolledError) return { status: 409, body: { error: "worker_already_enrolled" } };
      throw error;
    }
  }, 3);
}

function refreshRead(store, request) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, request.scope);
    if (project === false) return { status: 409, body: { error: "repository_ambiguous" } };
    if (!project) return { status: 404, body: { error: "project_unregistered" } };
    if (request.scope.repository && project !== resolveProjectId(projects, request.scope.expectedProject)) {
      return { status: 404, body: { error: "project_unavailable" } };
    }
    if (request.input.issueRefs?.some(({ project: target }) => !resolveProjectId(projects, target)) ||
        request.input.knowledgeRefs?.some(({ scope }) => scope !== "global" && !resolveProjectId(projects, scope))) {
      return { status: 400, body: { error: "invalid_request" } };
    }
    const snapshot = orderWork(readIssues(store, projects), project);
    try {
      const { issueIds = [], issueRefs = [], knowledgeRefs = [] } = request.input;
      return { status: 200, body: sessionOperationLocked(store, snapshot, "service-read", "refresh", request.input),
        aliases: aliasesFor(projects, request.scope, ...issueIds, ...issueRefs.flatMap(({ project, id }) => [project, id]),
          ...knowledgeRefs.map(({ scope }) => scope)) };
    } catch (error) {
      if (error instanceof IssueScopeError) return { status: 404, body: { error: "issue_unavailable" } };
      throw error;
    }
  }, 3);
}

function issueRequest(operation, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const project = slug(body.project);
  const repository = isCanonicalGitHubRepository(body.repository);
  const scopeKeys = project ? ["project"] : ["repository", "expectedProject"];
  const allowed = new Set([...scopeKeys, "session", ...issueArguments[operation]]);
  if (project === repository || (!project && !slug(body.expectedProject)) ||
      Object.keys(body).some((key) => !allowed.has(key)) ||
      issueRequired[operation].some((key) => !Object.hasOwn(body, key)) ||
      (body.session !== undefined && !sessionAssertion(body.session)) ||
      (Object.hasOwn(body, "id") && (typeof body.id !== "string" || !issueIdPattern.test(body.id))) ||
      (Object.hasOwn(body, "targetProject") && !slug(body.targetProject)) ||
      (Object.hasOwn(body, "destination") && !slug(body.destination)) ||
      (Object.hasOwn(body, "previousSession") && !storedSession(body.previousSession)) ||
      (Object.hasOwn(body, "generation") && (!Number.isSafeInteger(body.generation) || body.generation < 1)) ||
      (Object.hasOwn(body, "changes") && (!body.changes || typeof body.changes !== "object" ||
        Array.isArray(body.changes) || Object.keys(body.changes).some((key) =>
          !["name", "type", "parent", "blocked_by", "priority", "status", "description", "notes"].includes(key))))) return null;
  const scope = project ? { project: body.project } : { repository: body.repository, expectedProject: body.expectedProject };
  const input = {};
  for (const key of issueArguments[operation]) {
    if (Object.hasOwn(body, key)) input[key === "targetProject" ? "project" : key] = body[key];
  }
  return { scope, input, session: body.session };
}

function applicationIssue(store, operation, request) {
  return withStoreLockTimeout(store, () => {
    const projects = projectRecords(store);
    const project = resolveProject(projects, request.scope);
    if (project === false) return { status: 409, body: { error: "repository_ambiguous" } };
    if (!project) return { status: 404, body: { error: "project_unregistered" } };
    if (request.scope.repository && project !== resolveProjectId(projects, request.scope.expectedProject)) {
      return { status: 404, body: { error: "issue_unavailable" } };
    }
    try {
      return { status: 200, body: sessionOperationLocked(store, { project }, request.session ?? "service-read", operation, request.input),
        aliases: aliasesFor(projects, request.scope, request.input.id, request.input.project, request.input.destination) };
    } catch (error) {
      let status, code;
      if (error instanceof IssueNotFoundError || error instanceof IssueScopeError) [status, code] = [404, "issue_unavailable"];
      else if (error instanceof IssueClaimConflictError) [status, code] = [409, "claim_conflict"];
      else if (error instanceof IssueRevisionConflictError) [status, code] = [409, "revision_conflict"];
      else if (error instanceof IssueTransferConflictError) [status, code] = [409, "transfer_conflict"];
      else if (error instanceof OrdinaryWriterDeniedError) [status, code] = [403, "write_forbidden"];
      else if (error instanceof IssueInputError) [status, code] = [400, "invalid_request"];
      else throw error;
      return { status, body: { error: code } };
    }
  }, 3);
}

function selectionRegistry(options, readProjects) {
  const { now = Date.now, ttlMs = 30_000, maxEntries = 512 } = options;
  const entries = new Map();
  const identifiers = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const validScope = (body) => typeof body.project === "string" &&
    /^[a-z0-9]+$/.test(body.project) && body.project !== "global" &&
    identifiers(body.coreId) && identifiers(body.terminalId);
  const prune = (time) => {
    for (const [key, entry] of entries) if (time >= entry.expiresAt) entries.delete(key);
  };
  return async (route, body) => {
    const report = route === "/v1/selection/report";
    const keys = report
      ? ["project", "coreId", "terminalId", "sessionId", "publisherId", "sequence"]
      : ["project", "coreId", "terminalId"];
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== keys.length || keys.some((key) => !Object.hasOwn(body, key)) ||
        !validScope(body) || (report && (!identifiers(body.publisherId) ||
          !(body.sessionId === null || identifiers(body.sessionId)) ||
          !Number.isSafeInteger(body.sequence) || body.sequence < 0))) {
      return { status: 400, body: { error: "invalid_request" } };
    }
    const projects = await readProjects();
    const project = resolveProjectId(projects, body.project);
    if (!project) return { status: 404, body: { error: "project_unregistered" } };
    const time = now();
    if (!Number.isFinite(time)) return { status: 503, body: { error: "selection_unavailable" } };
    prune(time);
    const key = JSON.stringify([body.coreId, body.terminalId]);
    const current = entries.get(key);
    if (!report) {
      const selection = current && resolveProjectId(projects, current.project) === project && current.sessionId !== null
        ? { project, coreId: body.coreId, terminalId: body.terminalId, sessionId: current.sessionId }
        : null;
      return { status: 200, body: { selection }, aliases: aliasesFor(projects, body) };
    }
    if (current?.publisherId === body.publisherId && body.sequence <= current.sequence) {
      return { status: 409, body: { error: "stale_sequence" } };
    }
    if (!current && entries.size >= maxEntries) return { status: 503, body: { error: "selection_capacity" } };
    entries.set(key, {
      project, sessionId: body.sessionId, publisherId: body.publisherId,
      sequence: body.sequence, expiresAt: time + ttlMs,
    });
    return { status: 200, body: { ok: true } };
  };
}

function dispatchReservations() {
  const reservations = new Map();
  const scopeKey = (scope) => JSON.stringify([scope.project ?? null, scope.repository ?? null, scope.expectedProject ?? null]);
  const prune = () => {
    const now = Date.now();
    for (const [key, value] of reservations) if (value.expires <= now) reservations.delete(key);
  };
  return {
    available() { prune(); return reservations.size < 256; },
    create(host, caller, input, snapshot) {
      prune();
      if (reservations.size >= 256) return null;
      let key;
      do { key = randomBytes(32).toString("base64url"); } while (reservations.has(key));
      reservations.set(key, { host, session: caller.session, scope: scopeKey(caller.scope), input, snapshot, expires: Date.now() + 120_000 });
      return key;
    },
    consume(key, host, caller) {
      prune();
      const entry = reservations.get(key);
      if (!entry || entry.host !== host || entry.session !== caller.session || entry.scope !== scopeKey(caller.scope)) return null;
      reservations.delete(key);
      return entry;
    },
  };
}

function validateSelection(options) {
  if (options === undefined) return;
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some((key) => !["now", "ttlMs", "maxEntries"].includes(key)) ||
      (options.now !== undefined && typeof options.now !== "function") ||
      (options.ttlMs !== undefined && (!Number.isSafeInteger(options.ttlMs) || options.ttlMs < 1 || options.ttlMs > 86_400_000)) ||
      (options.maxEntries !== undefined && (!Number.isSafeInteger(options.maxEntries) || options.maxEntries < 1 || options.maxEntries > 4096))) {
    throw new Error("Invalid selection configuration");
  }
}

class WorkerCapacityError extends Error {}

const activeWorkerLimit = 4;
const foregroundPendingLimit = 12;
const workerDeadlineMs = 4500;
const queuedReadOperations = new Set([
  "work", "issue", "issue-list", "application-issue/find", "application-issue/get",
  "creation/list", "creation/identify",
  "observation/projects", "observation/overview", "observation/list", "observation/get",
  "wick-read", "settings/get",
  "magazine/manifest", "magazine/page",
]);

// Each bounded worker uses the same lock and recovery path as local callers.
// A separate process keeps synchronous flock and filesystem work off the listener.
function startWorker(input, finish, producerFd) {
  const stdio = ["ignore", "ignore", "ignore", "ipc", "pipe"];
  if (producerFd !== undefined) stdio.push(producerFd); // fd 5: producer lease
  const child = spawn(process.execPath, [workerFile, "--service-worker"], {
    detached: true, stdio,
  });
  let result;
  let failure;
  let cancelled = false;
  const cancel = () => {
    if (cancelled || child.exitCode !== null || child.signalCode !== null) return;
    cancelled = true;
    if (child.pid === undefined) return;
    // flock inherits the worker's process group and must not outlive it.
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  child.stdio[4].on("error", (error) => { failure = error; cancel(); });
  child.on("message", (message) => {
    if (message?.type === "ready" && !cancelled) {
      child.send(input, (error) => { if (error) { failure = error; cancel(); } });
    } else if (message?.type === "result") {
      result = message;
      // Disarm only after all locked work has completed.
      child.stdio[4].end("D");
    }
  });
  child.once("error", (error) => { failure = error; });
  child.once("exit", () => child.stdio[4].destroy());
  child.once("close", (code) => {
    if (failure || cancelled || code !== 0 || !result?.ok) finish(failure ?? new Error("worker failed or timed out"));
    else finish(null, result.value);
  });
  return cancel;
}

function workers(store, maxPending = 0) {
  const active = new Set();
  const pending = new Set();
  let stopping = false;

  function report(operation, reason, waitMs = 0) {
    if (maxPending > 0) {
      log("Worker pool: operation=%s reason=%s depth=%d wait_ms=%d", operation, reason, pending.size, Math.round(waitMs));
    }
  }

  function dispatchPending() {
    while (!stopping && active.size < activeWorkerLimit && pending.size) {
      const task = pending.values().next().value;
      pending.delete(task);
      task.start();
    }
  }

  function run(operation, scope, id, request, response, producerFd) {
    const queueable = maxPending > 0 && queuedReadOperations.has(operation);
    const saturated = active.size >= activeWorkerLimit;
    if (stopping || (saturated && (!queueable || pending.size >= maxPending))) {
      report(operation, stopping ? "stopping" : queueable ? "queue_full" : "workers_full");
      const error = stopping ? new Error("worker unavailable") : new WorkerCapacityError("worker unavailable");
      return { promise: Promise.reject(error), cancel() {} };
    }

    const admittedAt = performance.now();
    const deadline = admittedAt + workerDeadlineMs;
    let task;
    const promise = new Promise((resolveTask, reject) => {
      let cancelActive;
      const discard = (reason) => {
        clearTimeout(timer);
        if (reason === "queue_deadline") report(operation, reason, performance.now() - admittedAt);
        reject(new Error("worker unavailable"));
      };
      task = {
        start() {
          // The socket can be destroyed before its response emits "close".
          if (saturated && (response?.destroyed || response?.socket?.destroyed)) {
            discard("disconnected");
            return;
          }
          if (queueable && performance.now() >= deadline) { discard("queue_deadline"); return; }
          try {
            cancelActive = startWorker({ store, operation, scope, id, request }, (error, value) => {
              clearTimeout(timer);
              active.delete(cancelActive);
              if (error) reject(error);
              else if (queueable && performance.now() >= deadline) reject(new Error("worker timed out"));
              else resolveTask(value);
              // Keep cancelled workers in the active limit until their child closes.
              dispatchPending();
            }, producerFd);
            active.add(cancelActive);
          } catch (error) {
            clearTimeout(timer);
            reject(error);
          }
        },
        cancel(reason) {
          if (pending.delete(task)) discard(reason);
          else cancelActive?.();
        },
      };
      // Queueing spends the same deadline as startup and execution.
      const timer = setTimeout(() => task.cancel("queue_deadline"), workerDeadlineMs);
      if (!saturated) task.start();
      else {
        pending.add(task);
        if (pending.size === 1) report(operation, "queued_workers_full");
      }
    });
    return { promise, cancel: () => task.cancel("disconnected") };
  }
  return {
    run,
    stop() {
      stopping = true;
      for (const task of pending) task.cancel("stopping");
      for (const cancel of active) cancel();
    },
  };
}

export async function startService({
  store: configuredStore, socket, signal, ingress, selection, observationWrite, applicationWrite,
  knowledgeHosts, wick, wickModel, magazine,
}) {
  if (ingress !== undefined && (!ingress || typeof ingress !== "object" || Array.isArray(ingress) ||
      !["local", "tailscale"].includes(ingress.mode) || Object.keys(ingress).some((key) => key !== "mode"))) {
    throw new Error("Invalid ingress configuration");
  }
  validateSelection(selection);
  if (observationWrite !== undefined && typeof observationWrite !== "boolean") {
    throw new Error("Invalid observation write configuration");
  }
  if (applicationWrite !== undefined && typeof applicationWrite !== "boolean") {
    throw new Error("Invalid application write configuration");
  }
  const hooks = ["reserveInference", "beforeGuardOpen", "beforeHeadSwitch", "afterHeadSwitch", "clock", "runner"];
  if (magazine !== undefined && (!object(magazine) || magazine.operatorSocket === socket ||
      ((magazine.reserveInference !== undefined || magazine.magazineDirectory !== undefined) &&
        (typeof magazine.magazineDirectory !== "string" || !isAbsolute(magazine.magazineDirectory))) ||
      (magazine.runner && (typeof magazine.reserveInference !== "function" || magazine.runner.requiresMagazineReservation !== true ||
        typeof magazine.runner.cancelMagazine !== "function")) ||
      Object.keys(magazine).some(key => hooks.includes(key) ? typeof magazine[key] !== "function"
        : !["operatorSocket", "magazineDirectory"].includes(key)))) {
    throw new Error("Invalid Wick magazine authority configuration");
  }
  const magazineOptions = magazine && { ...magazine };
  if (magazineOptions) validateSocketPath(magazineOptions.operatorSocket);
  const magazineShutdown = new AbortController();
  const hosts = validateKnowledgeHosts(knowledgeHosts);
  const store = storePath(configuredStore);
  const wickConfig = wickOptions(wick, ({ project }) => wickPool.run("wick-checkout", undefined, undefined, { project }).promise);
  const fallbackModel = wickModel ?? wick?.model ?? defaultWickModel;
  const wickPool = wickConfig ? workers(store) : null;
  const pool = workers(store, foregroundPendingLimit);
  validateSocketPath(socket);
  // Cooperating launchers cannot race each other between the check and bind.
  // A stale guard is deliberately not removed automatically.
  const guard = `${socket}.lock`;
  mkdirSync(guard, { mode: 0o700 });
  let server, operator, press, retentionTimer, magazineMaintenance;
  let wickWorker;
  // Bounded read workers are short-lived. Keep the last derived index in the
  // listener and let each worker revalidate it under the canonical lock.
  let wickIssueIndex;
  const abort = () => {
    magazineShutdown.abort();
    if (operator?.listening) operator.close();
    clearTimeout(retentionTimer);
    magazineMaintenance?.stop();
    wickWorker?.stop();
    wickPool?.stop();
    pool.stop();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) throw new Error("Service startup cancelled");
    ensureAbsent(socket);
    await pool.run("startup").promise;
    // A saved override can replace an invalid bootstrap model. With the
    // What's Next worker off, an operator can repair it via Settings.
    if (wickConfig && !validWickModel(fallbackModel)) effectiveWickModel(store, fallbackModel);
    const handleSelection = selection === undefined ? null : selectionRegistry(selection, () => pool.run("startup").promise);
    const reservations = dispatchReservations();
    let heavyKnowledgeRequests = 0;
    if (signal?.aborted) throw new Error("Service startup cancelled");
    server = createServer({ connectionsCheckingInterval: 1000 }, (req, res) => {
      if (req.method !== "POST") { reply(res, 405, { error: "method_not_allowed" }); return; }
      if (req.url === "/v1/issue/claim" && applicationWrite !== true) { reply(res, 403, { error: "session_unassociated" }); return; }
      const selectionRoute = req.url === "/v1/selection/report" || req.url === "/v1/selection/lookup";
      const issueRoute = req.url === "/v1/work/issue";
      const wickRoute = /^\/v1\/wick\/(latest|issue)$/.exec(req.url)?.[1];
      const magazineInvestigateRoute = req.url === "/v1/wick/magazine/investigate";
      const magazineRoute = /^\/v1\/wick\/magazine\/(manifest|page)$/.exec(req.url)?.[1];
      const settingsRoute = req.url === "/v1/settings/get" ? "get" : req.url === "/v1/settings/update" ? "update" : null;
      const creationRoute = /^\/v1\/creation\/(list|identify|remember|resolve)$/.exec(req.url)?.[1];
      const applicationIssueRoute = /^\/v1\/issue\/(get|find|create|patch|claim|release|takeover|transfer-preview|transfer-confirm)$/.exec(req.url)?.[1];
      const readRoute = req.url === "/v1/knowledge/get" ? "knowledge-get" : req.url === "/v1/refresh" ? "refresh" :
        req.url === "/v1/issue/list" ? "issue-list" : null;
      const hostOperation = /^\/v1\/knowledge\/host\/(add|patch|remove|import|proposal-get|proposal-edit|accept|reject|dispatch-prepare|dispatch-bind|dispatch-check)$/.exec(req.url)?.[1];
      const observation = /^\/v1\/observation\/(projects|overview|list|get|create|patch)$/.exec(req.url)?.[1];
      if (req.url !== "/v1/work" && !issueRoute && !wickRoute && !creationRoute && !applicationIssueRoute && !readRoute &&
          !magazineInvestigateRoute && !magazineRoute && !settingsRoute && !hostOperation && !observation &&
          !(selectionRoute && handleSelection)) {
        reply(res, 404, { error: "not_found" }); return;
      }
      let host;
      if (hostOperation) {
        if (applicationWrite !== true || !hosts?.size) { reply(res, 403, { error: "write_disabled" }); return; }
        host = authenticateKnowledgeHost(req.headers.authorization, hosts);
        if (!host) { reply(res, 401, { error: "unauthorized" }); return; }
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
        reply(res, 415, { error: "json_required" }); return;
      }
      if (["import", "proposal-edit", "proposal-get", "accept", "reject"].includes(hostOperation)) {
        if (heavyKnowledgeRequests >= 2) {
          res.setHeader("connection", "close");
          reply(res, 503, { error: "service_busy" });
          req.resume();
          return;
        }
        heavyKnowledgeRequests++;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          heavyKnowledgeRequests--;
        };
        res.once("finish", release);
        res.once("close", release);
      }
      readBody(req, res, async (body) => {
        if (magazineInvestigateRoute) {
          // An active authority-local run and its capability grant access.
          // Client selectors and regular Magazine read permissions do not.
          let result;
          try {
            if (!magazineShutdown.signal.aborted) {
              result = await magazineInvestigationFor(store, body)?.();
            }
          } catch {
            // Do not disclose why a capability or its evidence query failed.
            log("Magazine investigation failed");
          }
          if (!res.destroyed) {
            const issued = result && !result.error;
            log("Magazine investigation %s", issued ? "issued" : "denied");
            if (issued) reply(res, 200, result);
            else reply(res, 403, unavailableMagazineEvidence);
          }
          return;
        }
        if (magazineRoute) {
          if (!object(body)) return reply(res, 400, { error: "invalid_request" });
          const { project, ...input } = body;
          if ((project !== undefined && !projectSlug(project)) || !validMagazineInput(magazineRoute, input)) {
            return reply(res, 400, { error: "invalid_request" });
          }
          try {
            const now = magazineOptions?.clock?.();
            if (now !== undefined && (!Number.isSafeInteger(now) || now < 0)) throw new Error("Invalid clock");
            const task = pool.run(`magazine/${magazineRoute}`, undefined, undefined, { input: body, now }, res);
            res.once("close", task.cancel);
            const result = await task.promise;
            if (!res.destroyed) reply(res, result.status, result.body, result.aliases);
          } catch {
            if (!res.destroyed) reply(res, 503, { error: "magazine_unavailable" });
          }
          return;
        }
        if (settingsRoute) {
          const write = settingsRoute === "update";
          const canWrite = applicationWrite === true;
          if (write && !canWrite) {
            log("Settings update denied: writes disabled");
            reply(res, 403, { error: "write_disabled" });
            return;
          }
          if (!exactFields(body, write ? ["wickModel"] : []) || (write && !validWickModel(body.wickModel))) {
            reply(res, 400, { error: "invalid_request" }); return;
          }
          const task = pool.run(`settings/${settingsRoute}`, undefined, undefined,
            write ? { wickModel: body.wickModel } : { fallbackModel }, res);
          const cancelOnClose = () => { if (!write && !res.writableFinished) task.cancel(); };
          res.once("close", cancelOnClose);
          try {
            const model = await task.promise;
            if (write) console.error("waystation-settings %s", JSON.stringify({ event: "wick_model_saved" }));
            if (!res.destroyed) reply(res, 200, { wickModel: model, canWrite });
          } catch (error) {
            let code = "read_failed";
            if (write) {
              code = error instanceof WorkerCapacityError ? "service_busy" : "write_outcome_unknown";
              if (code === "write_outcome_unknown") {
                console.error("waystation-settings %s", JSON.stringify({ event: "wick_model_save_unconfirmed" }));
              }
            }
            log("Settings %s failed: %s", settingsRoute, code);
            if (!res.destroyed) reply(res, 503, { error: code });
          } finally {
            res.off("close", cancelOnClose);
          }
          return;
        }
        if (creationRoute) {
          const write = creationRoute === "remember";
          if (write && applicationWrite !== true) { reply(res, 403, { error: "write_disabled" }); return; }
          const request = creationRequest(creationRoute, body);
          if (!request) { reply(res, 400, { error: "invalid_request" }); return; }
          const task = pool.run(`creation/${creationRoute}`, undefined, undefined, request, res);
          const cancelOnClose = () => { if (!res.writableFinished) task.cancel(); };
          res.once("close", cancelOnClose);
          try {
            const result = await task.promise;
            log("Creation %s completed: %d %s", creationRoute, result.status, result.body.error ?? "ok");
            if (res.destroyed) return;
            // Older remember clients treat extra response fields as an unknown write outcome.
            if (write && result.status === 200 && req.headers["waystation-creation-fields"] !== "projectName") {
              const { project, systemId, folder } = result.body;
              reply(res, 200, { project, systemId, folder }, result.aliases);
              return;
            }
            reply(res, result.status, result.body, result.aliases);
          } catch (error) {
            if (write && error instanceof WorkerCapacityError) {
              if (!res.destroyed) reply(res, 503, { error: "service_busy" });
            } else {
              if (!res.destroyed && !(error instanceof WorkerCapacityError)) {
                log("Creation %s worker failed or was interrupted", creationRoute);
              }
              if (!res.destroyed) reply(res, 503, { error: write ? "write_outcome_unknown" : "read_failed" });
            }
          } finally {
            res.off("close", cancelOnClose);
          }
          return;
        }
        if (hostOperation) {
          const request = hostKnowledgeRequest(hostOperation, body);
          if (!request) { reply(res, 400, { error: "invalid_request" }); return; }
          if (hostOperation === "dispatch-prepare" && !reservations.available()) {
            reply(res, 503, { error: "dispatch_capacity" }); return;
          }
          if (hostOperation === "dispatch-bind") {
            const entry = reservations.consume(request.input.reservation, host, request.caller);
            if (!entry) { reply(res, 403, { error: "reservation_unavailable" }); return; }
            request.input = entry.input;
            request.snapshot = entry.snapshot;
          }
          const task = pool.run(`knowledge-host/${hostOperation}`, undefined, undefined, { ...request, host });
          const cancelOnClose = () => { if (!res.writableFinished) task.cancel(); };
          res.once("close", cancelOnClose);
          try {
            const result = await task.promise;
            if (hostOperation === "dispatch-prepare" && result.status === 200) {
              if (res.destroyed) return;
              const reservation = reservations.create(host, request.caller, request.input, result.body);
              if (!reservation) { reply(res, 503, { error: "dispatch_capacity" }); return; }
              reply(res, 200, { reservation });
              return;
            }
            if (!res.destroyed) reply(res, result.status, result.body, result.aliases);
          } catch {
            if (!res.destroyed) reply(res, 503, { error: ["proposal-get", "dispatch-check"].includes(hostOperation) ? "read_failed" : "write_outcome_unknown" });
          } finally {
            res.off("close", cancelOnClose);
          }
          return;
        }
        if (selectionRoute) {
          try {
            const result = await handleSelection(req.url, body);
            if (!res.destroyed) reply(res, result.status, result.body, result.aliases);
          } catch {
            if (!res.destroyed) reply(res, 503, { error: "selection_unavailable" });
          }
          return;
        }
        if (readRoute) {
          let request;
          if (readRoute === "knowledge-get") {
            if (plainObject(body) && Object.keys(body).length === 2 &&
                validKnowledgeScope(body.scope) && validKnowledgePath(body.path)) {
              request = { scope: body.scope, path: body.path };
            }
          } else if (readRoute === "issue-list") request = issueListRequest(body);
          else request = refreshRequest(body);
          if (!request) { reply(res, 400, { error: "invalid_request" }); return; }
          const task = pool.run(readRoute, undefined, undefined, request, res);
          const cancelOnClose = () => { if (!res.writableFinished) task.cancel(); };
          res.once("close", cancelOnClose);
          try {
            const result = await task.promise;
            if (!res.destroyed) reply(res, result.status, result.body, result.aliases);
          } catch {
            if (!res.destroyed) reply(res, 503, { error: "read_failed" });
          } finally {
            res.off("close", cancelOnClose);
          }
          return;
        }
        if (applicationIssueRoute) {
          const write = !["get", "find", "transfer-preview"].includes(applicationIssueRoute);
          if (write && applicationWrite !== true) { reply(res, 403, { error: "write_disabled" }); return; }
          const request = issueRequest(applicationIssueRoute, body);
          if (!request) { reply(res, 400, { error: "invalid_request" }); return; }
          if (write && !sessionAssertion(request.session)) { reply(res, 403, { error: "session_unassociated" }); return; }
          const task = pool.run(`application-issue/${applicationIssueRoute}`, undefined, undefined, request, write ? undefined : res);
          const cancelOnClose = () => { if (!res.writableFinished) task.cancel(); };
          res.once("close", cancelOnClose);
          try {
            const result = await task.promise;
            if (!res.destroyed) reply(res, result.status, result.body, result.aliases);
          } catch {
            if (!res.destroyed) reply(res, 503, { error: write ? "write_outcome_unknown" : "read_failed" });
          } finally {
            res.off("close", cancelOnClose);
          }
          return;
        }
        if (observation) {
          const write = observation === "create" || observation === "patch";
          if (write && observationWrite !== true) { reply(res, 403, { error: "write_disabled" }); return; }
          const inventory = observation === "projects" || observation === "overview";
          const required = [...(inventory ? [] : ["project"]), ...(["get", "patch"].includes(observation) ? ["id"] : []),
            ...(observation === "create" ? ["text"] : []), ...(observation === "patch" ? ["revision"] : [])];
          const allowed = new Set(["project", "expectedProject", ...required, ...(observation === "patch" ? ["text", "status"] : []),
            ...(observation === "list" ? ["after"] : [])]);
          const validText = (value) => typeof value === "string" && !!value.trim() &&
            !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
          if (!body || typeof body !== "object" || Array.isArray(body) ||
              Object.keys(body).some((key) => !allowed.has(key)) || required.some((key) => !Object.hasOwn(body, key)) ||
              (Object.hasOwn(body, "project") && !slug(body.project)) ||
              (Object.hasOwn(body, "expectedProject") && (!slug(body.expectedProject) || !slug(body.project))) ||
              (Object.hasOwn(body, "id") && (typeof body.id !== "string" || !issueIdPattern.test(body.id))) ||
              (Object.hasOwn(body, "after") && (typeof body.after !== "string" || !issueIdPattern.test(body.after))) ||
              (Object.hasOwn(body, "revision") && (typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision))) ||
              (Object.hasOwn(body, "text") && !validText(body.text)) ||
              (Object.hasOwn(body, "status") && !["open", "closed"].includes(body.status)) ||
              (observation === "patch" && !Object.hasOwn(body, "text") && !Object.hasOwn(body, "status"))) {
            reply(res, 400, { error: "invalid_request" }); return;
          }
          const task = pool.run(`observation/${observation}`, undefined, undefined, body, res);
          const cancelOnClose = () => { if (!res.writableFinished) task.cancel(); };
          res.once("close", cancelOnClose);
          try {
            const result = await task.promise;
            if (!res.destroyed) reply(res, result.status, result.body, result.aliases);
          } catch {
            // A worker can be interrupted after publishing a recoverable journal.
            if (!res.destroyed) reply(res, 503, { error: write ? "write_outcome_unknown" : "read_failed" });
          } finally {
            res.off("close", cancelOnClose);
          }
          return;
        }
        const project = typeof body?.project === "string" && /^[a-z0-9]+$/.test(body.project) && body.project !== "global";
        const repository = isCanonicalGitHubRepository(body?.repository);
        const expectedProject = typeof body?.expectedProject === "string" &&
          /^[a-z0-9]+$/.test(body.expectedProject) && body.expectedProject !== "global";
        const detailRoute = issueRoute || wickRoute === "issue";
        const workRoute = req.url === "/v1/work";
        const allowsExpected = detailRoute || wickRoute === "latest" && project || workRoute && repository;
        const keys = [project ? "project" : "repository", ...(detailRoute ? ["id"] : []),
          ...(allowsExpected && expectedProject ? ["expectedProject"] : [])];
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            !exactFields(body, keys) || project === repository ||
            (detailRoute && repository && !expectedProject) ||
            (detailRoute && (typeof body.id !== "string" || !/^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(body.id)))) {
          reply(res, 400, { error: "invalid_request" }); return;
        }
        const scope = project ? { project: body.project, ...(expectedProject ? { expectedProject: body.expectedProject } : {}) } :
          { repository: body.repository, ...(expectedProject ? { expectedProject: body.expectedProject } : {}) };
        let references;
        if (workRoute && req.headers["waystation-work-references"] !== undefined) {
          try { references = JSON.parse(req.headers["waystation-work-references"]); } catch { /* rejected below */ }
          if (!Array.isArray(references) || references.length !== 2 ||
              (references[0] !== null && !slug(references[0])) || !referenceId(references[1])) {
            reply(res, 400, { error: "invalid_request" }); return;
          }
        }
        const task = wickRoute ? pool.run("wick-read", scope, body.id, {
          enabled: !!wickConfig, index: wickRoute === "latest" ? wickIssueIndex : undefined,
        }, res) :
          pool.run(issueRoute ? "issue" : "work", scope, body.id, references, res);
        const cancelOnClose = () => { if (!res.writableFinished) task.cancel(); };
        res.once("close", cancelOnClose);
        try {
          const result = await task.promise;
          if (res.destroyed) return;
          if (wickRoute) {
            if (wickRoute === "latest" && result.status === 200) {
              if (result.index && result.index.stamp !== wickIssueIndex?.stamp) {
                wickIssueIndex = result.index;
                log("refreshed Wick issue creation index: dated_projects=%d",
                  Object.keys(wickIssueIndex.dates).length);
              }
              const activity = wickWorker?.activity(result.body.project);
              if (activity) result.body.status = activity.status;
              // Older Windows adapters require this exact three-key response.
              if (req.headers["waystation-wick-fields"] !== "latestIssueCreatedAt") {
                const { project, status, answer } = result.body;
                reply(res, 200, { project, status, answer }, result.aliases);
                return;
            }
             }
            reply(res, result.status, result.body, result.aliases);
          } else if (result?.error === "repository_ambiguous") reply(res, 409, { error: result.error });
          else if (issueRoute && result.error) reply(res, 404, { error: result.error });
          else if (issueRoute) reply(res, 200, result.issue, result.aliases);
          else if (!result) reply(res, 404, { error: "project_unregistered" });
          else reply(res, 200, result.body ?? result, result.aliases);
        } catch {
          if (!res.destroyed) reply(res, 503, { error: "read_failed" });
        } finally {
          res.off("close", cancelOnClose);
        }
      }, hostOperation === "import" ? 25 * 1024 * 1024 + 64 * 1024 :
        hostOperation === "proposal-edit" ? 20 * 6 * 32 * 1024 + 64 * 1024 :
          hostOperation === "reject" ? 6 * 4096 + maxBody :
          ["add", "patch"].includes(hostOperation) ? 6 * 32 * 1024 + 16 * 1024 : maxBody);
    });
    if (magazineOptions) {
      // No public operation or environment variable can confer a spend grant.
      ensureAbsent(magazineOptions.operatorSocket);
      const { magazinePress } = await import("./magazine-press.mjs");
      if (magazineOptions.reserveInference) {
        magazineOptions.runner ??= (await import("./wick-opencode.mjs")).createWickOpenCodeRunner();
      }
      press = await magazinePress(store, magazineOptions, magazineShutdown.signal);
      operator = operatorServer(press.command);
      await listenPrivate(operator, magazineOptions.operatorSocket);
    }
    await listenPrivate(server, socket);
    if (signal?.aborted) throw new Error("Service startup cancelled");
    if (!magazineOptions) {
      const sweep = async () => {
        try {
          if (hasMagazineStore(store)) {
            magazineMaintenance ??= workers(store);
            await magazineMaintenance.run("magazine-prune").promise;
          }
        } catch { log("Magazine retention unavailable"); }
        if (!magazineShutdown.signal.aborted) {
          retentionTimer = setTimeout(sweep, 3_600_000);
          retentionTimer.unref();
        }
      };
      void sweep();
    }
    if (wickConfig) {
      wickWorker = startWickWorker(store, wickConfig, (operation, request, producerFd) =>
        wickPool.run(`wick-${operation}`, undefined, undefined, request, undefined, producerFd).promise, fallbackModel);
    }
    server.stopWorkers = abort;
    press?.start();
    server.once("close", () => {
      abort();
      signal?.removeEventListener("abort", abort);
      rmdirSync(guard);
    });
    return server;
  } catch (error) {
    abort();
    signal?.removeEventListener("abort", abort);
    if (server?.listening) server.close();
    rmdirSync(guard);
    throw error;
  }
}

if (process.argv[1] === workerFile && process.argv[2] === "--service-worker" && process.send) {
  // The watchdog inherits fd 4, the daemon's dedicated lifetime channel.
  // It is in this worker's process group, so that group cannot be recycled
  // while the watchdog can still signal it.
  const watchdog = spawn(process.execPath, [workerFile, "--service-watchdog", String(process.pid)], {
    stdio: [4, "pipe", "ignore"],
  });
  let completed = false;
  watchdog.once("error", () => { process.exitCode = 1; if (process.connected) process.disconnect(); });
  watchdog.once("close", (code) => {
    if (!completed || code !== 0) process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
  watchdog.stdout.once("data", () => {
    if (process.connected) process.send({ type: "ready" });
  });
  process.once("message", ({ store, operation, scope, id, request }) => {
    let message;
    try {
      if (operation === "wick-finish") stageWickFinish(store, request);
      const value = operation === "startup"
        ? withStoreLockTimeout(store, () => projectRecords(store).map(({ slug, aliases }) => ({ slug, aliases })), 3)
        : operation === "work" ? work(store, scope, request)
          : operation === "issue" ? issueWork(store, scope, id)
            : operation === "wick-read" ? wickRead(store, scope, id, request)
            : operation === "settings/get" ? effectiveWickModel(store, request.fallbackModel)
            : operation === "settings/update" ? withStoreLockTimeout(store, () => saveWickModelLocked(store, request.wickModel), 3)
            : operation.startsWith("magazine/") ? magazineRead(store, operation.slice(9), request)
            : operation === "magazine-prune" ? pruneMagazineStore(store)
            : operation === "wick-checkout" ? resolveWickCheckout(store, request.project)
            : /^wick-(scan|begin|finish)$/.test(operation)
              ? withStoreLockTimeout(store, () => reconcileWickLocked(store, operation.slice(5), request), 3)
            : operation === "knowledge-get" ? knowledgeRead(store, request)
            : operation === "issue-list" ? issueListRead(store, request)
            : /^creation\/(list|identify|remember|resolve)$/.test(operation)
              ? creationOperation(store, operation.slice(9), request)
            : /^knowledge-host\/(add|patch|remove|import|proposal-get|proposal-edit|accept|reject|dispatch-prepare|dispatch-bind|dispatch-check)$/.test(operation)
              ? hostKnowledgeOperation(store, operation.slice(15), request)
            : operation === "refresh" ? refreshRead(store, request)
            : /^application-issue\/(get|find|create|patch|claim|release|takeover|transfer-preview|transfer-confirm)$/.test(operation)
              ? applicationIssue(store, operation.slice(18), request)
            : /^observation\/(projects|overview|list|get|create|patch)$/.test(operation)
              ? withStoreLockTimeout(store, () => observationOperationLocked(store, operation.slice(12), request), 3)
              : (() => { throw new Error("Invalid operation"); })();
      message = { type: "result", ok: true, value };
    } catch {
      message = { type: "result", ok: false };
    }
    completed = true;
    if (process.connected) process.send(message);
  });
}

if (process.argv[1] === workerFile && process.argv[2] === "--service-watchdog") {
  const group = Number(process.argv[3]);
  const terminate = () => { process.kill(-group, "SIGKILL"); };
  let disarmed = false;
  process.stdin.on("data", (bytes) => {
    if (bytes.toString() === "D") {
      disarmed = true;
      process.exit(0);
    } else terminate();
  });
  process.stdin.on("end", () => { if (!disarmed) terminate(); });
  process.stdin.on("error", () => { if (!disarmed) terminate(); });
  setTimeout(terminate, workerDeadlineMs);
  process.stdout.write("ready\n");
}
