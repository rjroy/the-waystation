import { createHash, randomInt, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { debuglog } from "node:util";
import { assertAllocatorContinuity } from "./allocator-continuity.mjs";
import { commitIssueReservation, commitIssueTransfer, commitProjectRename, issueIdPattern, parseIssuedIds, readStoreEpoch, withStoreLock } from "./store-init.mjs";
import { projectRecords, readIssues } from "./work-query.mjs";
import { resolveStore } from "./store-config.mjs";
import { encodeProject, parseProject, readProjects, resolveIssueId, resolveProjectId } from "./project-records.mjs";

const log = debuglog("waystation");
// Records written before the rename carry the old spelling. The reader accepts
// both, and the next successful write upgrades a record to the current one.
const legacySeparators = ["\n<!-- projman:notes -->\n", "\n<!-- waystation:notes -->\n"];
const currentDivider = /^\n<!-- waystation:notes:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12} -->\n$/;
const dividerPattern = /^\n<!-- (?:waystation|projman):notes:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12} -->\n$/;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
export class IssueInputError extends Error {}
export class IssueRevisionConflictError extends Error {}
export class IssueClaimConflictError extends Error {}
export class IssueTransferConflictError extends Error {}
const invalid = (message) => { throw new IssueInputError(`Invalid ${message}`); };

export class IssueNotFoundError extends Error {
  constructor(id) {
    super(`Invalid issue ${id}`);
    this.name = "IssueNotFoundError";
  }
}

function syncDir(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function storePath() {
  const value = resolveStore();
  if (!value || !isAbsolute(value)) invalid("WAYSTATION_STORE; expected an absolute path");
  const path = resolve(value);
  return join(realpathSync(dirname(path)), basename(path));
}

// Updates the divider owner index and issue.body_divider. Offline image builders
// must still validate the complete image.
export function encodeIssueWithDividers(issue, dividers) {
  const { description, notes, revision, ready, body_divider, ...fields } = issue;
  const descriptionBytes = Buffer.from(description, "utf8");
  const notesBytes = Buffer.from(notes, "utf8");
  const available = (divider) => !dividers.has(divider) || dividers.get(divider) === issue.id;
  const safeDivider = (candidate) => {
    const body = description + candidate + notes;
    return body.indexOf(candidate) === description.length && body.indexOf(candidate, description.length + 1) === -1;
  };
  let divider = body_divider;
  if (!divider || !currentDivider.test(divider) || !safeDivider(divider) || !available(divider)) {
    divider = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = `\n<!-- waystation:notes:${randomUUID()} -->\n`;
      if (safeDivider(candidate) && available(candidate)) {
        divider = candidate;
        break;
      }
    }
    if (!divider) invalid("issue divider collision; retry the write");
  }
  if (divider !== body_divider && dividers.get(body_divider) === issue.id) dividers.delete(body_divider);
  dividers.set(divider, issue.id);
  issue.body_divider = divider;
  const metadata = {
    ...fields, description_bytes: descriptionBytes.length, notes_bytes: notesBytes.length,
    body_divider: divider,
  };
  return Buffer.concat([Buffer.from(`---\n${JSON.stringify(metadata)}\n---\n`), descriptionBytes, Buffer.from(divider), notesBytes]);
}

export function decodeIssueBody(bytes, item) {
  const boundary = bytes.indexOf(Buffer.from("\n---\n"), 4);
  if (boundary < 0 || !bytes.subarray(0, 4).equals(Buffer.from("---\n"))) invalid("issue body boundary");
  const start = boundary + 5;
  const divider = item.body_divider === undefined ? null : item.body_divider;
  if (item.body_divider !== undefined && (typeof divider !== "string" || !dividerPattern.test(divider))) {
    invalid("issue divider metadata; restore the original divider");
  }
  const separators = divider === null
    ? legacySeparators.map((value) => Buffer.from(value))
    : [Buffer.from(divider)];
  let separator = null;
  let first = -1;
  for (const candidate of separators) {
    const at = bytes.indexOf(candidate, start);
    if (at < 0) continue;
    if (bytes.indexOf(candidate, at + 1) !== -1) {
      invalid("ambiguous issue divider duplicated; remove the extra divider before retrying");
    }
    if (first === -1 || at < first) { first = at; separator = candidate; }
  }
  if (first < 0) invalid("issue divider missing; restore the expected divider before retrying");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return {
      description: decoder.decode(bytes.subarray(start, first)),
      notes: decoder.decode(bytes.subarray(first + separator.length)),
    };
  } catch { invalid("issue body UTF-8"); }
}

function readState(store, image) {
  const projects = image ? readProjects(join(store, "projects"), {
    names: image.names("projects"), read: (_path, name) => parseProject(image.read(`projects/${name}`), name),
  }) : projectRecords(store);
  const ledgerText = image ? image.read("issued-ids.md").toString("utf8") : readFileSync(join(store, "issued-ids.md"), "utf8");
  return { ...validatedState(store, projects, parseIssuedIds(ledgerText), image), ledgerText };
}

function validatedState(store, projects, ids, image) {
  const records = readIssues(store, projects, image);
  const dividers = new Map();
  for (const item of records.values()) {
    if (item.body_divider === undefined) continue;
    if (dividers.has(item.body_divider)) invalid("duplicate issue divider metadata");
    dividers.set(item.body_divider, item.id);
  }
  validateCanonicalIssuedIds(ids, projects);
  const issued = new Set(ids);
  validateIssueReservations(issued, records);
  for (const [id, record] of records) {
    const bytes = image ? image.read(`issues/${id}.md`) : readFileSync(join(store, "issues", `${id}.md`));
    const body = decodeIssueBody(bytes, record);
    const { description_bytes, notes_bytes, description_sha256, notes_sha256, ...fields } = record;
    const issue = { ...fields, ...body, revision: hash(bytes) };
    validateFields(issue, projects);
    if (!Number.isSafeInteger(issue.claim_generation) || issue.claim_generation < 0 ||
        !(issue.claim === null || (issue.status === "in-progress" && issue.claim_generation > 0 &&
          typeof issue.claim === "object" && typeof issue.claim.session === "string" && issue.claim.session.trim() &&
          issue.claim.generation === issue.claim_generation && typeof issue.claim.epoch === "string"))) invalid(`claim for ${id}`);
    records.set(id, issue);
  }
  validateGraph(records);
  return { projects, records, ids, issued, dividers };
}

// Read-only batch queries. The registrations and validated control records
// must come from the same uninterrupted store lock as the issue files.
export function readIssueSnapshotLocked(store, projects, issuedIds) {
  const state = validatedState(store, projects, issuedIds);
  return {
    get: id => output(getIssue(state, id), state.records),
    find: request => findIssues(state, request),
    values: () => state.records.values(),
  };
}

export function validateCanonicalIssuedIds(ids, projects) {
  for (const id of ids) {
    const canonical = resolveIssueId(projects, id);
    if (canonical !== id) invalid(`noncanonical issued ID ${id} in issued-ids.md (expected ${canonical})`);
  }
}

// Accepts a map of issue records or a set of IDs from the on-disk filenames.
export function validateIssueReservations(issued, records) {
  const childNumbers = new Map();
  for (const id of issued) {
    const dot = id.lastIndexOf(".");
    if (dot < 0) continue;
    const parent = id.slice(0, dot);
    const number = Number(id.slice(dot + 1));
    if (!issued.has(parent) || !Number.isSafeInteger(number)) invalid(`ledger child reservation ${id}`);
    if (!childNumbers.has(parent)) childNumbers.set(parent, []);
    childNumbers.get(parent).push(number);
  }
  for (const [parent, numbers] of childNumbers) {
    numbers.sort((a, b) => a - b);
    if (numbers.some((value, index) => value !== index + 1)) invalid(`ledger child reservation continuity for ${parent}`);
  }
  for (const id of records.keys()) if (!issued.has(id)) invalid(`ledger missing reservation for issue ${id}`);
  for (const id of issued) if (!records.has(id)) invalid(`ledger issue ${id} missing; recovery required`);
}

// Offline candidate validation only.
export function validateIssueImage(store, image) {
  readState(store, image);
}

function validateGraph(records) {
  for (const issue of records.values()) {
    if (issue.parent !== null && issue.parent !== undefined) {
      const parent = records.get(issue.parent);
      if (!parent || parent.project !== issue.project || parent.id === issue.id) invalid(`parent of ${issue.id}`);
    }
    if (!Array.isArray(issue.blocked_by) || new Set(issue.blocked_by).size !== issue.blocked_by.length) invalid(`blockers of ${issue.id}`);
    for (const id of issue.blocked_by) if (!records.has(id) || id === issue.id) invalid(`blocker ${id}`);
  }
  for (const kind of ["parent", "blocked_by"]) {
    const visited = new Set(), active = new Set();
    function visit(id) {
      if (active.has(id)) invalid(`${kind} cycle`);
      if (visited.has(id)) return;
      active.add(id);
      const item = records.get(id);
      const next = kind === "parent" ? (item.parent ? [item.parent] : []) : item.blocked_by;
      for (const value of next) visit(value);
      active.delete(id);
      visited.add(id);
    }
    for (const id of records.keys()) visit(id);
  }
}

function wellFormedUnicode(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function validateFields(issue, projects) {
  if (!projects.some((project) => project.slug === issue.project)) invalid("project");
  if (typeof issue.name !== "string" || !issue.name.trim() || typeof issue.type !== "string" || !issue.type.trim()) invalid("issue name or type");
  if (typeof issue.description !== "string" || typeof issue.notes !== "string" ||
      !wellFormedUnicode(issue.description) || !wellFormedUnicode(issue.notes)) invalid("issue Markdown Unicode");
  if (!["observation", "open", "in-progress", "closed"].includes(issue.status) || ![null, "P1", "P2", "P3", "P4"].includes(issue.priority)) invalid("status or priority");
  if (issue.parent !== null && typeof issue.parent !== "string") invalid("parent");
  if (!Array.isArray(issue.blocked_by) || issue.blocked_by.some((id) => typeof id !== "string")) invalid("blockers");
}

function output(issue, records) {
  const { body_divider, created_at, ...fields } = issue;
  return { ...fields, ready: issue.status === "open" && issue.blocked_by.every((id) => records.get(id).status === "closed") };
}

function findIssues(state, { project, query = "" }) {
  project = resolveProjectId(state.projects, project);
  if (!project) invalid("search project");
  if (typeof query !== "string") invalid("issue search query");
  const needle = query.trim().toLowerCase();
  const matches = [...state.records.values()].filter(({ id, name, project: owner }) =>
    owner === project && (id.includes(needle) || id.includes(resolveIssueId(state.projects, needle)) ||
      name.toLowerCase().includes(needle)));
  matches.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { project, issues: matches.map((issue) => output(issue, state.records)) };
}

// The caller holds the canonical store lock. Read and validate the image once.
export function readObservationOverviewLocked(store, project) {
  const state = readState(store);
  const byProject = new Map(state.projects.filter(({ slug }) => project === undefined || slug === project)
    .map(({ slug }) => [slug, []]));
  for (const issue of state.records.values()) {
    if (issue.status === "observation") byProject.get(issue.project)?.push(issue);
  }
  const groups = [...byProject.keys()].sort().map((project) =>
    byProject.get(project).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const total = groups.reduce((sum, group) => sum + group.length, 0);
  const observations = [];
  for (let index = 0; observations.length < 8 && index < total; index++) {
    for (const group of groups) {
      const issue = group[index];
      if (!issue) continue;
      const { id, project, name, status, revision } = issue;
      let end = 0;
      let previousEnd = 0;
      let count = 0;
      while (end < name.length && count < 256) {
        previousEnd = end;
        end += name.codePointAt(end) > 0xffff ? 2 : 1;
        count++;
      }
      const preview = end < name.length
        ? `${name.slice(0, previousEnd)}…`
        : name;
      observations.push({ id, project, name: preview, status, revision });
      if (observations.length === 8) break;
    }
  }
  return { observations, total };
}

function getIssue(state, id) {
  if (typeof id !== "string") invalid("issue ID");
  if (!issueIdPattern.test(id)) invalid(`issue ${id}`);
  const issue = state.records.get(resolveIssueId(state.projects, id));
  if (!issue) throw new IssueNotFoundError(id);
  return issue;
}

function issueDirectory(store) {
  const path = join(store, "issues");
  try { mkdirSync(path, { mode: 0o700 }); syncDir(store); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) invalid("issues directory");
}

function saveIssue(store, state, issue) {
  const bytes = encodeIssueWithDividers(issue, state.dividers);
  const target = join(store, "issues", `${issue.id}.md`);
  const temp = join(dirname(store), `.${basename(store)}.issue-${randomUUID()}.tmp`);
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(temp, target); syncDir(dirname(target)); }
  finally { try { unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; } }
  issue.revision = hash(bytes);
  state.records.set(issue.id, issue);
  return output(issue, state.records);
}

function nextId(state, project, parent) {
  if (parent) {
    getIssue(state, parent);
    const prefix = `${parent}.`;
    let max = 0;
    for (const id of state.ids) {
      if (!id.startsWith(prefix)) continue;
      const suffix = id.slice(prefix.length);
      if (/^[1-9][0-9]*$/.test(suffix)) {
        const number = Number(suffix);
        if (!Number.isSafeInteger(number)) invalid("child ID exhaustion");
        max = Math.max(max, number);
      }
    }
    if (!Number.isSafeInteger(max + 1)) invalid("child ID exhaustion");
    return `${prefix}${max + 1}`;
  }
  const count = 36 ** 3;
  const start = randomInt(count);
  for (let i = 0; i < count; i++) {
    const id = `${project}-${((start + i) % count).toString(36).padStart(3, "0")}`;
    if (!state.issued.has(id)) return id;
  }
  invalid(`root ID exhaustion for ${project}`);
}

function create(store, state, request) {
  assertAllocatorContinuity(store, state.issued, state.projects);
  const status = request.status === undefined ? "open" : request.status;
  if (!["open", "observation"].includes(status)) invalid("initial issue status");
  if (request.parent != null && typeof request.parent !== "string") invalid("parent");
  const project = resolveProjectId(state.projects, request.project);
  if (!project) invalid("project");
  const parent = resolveIssueId(state.projects, request.parent ?? null);
  const issue = {
    id: nextId(state, project, parent),
    project, type: request.type, name: request.name,
    created_at: new Date().toISOString(),
    parent, blocked_by: request.blocked_by ?? [],
    priority: request.priority ?? null, status, claim: null, claim_generation: 0,
    description: request.description ?? "", notes: request.notes ?? "",
  };
  canonicalizeBlockers(issue, state.projects);
  validateFields(issue, state.projects);
  state.records.set(issue.id, issue);
  validateGraph(state.records);
  issueDirectory(store);
  const bytes = encodeIssueWithDividers(issue, state.dividers);
  const ledger = Buffer.from(`${state.ledgerText}- ${issue.id}\n`);
  commitIssueReservation(store, `issues/${issue.id}.md`, bytes, ledger);
  issue.revision = hash(bytes);
  return output(issue, state.records);
}

function canonicalizeBlockers(issue, projects) {
  if (Array.isArray(issue.blocked_by)) issue.blocked_by = issue.blocked_by.map((id) => resolveIssueId(projects, id));
}

function patch(store, state, request) {
  const current = getIssue(state, request.id);
  if (typeof request.revision !== "string" || request.revision !== current.revision) throw new IssueRevisionConflictError(`Revision conflict: current revision ${current.revision}`);
  if (!request.changes || typeof request.changes !== "object" || Array.isArray(request.changes)) invalid("changes");
  const allowed = new Set(["name", "type", "parent", "blocked_by", "priority", "status", "description", "notes"]);
  if (Object.keys(request.changes).some((key) => !allowed.has(key))) invalid("immutable or unsupported issue field");
  if (request.changes.status === "observation") invalid("observation is only an initial issue status");
  const issue = { ...current, ...request.changes };
  issue.parent = resolveIssueId(state.projects, issue.parent);
  canonicalizeBlockers(issue, state.projects);
  if (current.status === "observation" && issue.status === "in-progress") invalid("observation transition; open it before starting work");
  if (issue.status !== "in-progress") issue.claim = null;
  validateFields(issue, state.projects);
  state.records.set(issue.id, issue);
  validateGraph(state.records);
  return saveIssue(store, state, issue);
}

function acquireClaim(store, state, current, session, epoch) {
  const generation = current.claim_generation + 1;
  if (!Number.isSafeInteger(generation)) invalid("claim generation");
  return saveIssue(store, state, { ...current, status: "in-progress", claim_generation: generation, claim: { session, generation, epoch } });
}

function changeClaim(store, state, operation, request) {
  const current = getIssue(state, request.id);
  const { session } = request; // Trusted CLI or host adapter, never a model-supplied actor.
  if (typeof session !== "string" || !session.trim()) invalid("claim session");
  const epoch = readStoreEpoch(store);
  log("attempting %s issue=%s session=%j generation=%d epoch=%s", operation, current.id, session, current.claim_generation, epoch);
  if (operation === "claim-if-ready") {
    if (current.claim || !output(current, state.records).ready) {
      throw new IssueClaimConflictError(`Claim conflict: ${JSON.stringify(current.claim)}; issue is not unclaimed and ready`);
    }
  } else {
    const expectedSession = operation === "takeover" ? request.previousSession : session;
    if (!current.claim || current.claim.session !== expectedSession || current.claim.generation !== request.generation ||
        current.claim.epoch !== request.epoch || request.epoch !== epoch) {
      throw new IssueClaimConflictError("Claim conflict: the expected session, generation, or epoch no longer matches; reread the issue");
    }
  }
  const issue = operation === "release"
    ? saveIssue(store, state, { ...current, status: "open", claim: null })
    : acquireClaim(store, state, current, session, epoch);
  log("completed %s issue=%s session=%j generation=%d epoch=%s", operation, current.id, session, issue.claim_generation, epoch);
  return issue;
}

function subtreeIds(records, root) {
  const children = new Map();
  for (const { id, parent } of records.values()) {
    if (parent === null) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(id);
  }
  const ids = [root];
  for (let index = 0; index < ids.length; index++) {
    for (const id of children.get(ids[index]) ?? []) ids.push(id);
  }
  return ids.sort();
}

function transferPlan(store, state, request) {
  const root = getIssue(state, request.id);
  const source = root.project;
  const destination = resolveProjectId(state.projects, request.destination);
  if (!destination) invalid("transfer destination registration");
  if (destination === source) invalid("transfer destination; issue already belongs to this project");
  const epoch = readStoreEpoch(store);
  const ids = subtreeIds(state.records, root.id);
  const detachedParent = root.parent;
  const registration = (slug) => hash(readFileSync(join(store, "projects", `${slug}.md`)));
  // Separate fingerprints let a rejected confirmation name the changed
  // precondition without returning the whole snapshot in the token.
  const fingerprints = [
    ["root, source registration, or store epoch", [root.id, source, registration(source), epoch]],
    ["destination registration", [destination, registration(destination)]],
    ["root parent", detachedParent],
    ["subtree membership", ids],
    ["subtree revisions", ids.map((id) => state.records.get(id).revision)],
  ].map(([label, value]) => [label, hash(JSON.stringify(value))]);
  return { epoch, fingerprints, preview: { source, destination, ids, detachedParent } };
}

function transfer(store, state, operation, request) {
  const { epoch, fingerprints, preview } = transferPlan(store, state, request);
  const version = "transfer-v1";
  if (operation === "transfer-preview") {
    return { ...preview, token: [version, ...fingerprints.map(([, value]) => value)].join(".") };
  }
  const supplied = typeof request.token === "string" ? request.token.split(".", fingerprints.length + 2) : [];
  if (supplied.length !== fingerprints.length + 1 || supplied[0] !== version ||
      supplied.slice(1).some((value) => !/^[0-9a-f]{64}$/.test(value))) invalid("transfer preview token");
  for (const [index, [label, value]] of fingerprints.entries()) {
    if (supplied[index + 1] !== value) throw new IssueTransferConflictError(`Transfer preview conflict: ${label} changed; request a fresh preview`);
  }
  const root = resolveIssueId(state.projects, request.id);
  const changes = preview.ids.map((id) => {
    const current = state.records.get(id);
    const issue = { ...current, project: preview.destination, parent: id === root ? null : current.parent };
    state.records.set(id, issue);
    return issue;
  });
  validateGraph(state.records);
  const entries = changes.map((issue) => ({ id: issue.id, revision: issue.revision, bytes: encodeIssueWithDividers(issue, state.dividers) }));
  log("committing issue transfer root=%s source=%s destination=%s files=%d", request.id, preview.source, preview.destination, entries.length);
  commitIssueTransfer(store, epoch, entries);
  log("committed issue transfer root=%s source=%s destination=%s files=%d", request.id, preview.source, preview.destination, entries.length);
  return { ...preview, revisions: Object.fromEntries(entries.map(({ id, bytes }) => [id, hash(bytes)])) };
}

// The caller owns the canonical lock. Allocation prefix and current issue
// owner are independent: a transfer changes the owner but never the ID.
export function renameProjectLocked(store, oldId, newId, name) {
  const state = readState(store);
  const source = resolveProjectId(state.projects, oldId);
  if (!source) invalid(`unregistered project ID ${oldId}`);
  if (resolveProjectId(state.projects, newId) || state.ids.some((id) => id.startsWith(`${newId}-`))) {
    invalid(`project ID ${newId}; already registered or reserved`);
  }
  assertAllocatorContinuity(store, state.issued, state.projects);
  const prior = state.projects.find(({ slug }) => slug === source);
  const updated = { ...prior, slug: newId, name: name ?? prior.name ?? source, aliases: [...(prior.aliases ?? []), source] };
  const oldPath = `projects/${source}.md`;
  const entries = [
    { path: oldPath, before: hash(readFileSync(join(store, oldPath))), bytes: null },
    { path: `projects/${newId}.md`, before: null, bytes: encodeProject(updated) },
  ];
  const rewrite = (id) => id?.startsWith(`${source}-`) ? `${newId}${id.slice(source.length)}` : id;
  const records = new Map();
  const issuePath = (id) => `issues/${id}.md`;
  for (const current of state.records.values()) {
    const id = rewrite(current.id);
    const parent = rewrite(current.parent);
    const blocked_by = current.blocked_by.map(rewrite);
    const project = current.project === source ? newId : current.project;
    const issue = { ...current, id, project, parent, blocked_by };
    records.set(id, issue);
    if (id === current.id && project === current.project && parent === current.parent &&
        blocked_by.every((blocker, index) => blocker === current.blocked_by[index])) continue;
    if (id !== current.id) {
      entries.push({ path: issuePath(current.id), before: current.revision, bytes: null });
      if (current.body_divider !== undefined) state.dividers.set(current.body_divider, id);
    }
    entries.push({ path: issuePath(id), before: id === current.id ? current.revision : null,
      bytes: encodeIssueWithDividers(issue, state.dividers) });
  }
  validateGraph(records);
  const ids = state.ids.map(rewrite);
  if (ids.some((id, index) => id !== state.ids[index])) {
    entries.push({ path: "issued-ids.md", before: hash(state.ledgerText),
      bytes: Buffer.from(state.ledgerText.replace(/^- (.+)$/gm, (_, id) => `- ${rewrite(id)}`)) });
  }
  log("committing project rename from=%s to=%s files=%d", source, newId, entries.length);
  commitProjectRename(store, source, newId, entries, name);
  log("committed project rename from=%s to=%s files=%d", source, newId, entries.length);
  console.log(`Renamed ${source} to ${newId} (${updated.name})`);
}

// Internal service entry point. The caller must hold the canonical store lock.
export function runIssueOperationLocked(store, operation, request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) invalid("request");
  let state;
  try { state = readState(store); }
  catch (error) {
    // Invalid persisted state is not a client validation error.
    if (error instanceof IssueInputError) throw new Error(error.message, { cause: error });
    throw error;
  }
  switch (operation) {
    case "create": return create(store, state, request);
    case "get": return output(getIssue(state, request.id), state.records);
    case "find": return findIssues(state, request);
    case "patch": return patch(store, state, request);
    case "claim-if-ready":
    case "release":
    case "takeover": return changeClaim(store, state, operation, request);
    case "transfer-preview":
    case "transfer-confirm": return transfer(store, state, operation, request);
    default: invalid("issue operation");
  }
}

export function runIssueOperation(operation, request) {
  const store = storePath();
  return withStoreLock(store, () => runIssueOperationLocked(store, operation, request));
}
