import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const reservationDigest = (ids) => createHash("sha256").update(JSON.stringify([...ids].sort())).digest("hex");

export function restoreMarkerPath(store) {
  return join(dirname(store), `.${basename(store)}.projman-restore`);
}

export function restoreReadOnlyPath(store) {
  return join(dirname(store), `.${basename(store)}.projman-read-only`);
}

export function restoreTransactionDirectory(store, id) {
  return `${restoreMarkerPath(store)}.${id}`;
}

function exists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function assertRestoreIdle(store) {
  if (exists(restoreMarkerPath(store))) {
    throw new Error("Restore activation is incomplete; stop Projman and run projman-restore resume or abort offline");
  }
}

export function isRestoreReadOnly(store) {
  // An unexpected marker type must not accidentally grant write authority.
  return exists(restoreReadOnlyPath(store));
}

export function assertRestoreWritable(store) {
  assertRestoreIdle(store);
  if (isRestoreReadOnly(store)) {
    throw new Error("Restored store is read-only: no trusted post-restore writer admission is available");
  }
}

function smallRegularFile(path) {
  // O_NONBLOCK avoids waiting on a FIFO masquerading as a control file.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 512) throw new Error(`Invalid restore control file: ${path}`);
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

function formatGuard(epoch, transaction, unavailable) {
  return JSON.stringify({ version: 1, epoch, transaction, unavailable });
}

export function makeRestoreGuard(epoch, transaction, unavailableIds) {
  return formatGuard(epoch, transaction, reservationDigest(unavailableIds));
}

export function parseRestoreGuard(text) {
  let record;
  try { record = JSON.parse(text); } catch { /* diagnosed below */ }
  if (!record || record.version !== 1 || typeof record.epoch !== "string" || !uuid.test(record.epoch) ||
      typeof record.transaction !== "string" || !uuid.test(record.transaction) ||
      typeof record.unavailable !== "string" || !digest.test(record.unavailable) ||
      text !== formatGuard(record.epoch, record.transaction, record.unavailable)) {
    throw new Error("Invalid restore read-only guard");
  }
  return record;
}

export function readRestoreGuard(store) {
  const path = restoreReadOnlyPath(store);
  if (!exists(path)) return null;
  const text = smallRegularFile(path);
  parseRestoreGuard(text);
  return text;
}

// Only issue reads use this exception, under the ordinary store lock. A
// marker's mere existence denies writes but does not validate lost records.
export function assertRestoreReservations(store, unavailableIds) {
  assertRestoreIdle(store);
  const text = readRestoreGuard(store);
  if (text === null) throw new Error("Missing verified restore reservations");
  const guard = parseRestoreGuard(text);
  const receiptDir = restoreTransactionDirectory(store, guard.transaction);
  if (!lstatSync(receiptDir).isDirectory() || smallRegularFile(join(receiptDir, "verified-guard")) !== text ||
      smallRegularFile(join(store, "epoch")) !== `# Store epoch\n\n${guard.epoch}\n` ||
      guard.unavailable !== reservationDigest(unavailableIds)) {
    throw new Error("Restore reservations do not match the activation receipt, active epoch, or unavailable IDs");
  }
}
