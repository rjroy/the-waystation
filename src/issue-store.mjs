import { createHash, randomInt, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { commitIssueReservation, issueIdPattern, parseIssuedIds, withStoreLock } from "./store-init.mjs";
import { projectRecords, readIssues } from "./work-query.mjs";
import { assertRestoreReservations, assertRestoreWritable } from "./restore-control.mjs";

const legacySeparator = "\n<!-- projman:notes -->\n";
const dividerPattern = /^\n<!-- projman:notes:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12} -->\n$/;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const invalid = (message) => { throw new Error(`Invalid ${message}`); };

export class IssueNotFoundError extends Error {
  constructor(id) {
    super(`Invalid issue ${id}`);
    this.name = "IssueNotFoundError";
  }
}

export class IssueUnavailableAfterRestoreError extends Error {
  constructor(id) {
    super(`Issue ${id} is reserved; record unavailable after restore`);
    this.name = "IssueUnavailableAfterRestoreError";
  }
}

function syncDir(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function storePath() {
  const value = process.env.PROJMAN_STORE;
  if (!value || !isAbsolute(value)) invalid("PROJMAN_STORE; expected an absolute path");
  const path = resolve(value);
  return join(realpathSync(dirname(path)), basename(path));
}

function encodeIssue(issue, records) {
  const { description, notes, revision, ready, body_divider, ...fields } = issue;
  const descriptionBytes = Buffer.from(description, "utf8");
  const notesBytes = Buffer.from(notes, "utf8");
  const used = new Set([...records.values()].filter((item) => item.id !== issue.id).map((item) => item.body_divider));
  const safeDivider = (candidate) => {
    const body = description + candidate + notes;
    return body.indexOf(candidate) === description.length && body.indexOf(candidate, description.length + 1) === -1;
  };
  let divider = body_divider;
  if (!divider || !safeDivider(divider) || used.has(divider)) {
    divider = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = `\n<!-- projman:notes:${randomUUID()} -->\n`;
      if (safeDivider(candidate) && !used.has(candidate)) {
        divider = candidate;
        break;
      }
    }
    if (!divider) invalid("issue divider collision; retry the write");
  }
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
  const divider = item.body_divider === undefined ? legacySeparator : item.body_divider;
  if (item.body_divider !== undefined && (typeof divider !== "string" || !dividerPattern.test(divider))) {
    invalid("issue divider metadata; restore the original divider");
  }
  const separator = Buffer.from(divider);
  const first = bytes.indexOf(separator, start);
  if (first < 0) invalid("issue divider missing; restore the expected divider before retrying");
  if (bytes.indexOf(separator, first + 1) !== -1) invalid("ambiguous issue divider duplicated; remove the extra divider before retrying");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return {
      description: decoder.decode(bytes.subarray(start, first)),
      notes: decoder.decode(bytes.subarray(first + separator.length)),
    };
  } catch { invalid("issue body UTF-8"); }
}

function readState(store, reservedWithoutRecords) {
  const projects = projectRecords(store);
  const records = readIssues(store, projects);
  const dividers = new Set();
  for (const item of records.values()) {
    if (item.body_divider === undefined) continue;
    if (dividers.has(item.body_divider)) invalid("duplicate issue divider metadata");
    dividers.add(item.body_divider);
  }
  const ledgerText = readFileSync(join(store, "issued-ids.md"), "utf8");
  const ids = parseIssuedIds(ledgerText);
  const issued = new Set(ids);
  if (reservedWithoutRecords !== undefined && !Array.isArray(reservedWithoutRecords)) invalid("reserved issue allowlist");
  const unavailable = new Set();
  for (const id of reservedWithoutRecords ?? []) {
    if (typeof id !== "string" || !issueIdPattern.test(id) || unavailable.has(id) ||
        !issued.has(id) || records.has(id)) invalid(`reserved issue allowlist entry ${id}`);
    unavailable.add(id);
  }
  const childNumbers = new Map();
  for (const id of ids) {
    const dot = id.lastIndexOf(".");
    if (dot < 0) continue;
    const parent = id.slice(0, dot);
    const number = Number(id.slice(dot + 1));
    if (!issued.has(parent) || !Number.isSafeInteger(number)) invalid(`ledger child reservation ${id}`);
    if (!childNumbers.has(parent)) childNumbers.set(parent, []);
    childNumbers.get(parent).push(number);
  }
  for (const numbers of childNumbers.values()) {
    numbers.sort((a, b) => a - b);
    if (numbers.some((value, index) => value !== index + 1)) invalid("ledger child reservation continuity");
  }
  for (const id of records.keys()) if (!issued.has(id)) invalid(`ledger missing issue ${id}`);
  const holes = ids.filter((id) => !records.has(id));
  if (reservedWithoutRecords === undefined && holes.length) {
    try {
      assertRestoreReservations(store, holes);
    } catch (error) {
      throw new Error(`Invalid ledger issue ${holes[0]} missing; recovery required (${error.message})`, { cause: error });
    }
  } else if (reservedWithoutRecords !== undefined) {
    for (const id of holes) if (!unavailable.has(id)) invalid(`ledger issue ${id} missing; recovery required`);
  }
  for (const [id, record] of records) {
    const bytes = readFileSync(join(store, "issues", `${id}.md`));
    const body = decodeIssueBody(bytes, record);
    const { description_bytes, notes_bytes, description_sha256, notes_sha256, ...fields } = record;
    const issue = { ...fields, ...body, revision: hash(bytes) };
    validateFields(issue, projects);
    if (!Number.isSafeInteger(issue.claim_generation) || issue.claim_generation < 0 ||
        !(issue.claim === null || (issue.status === "in-progress" &&
          typeof issue.claim === "object" && typeof issue.claim.session === "string" && issue.claim.session.trim() &&
          issue.claim.generation === issue.claim_generation && typeof issue.claim.epoch === "string"))) invalid(`claim for ${id}`);
    records.set(id, issue);
  }
  validateGraph(records);
  return { projects, records, ids, ledgerText };
}

// Offline candidate validation only. Normal operations never accept this list.
export function validateIssueImage(store, { reservedWithoutRecords = [] } = {}) {
  readState(store, reservedWithoutRecords);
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
  if (!["open", "in-progress", "closed"].includes(issue.status) || ![null, "P1", "P2", "P3", "P4"].includes(issue.priority)) invalid("status or priority");
  if (issue.parent !== null && typeof issue.parent !== "string") invalid("parent");
  if (!Array.isArray(issue.blocked_by) || issue.blocked_by.some((id) => typeof id !== "string")) invalid("blockers");
}

function output(issue, records) {
  const { body_divider, ...fields } = issue;
  return { ...fields, ready: issue.status === "open" && issue.blocked_by.every((id) => records.get(id).status === "closed") };
}

function getIssue(state, id) {
  if (typeof id !== "string" || !issueIdPattern.test(id)) invalid(`issue ${id}`);
  if (!state.records.has(id)) {
    if (state.ids.includes(id)) throw new IssueUnavailableAfterRestoreError(id);
    throw new IssueNotFoundError(id);
  }
  return state.records.get(id);
}

function issueDirectory(store) {
  const path = join(store, "issues");
  try { mkdirSync(path, { mode: 0o700 }); syncDir(store); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) invalid("issues directory");
}

function replaceIssue(store, issue, records) {
  const bytes = encodeIssue(issue, records);
  const target = join(store, "issues", `${issue.id}.md`);
  const temp = join(dirname(store), `.${basename(store)}.issue-${randomUUID()}.tmp`);
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(temp, target); syncDir(dirname(target)); }
  finally { try { unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; } }
  return hash(bytes);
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
  const issued = new Set(state.ids);
  const count = 36 ** 3;
  const start = randomInt(count);
  for (let i = 0; i < count; i++) {
    const id = `${project}-${((start + i) % count).toString(36).padStart(3, "0")}`;
    if (!issued.has(id)) return id;
  }
  invalid(`root ID exhaustion for ${project}`);
}

function create(store, state, request) {
  const issue = {
    id: nextId(state, request.project, request.parent ?? null),
    project: request.project, type: request.type, name: request.name,
    parent: request.parent ?? null, blocked_by: request.blocked_by ?? [],
    priority: request.priority ?? null, status: "open", claim: null, claim_generation: 0,
    description: request.description ?? "", notes: request.notes ?? "",
  };
  validateFields(issue, state.projects);
  state.records.set(issue.id, issue);
  validateGraph(state.records);
  issueDirectory(store);
  const bytes = encodeIssue(issue, state.records);
  const ledger = Buffer.from(`${state.ledgerText}- ${issue.id}\n`);
  commitIssueReservation(store, `issues/${issue.id}.md`, bytes, ledger);
  issue.revision = hash(bytes);
  return output(issue, state.records);
}

function patch(store, state, request) {
  const current = getIssue(state, request.id);
  if (typeof request.revision !== "string" || request.revision !== current.revision) throw new Error(`Revision conflict: current revision ${current.revision}`);
  if (!request.changes || typeof request.changes !== "object" || Array.isArray(request.changes)) invalid("changes");
  const allowed = new Set(["name", "type", "parent", "blocked_by", "priority", "status", "description", "notes"]);
  if (Object.keys(request.changes).some((key) => !allowed.has(key))) invalid("immutable or unsupported issue field");
  const issue = { ...current, ...request.changes };
  if (issue.status !== "in-progress") issue.claim = null;
  validateFields(issue, state.projects);
  state.records.set(issue.id, issue);
  validateGraph(state.records);
  issue.revision = replaceIssue(store, issue, state.records);
  return output(issue, state.records);
}

function claim(store, state, request) {
  const current = getIssue(state, request.id);
  if (typeof request.session !== "string" || !request.session.trim()) invalid("claim session");
  if (current.claim || !output(current, state.records).ready) throw new Error(`Claim conflict: ${JSON.stringify(current.claim)}; issue is not unclaimed and ready`);
  const generation = current.claim_generation + 1;
  if (!Number.isSafeInteger(generation)) invalid("claim generation");
  const epoch = readFileSync(join(store, "epoch"), "utf8").trim().split("\n").at(-1);
  const issue = { ...current, status: "in-progress", claim_generation: generation, claim: { session: request.session, generation, epoch } };
  issue.revision = replaceIssue(store, issue, state.records);
  state.records.set(issue.id, issue);
  return output(issue, state.records);
}

export function runIssueOperationLocked(store, operation, request, options = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request)) invalid("request");
  if (operation === "create" || operation === "patch" || operation === "claim-if-ready") assertRestoreWritable(store);
  const state = readState(store);
  if (operation === "create") return create(store, state, request);
  if (operation === "get") return output(getIssue(state, request.id), state.records);
  if (operation === "patch") return patch(store, state, request);
  if (operation === "claim-if-ready") return claim(store, state, request);
  invalid("issue operation");
}

export function runIssueOperation(operation, request) {
  const store = storePath();
  return withStoreLock(store, () => runIssueOperationLocked(store, operation, request));
}
