import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { debuglog } from "node:util";

const log = debuglog("waystation");
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const maxJournalBytes = 32 * 1024 * 1024;
export const maxKnowledgeChanges = 20;
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/;
export const hashPattern = /^[a-f0-9]{64}(?![\s\S])/;
export const hashBytes = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fingerprint = (file) => file === null ? null : hashBytes(file.bytes);
const journalPath = (store) => join(dirname(store), `.${basename(store)}.waystation-knowledge-journal`);
export { journalPath as knowledgeJournalPath };
const descriptorPath = (fd, name) => join("/proc/self/fd", String(fd), name);

export function validKnowledgePath(path) {
  return typeof path === "string" && path.length <= 1024 && path.endsWith(".md") &&
    path.split("/").every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}(?![\s\S])/.test(part));
}

export const validKnowledgeScope = (scope) => typeof scope === "string" && /^[a-z0-9]{1,252}(?![\s\S])/.test(scope);

function managedPath(path) {
  if (typeof path !== "string") return false;
  if (path === "epoch" || path === "workers.md") return true;
  const [root, scope, ...segments] = path.split("/");
  if (root === "proposals") return !segments.length && scope?.endsWith(".md") && uuidPattern.test(scope.slice(0, -3));
  return root === "knowledge" && validKnowledgeScope(scope) && validKnowledgePath(segments.join("/"));
}

// Hold the parent fd so even a replaced ancestor cannot redirect a file operation.
function withRecordParent(store, path, create, action) {
  if (!managedPath(path)) throw new Error(`Invalid managed path: ${path}`);
  let fd = openSync(store, dirFlags);
  try {
    const parts = path.split("/");
    const name = parts.pop();
    for (const part of parts) {
      const child = descriptorPath(fd, part);
      let next;
      try {
        next = openSync(child, dirFlags);
      } catch (error) {
        if (error.code !== "ENOENT") throw new Error(`Invalid directory in record path ${path}: ${error.message}`);
        if (!create) return null;
        mkdirSync(child, { mode: 0o700 });
        next = openSync(child, dirFlags);
      }
      try {
        // A recovery may encounter an ancestor created but not synced by the
        // original writer. Sync its parent before descending in that case too.
        if (create) fsyncSync(fd);
      } finally { closeSync(fd); fd = next; }
    }
    return action(fd, name);
  } finally { closeSync(fd); }
}

function readRegular(path, maxBytes) {
  let before;
  try { before = lstatSync(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) {
    throw new Error(`Invalid or oversized record: ${path}`);
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > maxBytes) {
      throw new Error(`Invalid or changed record: ${path}`);
    }
    const bytes = Buffer.allocUnsafe(stat.size);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) throw new Error(`Record changed while reading: ${path}`);
      size += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) throw new Error(`Record changed while reading: ${path}`);
    return { bytes, stat };
  } finally { closeSync(fd); }
}

export function readManagedFile(store, path, maxBytes) {
  return withRecordParent(store, path, false, (fd, name) => readRegular(descriptorPath(fd, name), maxBytes));
}

export function readKnowledgeEpoch(store) {
  const record = readManagedFile(store, "epoch", 128);
  const match = /^# Store epoch\n\n([0-9a-f-]+)\n$/.exec(record?.bytes.toString("utf8") ?? "");
  if (!match || !uuidPattern.test(match[1])) throw new Error("Invalid store epoch");
  return match[1];
}

function writeNew(path, bytes) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

function journalEntries(journal) {
  if (!journal || journal.version !== 1 || typeof journal.id !== "string" || !uuidPattern.test(journal.id) ||
      typeof journal.epoch !== "string" || !uuidPattern.test(journal.epoch) ||
      !Array.isArray(journal.entries) || !journal.entries.length || journal.entries.length > maxKnowledgeChanges + 1) {
    throw new Error("Invalid knowledge transaction journal");
  }
  const seen = new Set();
  const entries = journal.entries.map((entry) => {
    if (!entry || !managedPath(entry.path) || entry.path === "epoch" || seen.has(entry.path) ||
        !(entry.before === null || (typeof entry.before === "string" && hashPattern.test(entry.before))) ||
        entry.before === entry.after) throw new Error("Invalid knowledge journal entry");
    seen.add(entry.path);
    if (entry.after === null && entry.data === null && entry.path.startsWith("knowledge/")) return { ...entry, bytes: null };
    if (typeof entry.data !== "string" || typeof entry.after !== "string") throw new Error("Invalid knowledge journal entry bytes");
    const bytes = Buffer.from(entry.data, "base64");
    if (bytes.toString("base64") !== entry.data || hashBytes(bytes) !== entry.after) {
      throw new Error("Invalid knowledge journal entry hash");
    }
    return { ...entry, bytes };
  });
  for (const path of seen) {
    for (let slash = path.lastIndexOf("/"); slash >= 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (seen.has(path.slice(0, slash))) throw new Error(`Conflicting knowledge transaction paths: ${path}`);
    }
  }
  return entries;
}

const stageName = (id, index) => `.waystation-knowledge-${id}-${index}.tmp`;

function preflight(store, entries, id, recovering) {
  for (const [index, entry] of entries.entries()) {
    const hash = withRecordParent(store, entry.path, false, (fd, name) => {
      const stage = readRegular(descriptorPath(fd, stageName(id, index)), entry.bytes?.length ?? 0);
      if (stage !== null && (!recovering || !entry.bytes || !entry.bytes.subarray(0, stage.bytes.length).equals(stage.bytes))) {
        throw new Error(`Invalid staging file for ${entry.path}; operator recovery required`);
      }
      return fingerprint(readRegular(descriptorPath(fd, name), maxJournalBytes));
    });
    if (hash !== entry.before && (!recovering || hash !== entry.after)) {
      throw new Error(`Knowledge transaction conflict at ${entry.path}; operator recovery required`);
    }
  }
}

function applyEntry(fd, name, entry, staging) {
  const full = descriptorPath(fd, name);
  const hash = fingerprint(readRegular(full, maxJournalBytes));
  if (hash !== entry.before && hash !== entry.after) {
    throw new Error(`Knowledge transaction conflict at ${entry.path}; operator recovery required`);
  }
  const temp = descriptorPath(fd, staging);
  const stage = readRegular(temp, entry.bytes?.length ?? 0);
  if (stage !== null && (!entry.bytes || !entry.bytes.subarray(0, stage.bytes.length).equals(stage.bytes))) {
    throw new Error(`Invalid staging file for ${entry.path}; operator recovery required`);
  }
  if (stage !== null) unlinkSync(temp);
  if (hash !== entry.after) {
    if (entry.bytes === null) unlinkSync(full);
    else {
      writeNew(temp, entry.bytes);
      renameSync(temp, full);
    }
  }
  // Also sync already-applied entries: the previous writer may have died
  // immediately after publishing the file.
  fsyncSync(fd);
}

function apply(store, entries, id, directoryFd, afterWrite) {
  for (const [index, entry] of entries.entries()) {
    withRecordParent(store, entry.path, entry.bytes !== null, (fd, name) =>
      applyEntry(fd, name, entry, stageName(id, index)));
    afterWrite?.(index);
  }
  unlinkSync(journalPath(store));
  fsyncSync(directoryFd);
  log("knowledge transaction %s committed (%d records)", id, entries.length);
}

// Invoked by the canonical store lock before exposing any reader or writer.
export function recoverKnowledgeJournal(store) {
  const record = readRegular(journalPath(store), maxJournalBytes);
  if (record === null) return;
  let journal;
  try { journal = JSON.parse(record.bytes.toString("utf8")); }
  catch { throw new Error("Invalid knowledge transaction journal"); }
  const entries = journalEntries(journal);
  if (journal.epoch !== readKnowledgeEpoch(store)) throw new Error("Knowledge journal epoch conflict; operator recovery required");
  log("recovering knowledge transaction %s", journal.id);
  preflight(store, entries, journal.id, true);
  const fd = openSync(dirname(store), dirFlags);
  try { apply(store, entries, journal.id, fd); } finally { closeSync(fd); }
}

// Callers already hold the canonical lock. The journal is durable before any
// managed file changes, and holds exact replacements rather than instructions.
export function commitKnowledgeFiles(store, changes, afterWrite) {
  const id = randomUUID();
  const journal = { version: 1, id, epoch: readKnowledgeEpoch(store), entries: changes.map(({ path, before, bytes }) => ({
    path, before, after: bytes === null ? null : hashBytes(bytes), data: bytes?.toString("base64") ?? null,
  })) };
  const entries = journalEntries(journal);
  const bytes = Buffer.from(JSON.stringify(journal));
  if (bytes.length > maxJournalBytes) throw new Error("Invalid knowledge transaction size");
  preflight(store, entries, id, false);
  const target = journalPath(store);
  if (readRegular(target, maxJournalBytes) !== null) throw new Error("Existing knowledge transaction requires recovery");
  const temp = `${target}.${id}.tmp`;
  const fd = openSync(dirname(store), dirFlags);
  try {
    writeNew(temp, bytes);
    renameSync(temp, target);
    fsyncSync(fd);
    log("applying knowledge transaction %s (%d records)", id, entries.length);
    apply(store, entries, id, fd, afterWrite);
  } finally {
    try { unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
    finally { closeSync(fd); }
  }
}
