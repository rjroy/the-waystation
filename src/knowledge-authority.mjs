import { hashBytes, readManagedFile } from "./knowledge-transaction.mjs";

const header = "# Workers\n";
const maxRosterBytes = 4 * 1024 * 1024;

export class OrdinaryWriterDeniedError extends Error {}
export class ReviewWorkerDeniedError extends Error {}
export class WorkerAlreadyEnrolledError extends Error {}

export function assertSessionID(sessionID) {
  if (typeof sessionID !== "string" || !sessionID.trim() || sessionID.length > 256 ||
      /[\x00-\x1f\x7f]/.test(sessionID) || Buffer.from(sessionID).toString("utf8") !== sessionID) {
    throw new Error("Invalid calling session identity");
  }
}

export function parseWorkerRoster(source) {
  let text = source;
  if (source instanceof Uint8Array) {
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source); }
    catch { throw new Error("Invalid workers metadata encoding"); }
  }
  if (typeof text !== "string" || !text.startsWith(header) || !text.endsWith("\n")) {
    throw new Error("Invalid workers metadata");
  }
  const workers = new Set();
  const body = text.slice(header.length);
  if (!body) return workers;
  for (const line of body.slice(0, -1).split("\n")) {
    if (!line.startsWith("- ")) throw new Error("Invalid workers metadata entry");
    let worker;
    try { worker = JSON.parse(line.slice(2)); assertSessionID(worker); }
    catch { throw new Error("Invalid workers metadata entry"); }
    if (workers.has(worker) || line !== `- ${JSON.stringify(worker)}`) {
      throw new Error("Invalid or duplicate workers metadata entry");
    }
    workers.add(worker);
  }
  return workers;
}

function readRoster(store) {
  const file = readManagedFile(store, "workers.md", maxRosterBytes);
  if (file === null) throw new Error("Missing workers metadata; operator recovery required");
  return { workers: parseWorkerRoster(file.bytes), bytes: file.bytes };
}

// Requires the canonical lock to remain held through the guarded write.
export function assertOrdinaryWriter(store, sessionID) {
  assertSessionID(sessionID);
  if (readRoster(store).workers.has(sessionID)) throw new OrdinaryWriterDeniedError("Worker session is denied ordinary write authority");
}

export function assertReviewWorker(store, sessionID) {
  assertSessionID(sessionID);
  if (!readRoster(store).workers.has(sessionID)) throw new ReviewWorkerDeniedError("Review worker is missing from the workers roster");
}

// Roster enrollment preserves every existing byte. Persist it as the first
// entry in the assignment transaction so a crash cannot grant without fencing.
export function prepareWorkerEnrollment(store, sessionID) {
  assertSessionID(sessionID);
  const { workers, bytes } = readRoster(store);
  if (workers.has(sessionID)) return null;
  const added = Buffer.concat([bytes, Buffer.from(`- ${JSON.stringify(sessionID)}\n`)]);
  if (added.length > maxRosterBytes) throw new Error("Workers metadata exceeds size limit");
  return { path: "workers.md", before: hashBytes(bytes), bytes: added };
}

// Prepare one atomic roster replacement for fresh native and qualified IDs.
export function prepareFreshWorkerEnrollments(store, sessionIDs) {
  const { workers, bytes } = readRoster(store);
  const unique = new Set();
  for (const sessionID of sessionIDs) {
    assertSessionID(sessionID);
    if (workers.has(sessionID) || unique.has(sessionID)) throw new WorkerAlreadyEnrolledError("Worker already enrolled");
    unique.add(sessionID);
  }
  const added = Buffer.concat([bytes, Buffer.from(sessionIDs.map((id) => `- ${JSON.stringify(id)}\n`).join(""))]);
  if (added.length > maxRosterBytes) throw new Error("Workers metadata exceeds size limit");
  return { path: "workers.md", before: hashBytes(bytes), bytes: added };
}
