import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import { assertOrdinaryWriter, assertReviewWorker, assertSessionID, prepareFreshWorkerEnrollments, prepareWorkerEnrollment } from "./knowledge-authority.mjs";
import {
  commitKnowledgeFiles, hashBytes, hashPattern, maxKnowledgeChanges, readKnowledgeEpoch, readManagedFile,
  uuidPattern, validKnowledgePath, validKnowledgeScope,
} from "./knowledge-transaction.mjs";
import { withStoreLock } from "./store-init.mjs";
import { projectRecords, storePath } from "./work-query.mjs";
import { resolveStore } from "./store-config.mjs";
import { resolveProjectId } from "./project-records.mjs";

const log = debuglog("waystation");
const knowledgeFormat = "waystation-knowledge-v1";
const proposalFormat = "waystation-proposal-v1";
const proposalAuditFormat = "waystation-proposal-audit-v1";
// Records written before the rename carry the old format name. The reader
// accepts both, and the next successful write upgrades a record to the current one.
const legacyFormat = (format) => format.replace(/^waystation-/, "projman-");
const maxContentBytes = 32 * 1024;
const maxKnowledgeFile = maxContentBytes + 4096;
const maxProposalBytes = 8 * 1024 * 1024;
const maxProposalAuditBytes = maxProposalBytes + 1024;
const maxRejectionReasonBytes = 4096;
// JSON may escape every reason byte as six characters. The remaining 4 KiB
// covers bounded session IDs, grants, decision fields, and generation growth,
// including a replacement curator grant after the proposal is rejected.
const reviewReserveBytes = maxRejectionReasonBytes * 6 + 4096;
const roles = ["curator", "reviewer"];
const invalid = (what) => { throw new Error(`Invalid ${what}`); };
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isHash = (value) => typeof value === "string" && hashPattern.test(value);
const isUUID = (value) => typeof value === "string" && uuidPattern.test(value);
const isTimestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const timestamp = () => new Date().toISOString();
const hashJson = (value) => hashBytes(JSON.stringify(value));

function fields(input, allowed) {
  if (!isObject(input) || Object.keys(input).some((field) => !allowed.includes(field))) invalid("request fields");
}

function text(value, limit, label) {
  if (typeof value !== "string") invalid(label);
  const bytes = Buffer.from(value);
  if (bytes.length > limit || bytes.toString("utf8") !== value) invalid(`${label} encoding or size`);
  return value;
}

function decode(bytes, label) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { invalid(`${label} encoding`); }
}

// JSON on one line is valid YAML frontmatter and keeps the byte-exact Markdown
// body independent of delimiters, trailing newlines, and Markdown conventions.
const encode = (metadata, markdown) => Buffer.from(`---\n${JSON.stringify(metadata)}\n---\n${markdown}`);

function envelope(source, format) {
  const match = /^---\r?\n([^\r\n]+)\r?\n---\r?\n/.exec(source);
  if (!match) invalid(`${format} frontmatter`);
  let metadata;
  try { metadata = JSON.parse(match[1]); } catch { invalid(`${format} metadata`); }
  if (!isObject(metadata) || (metadata.format !== format && metadata.format !== legacyFormat(format))) {
    invalid(`${format} metadata`);
  }
  return { metadata, body: source.slice(match[0].length) };
}

function address(input) {
  const { scope, path } = input;
  if (!validKnowledgeScope(scope)) invalid("knowledge scope");
  if (!validKnowledgePath(path)) invalid("knowledge path");
  return { scope, path };
}

const knowledgePath = ({ scope, path }) => `knowledge/${scope}/${path}`;
const contentDigest = ({ scope, path }, content) => hashJson([scope, path, content]);

// Knowledge digests and proposal snapshots bind scope to content. Keep the
// original storage scope so a project rename cannot alter reviewed bytes,
// timestamps, proposal revisions, grants, or the files a review may publish.
function storageAddress(projects, { scope, path }) {
  if (scope === "global") return { scope, path };
  const canonical = resolveProjectId(projects, scope);
  const project = projects.find(({ slug }) => slug === canonical);
  if (!project) invalid("knowledge scope; provide a registered project or global");
  return { scope: project.aliases?.[0] ?? scope, path };
}

export class KnowledgeNotFoundError extends Error {
  constructor(target) {
    super(`Knowledge item does not exist: ${knowledgePath(target)}`);
    this.name = "KnowledgeNotFoundError";
  }
}

export class KnowledgeRevisionConflictError extends Error {}
export class KnowledgeConflictError extends Error {}
export class KnowledgeGrantDeniedError extends Error {}
export class KnowledgeProposalUnavailableError extends Error {}

function readItem(store, target) {
  const file = readManagedFile(store, knowledgePath(target), maxKnowledgeFile);
  if (file === null) return null;
  const source = decode(file.bytes, "knowledge");
  const revision = hashBytes(file.bytes);
  const mtime = file.stat.mtime.toISOString();
  if (!/^---\r?\n[ \t]*\{[ \t]*"format"[ \t]*:[ \t]*"(?:waystation|projman)-knowledge-/.test(source)) {
    text(source, maxContentBytes, "knowledge content");
    const createdAt = file.stat.birthtimeMs > 0 ? file.stat.birthtime.toISOString() : mtime;
    return { file, item: { ...target, revision, content: source, createdAt, editedAt: mtime, reviewedAt: null, reviewDigest: null } };
  }

  const { metadata, body: content } = envelope(source, knowledgeFormat);
  text(content, maxContentBytes, "knowledge content");
  const { createdAt, editedAt, reviewedAt, reviewDigest } = metadata;
  if (!isUUID(metadata.version) || !isHash(metadata.contentDigest) || !isTimestamp(createdAt) ||
      !isTimestamp(editedAt) || !((reviewedAt === null && reviewDigest === null) ||
        (isTimestamp(reviewedAt) && isHash(reviewDigest)))) invalid("knowledge metadata");
  const digest = contentDigest(target, content);
  const reviewed = reviewDigest === digest;
  return { file, item: {
    ...target, revision, content, createdAt,
    editedAt: metadata.contentDigest === digest ? editedAt : (mtime > editedAt ? mtime : editedAt),
    reviewedAt: reviewed ? reviewedAt : null, reviewDigest: reviewed ? reviewDigest : null,
  } };
}

// The caller owns the canonical lock and resolves the active project first.
export function readKnowledgeLocked(store, input, projects = projectRecords(store)) {
  const { scope, path } = address(input);
  const target = storageAddress(projects, { scope, path });
  const current = readItem(store, target);
  if (current === null) throw new KnowledgeNotFoundError(target);
  return { ...current.item, scope: scope === "global" ? scope : resolveProjectId(projects, scope) };
}

// Pilot policy supplies explicit project paths; never enumerate proposals,
// global knowledge, or adjacent files. Known-path reads use this same gate.
export function readReviewedProjectKnowledgeLocked(store, projects, scope, path, eligible) {
  if (scope === "global" || !projects.some(({ slug }) => slug === scope) || !eligible.has(path)) return;
  try {
    const item = readKnowledgeLocked(store, { scope, path }, projects);
    if (item.reviewDigest) return item;
  } catch (error) {
    if (!(error instanceof KnowledgeNotFoundError)) throw error;
  }
}

function prepareItem(target, current, content, now, reviewed) {
  const digest = contentDigest(target, content);
  const fields = {
    createdAt: current?.createdAt ?? now,
    editedAt: current?.content === content ? current.editedAt : now,
    reviewedAt: reviewed ? now : null,
    reviewDigest: reviewed ? digest : null,
  };
  const bytes = encode({ format: knowledgeFormat, version: randomUUID(), ...fields, contentDigest: digest }, content);
  return { bytes, item: { ...target, ...fields, content, revision: hashBytes(bytes) } };
}

function requireBase(target, current, operation, revision) {
  if (operation === "add") {
    if (current) throw new KnowledgeConflictError(`Knowledge item already exists: ${knowledgePath(target)}`);
  } else if (!current || current.item.revision !== revision) {
    throw new KnowledgeRevisionConflictError(`Knowledge revision conflict at ${knowledgePath(target)}; current revision: ${current?.item.revision ?? "missing"}`);
  }
}

function directChange(store, operation, input, projects) {
  fields(input, ["scope", "path", ...(operation !== "add" ? ["revision"] : []), ...(operation !== "remove" ? ["content"] : [])]);
  const target = storageAddress(projects, address(input));
  const scope = input.scope === "global" ? "global" : resolveProjectId(projects, input.scope);
  const current = readItem(store, target);
  requireBase(target, current, operation, input.revision);
  const before = current?.item.revision ?? null;
  const path = knowledgePath(target);
  if (operation === "remove") {
    commitKnowledgeFiles(store, [{ path, before, bytes: null }]);
    return { ...target, scope, removed: true, revision: before };
  }
  const content = text(input.content, maxContentBytes, "knowledge content");
  if (current?.item.content === content) return { ...current.item, scope };
  const next = prepareItem(target, current?.item, content, timestamp(), false);
  commitKnowledgeFiles(store, [{ path, before, bytes: next.bytes }]);
  return { ...next.item, scope };
}

function proposalPath(id) {
  if (!isUUID(id)) invalid("proposal ID");
  return `proposals/${id}.md`;
}

function validateChanges(changes, project, stored) {
  if (!Array.isArray(changes) || !changes.length || changes.length > maxKnowledgeChanges) invalid("number of proposal changes");
  const paths = new Set();
  for (const change of changes) {
    if (!isObject(change) || !["add", "patch", "remove"].includes(change.operation)) invalid("proposal change operation");
    const { operation } = change;
    fields(change, ["operation", "scope", "path", ...(operation !== "add" ? ["revision"] : []),
      ...(operation !== "remove" ? ["content"] : []), ...(stored ? ["before"] : [])]);
    const target = address(change);
    if (target.scope !== project) throw new Error(`Proposal change must stay within its project scope: ${project}`);
    if (operation !== "remove") text(change.content, maxContentBytes, "candidate content");
    if (operation !== "add" && !isHash(change.revision)) invalid("proposal source revision");
    if (stored) {
      if (operation === "add") {
        if (change.before !== null) invalid("proposal addition base");
      } else if (hashBytes(text(change.before, maxKnowledgeFile, "proposal source bytes")) !== change.revision) {
        invalid("proposal source bytes and revision mismatch");
      }
    }
    if (paths.has(target.path)) invalid(`duplicate proposal path ${target.path}`);
    paths.add(target.path);
  }
  for (const path of paths) {
    for (let slash = path.lastIndexOf("/"); slash >= 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (paths.has(path.slice(0, slash))) invalid(`overlapping proposal path ${path}`);
    }
  }
}

function candidateRevision(proposal) {
  const { id, project, original, audit, candidates } = proposal;
  return hashJson(audit ? [id, project, original, audit, candidates] : [id, project, original, candidates]);
}

function encodeProposal(proposal) {
  const { original, revision: _revision, ...metadata } = proposal;
  return encode(metadata, original);
}

function proposalBytes(proposal) {
  const bytes = encodeProposal(proposal);
  if (bytes.length > maxProposalBytes) invalid("proposal size");
  return bytes;
}

function authoredBy(proposal, sessionID) {
  return proposal.audit?.authors.includes(sessionID) || proposal.candidates.some(({ author }) => author === sessionID);
}

function validateAuditLink(store, proposalID, audit) {
  if (audit === undefined) return;
  if (!isObject(audit) || !isUUID(audit.id) || audit.id === proposalID || !isHash(audit.revision) || !Array.isArray(audit.authors) ||
      new Set(audit.authors).size !== audit.authors.length) invalid("proposal audit link");
  for (const author of audit.authors) assertSessionID(author);
  const archive = readManagedFile(store, proposalPath(audit.id), maxProposalAuditBytes);
  if (archive === null) invalid("missing proposal audit snapshot");
  const { metadata, body } = envelope(decode(archive.bytes, "proposal audit snapshot"), proposalAuditFormat);
  if (metadata.id !== audit.id || metadata.proposal !== proposalID || metadata.revision !== audit.revision ||
      hashBytes(body) !== audit.revision) invalid("changed proposal audit snapshot");
}

function validateReviewState(proposal) {
  const { id, revision, generation, status, assignments, candidates, reviews } = proposal;
  for (const role of roles) {
    const grant = assignments[role];
    if (grant === null) continue;
    if (!isObject(grant) || grant.proposal !== id || grant.role !== role || grant.revision !== revision ||
        !Number.isSafeInteger(grant.generation) || grant.generation < 1 || grant.generation > generation ||
        !isUUID(grant.epoch)) invalid("review assignment");
    assertSessionID(grant.session);
  }
  if (assignments.reviewer && (!candidates.length || status !== "pending" ||
      assignments.curator?.session === assignments.reviewer.session || authoredBy(proposal, assignments.reviewer.session))) {
    invalid("independent reviewer assignment");
  }
  if (status === "accepted" && assignments.curator !== null) invalid("closed curator assignment");
  for (const review of reviews) {
    if (!isObject(review) || !["accept", "reject"].includes(review.decision) || !isTimestamp(review.at) ||
        !isHash(review.revision) || !isUUID(review.epoch) || !Number.isSafeInteger(review.generation) ||
        review.generation < 1 || review.generation > generation) invalid("review history");
    assertSessionID(review.session);
    if (review.decision === "reject" && !text(review.reason, maxRejectionReasonBytes, "rejection reason").trim()) invalid("rejection reason");
  }
  const last = reviews.at(-1);
  const accepted = last?.decision === "accept";
  const rejected = last?.decision === "reject" && last.revision === revision;
  if (accepted && last.revision !== revision) invalid("accepted proposal revision");
  if (status !== (accepted ? "accepted" : rejected ? "rejected" : "pending")) invalid("proposal disposition");
}

function readProposal(store, id) {
  const path = proposalPath(id);
  const file = readManagedFile(store, path, maxProposalBytes);
  if (!file) throw new KnowledgeProposalUnavailableError(`Proposal does not exist: ${id}`);
  const { metadata, body: original } = envelope(decode(file.bytes, "proposal"), proposalFormat);
  if (metadata.id !== id || !validKnowledgeScope(metadata.project) || metadata.project === "global" ||
      !isTimestamp(metadata.createdAt) || !Number.isSafeInteger(metadata.generation) || metadata.generation < 0 ||
      !Array.isArray(metadata.candidates) || !Array.isArray(metadata.reviews) || !isObject(metadata.assignments)) {
    invalid("proposal metadata");
  }
  for (const candidate of metadata.candidates) {
    if (!isObject(candidate) || !isTimestamp(candidate.at)) invalid("proposal candidate metadata");
    assertSessionID(candidate.author);
    validateChanges(candidate.changes, metadata.project, true);
  }
  const proposal = { ...metadata, original };
  validateAuditLink(store, id, proposal.audit);
  proposal.revision = candidateRevision(proposal);
  validateReviewState(proposal);
  return { path, before: hashBytes(file.bytes), bytes: file.bytes, proposal };
}

function importProposal(store, input, projects) {
  fields(input, ["project", "data"]);
  const project = resolveProjectId(projects, input.project);
  if (!project) invalid("import project");
  const original = text(input.data, maxProposalBytes / 2, "import data");
  if (!original.trim()) invalid("empty import data");
  const id = randomUUID();
  const proposal = {
    format: proposalFormat, id, project, createdAt: timestamp(), status: "pending",
    generation: 0, assignments: { curator: null, reviewer: null }, candidates: [], reviews: [], original,
  };
  const path = proposalPath(id);
  commitKnowledgeFiles(store, [{ path, before: null, bytes: proposalBytes(proposal) }]);
  return { id, status: proposal.status, revision: candidateRevision(proposal) };
}

// Only the operator fixture (or a future trusted host dispatcher) calls this
// separate entry point. It is never reachable by choosing a tool operation.
function assertAssignable(proposal, role, sessionID) {
  if (proposal.status === "accepted") throw new KnowledgeGrantDeniedError("Accepted proposal cannot be reassigned");
  if (role === "reviewer") {
    if (!proposal.candidates.length || proposal.status !== "pending") throw new KnowledgeGrantDeniedError("No pending proposal candidate to review");
    if (authoredBy(proposal, sessionID) || proposal.assignments.curator?.session === sessionID) {
      throw new KnowledgeGrantDeniedError("Review requires an independent session, not a curator or author");
    }
  }
}

export function assignKnowledgeWorkerLocked(store, { proposal: id, role }, sessionID) {
  assertSessionID(sessionID);
  if (!roles.includes(role)) invalid("assignment role");
  const projects = projectRecords(store);
  const { path, before, proposal } = readProposal(store, id);
  if (!resolveProjectId(projects, proposal.project)) invalid("proposal project");
  assertAssignable(proposal, role, sessionID);
  const generation = proposal.generation + 1;
  if (!Number.isSafeInteger(generation)) invalid("assignment generation");
  const grant = { proposal: id, role, session: sessionID, generation, revision: proposal.revision, epoch: readKnowledgeEpoch(store) };
  proposal.generation = generation;
  proposal.assignments.reviewer = null;
  proposal.assignments[role] = grant;
  const enrollment = prepareWorkerEnrollment(store, sessionID);
  const assignment = { path, before, bytes: proposalBytes(proposal) };
  commitKnowledgeFiles(store, enrollment ? [enrollment, assignment] : [assignment]);
  log("assigned %s for proposal %s generation %d", role, id, generation);
  return grant;
}

// Caller has resolved the project and holds the canonical lock.
export function dispatchKnowledgeLocked(store, operation, { input, project, caller, host, snapshot }) {
  const actor = `host:${host}:${caller}`;
  assertOrdinaryWriter(store, caller);
  assertOrdinaryWriter(store, actor);
  const qualified = `host:${host}:${input.workerSession}`;
  const record = readProposal(store, input.proposal);
  const proposal = record.proposal;
  if (resolveProjectId(projectRecords(store), proposal.project) !== project) {
    throw new KnowledgeProposalUnavailableError("Proposal is unavailable in this project");
  }
  const epoch = readKnowledgeEpoch(store);
  if (operation === "dispatch-check") {
    const grant = proposal.assignments[input.role];
    if (!grant || grant.session !== qualified || grant.generation !== input.generation ||
        grant.revision !== input.revision || proposal.revision !== input.revision || grant.epoch !== epoch ||
        proposal.status === "accepted") throw new KnowledgeGrantDeniedError("Grant is not current");
    return { current: true };
  }
  if (operation === "dispatch-prepare") {
    if (input.workerSession === caller) throw new KnowledgeGrantDeniedError("Worker must be distinct from caller");
    assertAssignable(proposal, input.role, qualified);
    const enrollment = prepareFreshWorkerEnrollments(store, [input.workerSession, qualified]);
    const prepared = { project, before: record.before, epoch, generation: proposal.generation, revision: proposal.revision, status: proposal.status };
    commitKnowledgeFiles(store, [enrollment]);
    return prepared;
  }
  if (!snapshot || snapshot.project !== project || snapshot.before !== record.before || snapshot.epoch !== epoch ||
      snapshot.generation !== proposal.generation || snapshot.revision !== proposal.revision ||
      snapshot.status !== proposal.status) throw new KnowledgeRevisionConflictError("Dispatch reservation is stale");
  assertReviewWorker(store, input.workerSession);
  assertReviewWorker(store, qualified);
  return assignKnowledgeWorkerLocked(store, { proposal: input.proposal, role: input.role }, qualified);
}

function requireGrant(store, proposal, role, sessionID, request) {
  assertReviewWorker(store, sessionID);
  const grant = proposal.assignments[role];
  if (proposal.status === "accepted" || !grant || grant.session !== sessionID || grant.epoch !== readKnowledgeEpoch(store) ||
      grant.generation !== request.generation) throw new KnowledgeGrantDeniedError(`No current ${role} assignment for this session and generation`);
  if (request.revision !== proposal.revision || grant.revision !== proposal.revision) {
    throw new KnowledgeRevisionConflictError(`Stale proposal revision; current revision: ${proposal.revision}`);
  }
  return grant;
}

function editProposal(store, record, input, sessionID, projects) {
  fields(input, ["proposal", "generation", "revision", "changes"]);
  const { path, before, proposal: previous } = record;
  const grant = requireGrant(store, previous, "curator", sessionID, input);
  if (!Array.isArray(input.changes)) invalid("proposal changes");
  const requested = input.changes.map((change) => {
    if (!isObject(change) || resolveProjectId(projects, change.scope) !== resolveProjectId(projects, previous.project)) {
      invalid("proposal change scope");
    }
    return { ...change, scope: previous.project };
  });
  validateChanges(requested, previous.project, false);
  const changes = requested.map((change) => {
    const target = storageAddress(projects, address(change));
    const current = readItem(store, target);
    requireBase(target, current, change.operation, change.revision);
    return { ...change, before: current ? decode(current.file.bytes, "knowledge") : null };
  });
  const candidate = { author: sessionID, at: timestamp(), changes };
  function stage(base) {
    const draft = { ...base, candidates: [...base.candidates, candidate], status: "pending" };
    draft.revision = candidateRevision(draft);
    draft.assignments = { curator: { ...grant, revision: draft.revision }, reviewer: null };
    return draft;
  }
  let proposal = stage(previous);
  let bytes = encodeProposal(proposal);
  const files = [];
  const stagingLimit = maxProposalBytes - reviewReserveBytes;
  if (bytes.length > stagingLimit && previous.status === "rejected") {
    // Preserve the exact rejected record (including prior audit links and all
    // source bytes) before replacing its inline history. Author fences carry
    // forward; archived copies cannot be opened as active proposals.
    const id = randomUUID();
    const authors = [...new Set([...(previous.audit?.authors ?? []), ...previous.candidates.map(({ author }) => author)])];
    const audit = { id, revision: before, authors };
    proposal = stage({ ...previous, candidates: [], reviews: [], audit });
    bytes = encodeProposal(proposal);
    const header = encode({ format: proposalAuditFormat, id, proposal: previous.id, revision: before }, "");
    files.push({ path: proposalPath(id), before: null, bytes: Buffer.concat([header, record.bytes]) });
  }
  if (bytes.length > stagingLimit) {
    invalid("proposal size; use a smaller candidate or review the existing draft before retrying");
  }
  files.push({ path, before, bytes });
  commitKnowledgeFiles(store, files);
  log("staged proposal %s revision %s", proposal.id, proposal.revision);
  return proposal;
}

function decideProposal(store, operation, record, input, sessionID, afterAcceptanceWrite, projects) {
  fields(input, ["proposal", "generation", "revision", ...(operation === "reject" ? ["reason"] : [])]);
  const { path, before, proposal } = record;
  const grant = requireGrant(store, proposal, "reviewer", sessionID, input);
  if (proposal.status !== "pending" || authoredBy(proposal, sessionID)) throw new KnowledgeGrantDeniedError("Independent reviewer required for a pending proposal");
  const now = timestamp();
  const decision = { decision: operation, session: sessionID, revision: grant.revision, generation: grant.generation, epoch: grant.epoch, at: now };
  const files = [];
  if (operation === "accept") {
    // Never take publishing bytes from the review request. The exact candidate
    // and every accepted source revision were fixed before the reviewer ran.
    for (const change of proposal.candidates.at(-1).changes) {
      const target = storageAddress(projects, address(change));
      const current = readItem(store, target);
      requireBase(target, current, change.operation, change.revision);
      const replacement = change.operation === "remove" ? null : prepareItem(target, current?.item, change.content, now, true).bytes;
      files.push({ path: knowledgePath(target), before: current?.item.revision ?? null, bytes: replacement });
    }
  } else {
    decision.reason = text(input.reason, maxRejectionReasonBytes, "rejection reason");
    if (!decision.reason.trim()) invalid("empty rejection reason");
  }
  proposal.status = operation === "accept" ? "accepted" : "rejected";
  proposal.assignments = { curator: null, reviewer: null };
  proposal.reviews.push(decision);
  files.push({ path, before, bytes: proposalBytes(proposal) });
  commitKnowledgeFiles(store, files, operation === "accept" ? afterAcceptanceWrite : undefined);
  log("%s proposal %s revision %s", operation, proposal.id, proposal.revision);
  return proposal;
}

function publicProposal(proposal, project) {
  if (proposal.project === project) return proposal;
  return { ...proposal, project, candidates: proposal.candidates.map((candidate) => ({
    ...candidate, changes: candidate.changes.map((change) => ({ ...change, scope: project })),
  })) };
}

// Identity comes from the invoking host (or the operator-only fixture), never
// from request fields. As with issue operations, all checks run under one lock.
export function runKnowledgeOperationLocked(store, operation, input, { sessionID, afterAcceptanceWrite, expectedProject } = {}) {
  if (!isObject(input)) invalid("request");
  assertSessionID(sessionID);
  const projects = projectRecords(store);
  switch (operation) {
    case "get":
      fields(input, ["scope", "path"]);
      return readKnowledgeLocked(store, input, projects);
    case "add":
    case "patch":
    case "remove":
      assertOrdinaryWriter(store, sessionID);
      return directChange(store, operation, input, projects);
    case "import":
      assertOrdinaryWriter(store, sessionID);
      return importProposal(store, input, projects);
    case "proposal-get":
    case "proposal-edit":
    case "accept":
    case "reject": {
      const record = readProposal(store, input.proposal);
      const project = resolveProjectId(projects, record.proposal.project);
      if (!project) invalid("proposal project");
      if (expectedProject !== undefined && project !== resolveProjectId(projects, expectedProject)) {
        throw new KnowledgeProposalUnavailableError("Proposal is unavailable in this project");
      }
      if (operation === "proposal-get") {
        fields(input, ["proposal"]);
        return publicProposal(record.proposal, project);
      }
      const proposal = operation === "proposal-edit" ? editProposal(store, record, input, sessionID, projects)
        : decideProposal(store, operation, record, input, sessionID, afterAcceptanceWrite, projects);
      return publicProposal(proposal, project);
    }
    case "refresh": {
      fields(input, ["project", "knowledge"]);
      const project = resolveProjectId(projects, input.project);
      if (!project || !Array.isArray(input.knowledge) || input.knowledge.length > maxKnowledgeChanges) invalid("refresh request");
      return { project, knowledge: input.knowledge.map((target) => {
        fields(target, ["scope", "path"]);
        if (target.scope !== "global" && resolveProjectId(projects, target.scope) !== project) invalid("refresh knowledge scope");
        return readKnowledgeLocked(store, target, projects);
      }) };
    }
    default:
      invalid("knowledge operation");
  }
}

export function runKnowledgeOperation(operation, input, options) {
  const store = storePath(resolveStore());
  return withStoreLock(store, () => runKnowledgeOperationLocked(store, operation, input, options));
}
