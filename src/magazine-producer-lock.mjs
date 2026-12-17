import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { uuidPattern } from "./knowledge-transaction.mjs";

const legacyDirectory = store => join(dirname(store), `.${basename(store)}.dashboard`);
const lockPath = store => `${legacyDirectory(store)}.lock`;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maxBytes = 1024 * 1024;
const invalid = () => { throw new Error("Invalid editorial producer state"); };
const uuid = value => typeof value === "string" && uuidPattern.test(value);

function checkFile(fd) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) || stat.size > maxBytes) invalid();
  return stat;
}

// Keep the existing slot so an older producer and Magazine cannot overlap.
export function openMagazineProducerLock(store) {
  return openSync(lockPath(store), constants.O_CREAT | readFlags, 0o600);
}

export function tryMagazineProducerLock(store, fd) {
  const stat = checkFile(fd);
  const lock = spawnSync("flock", ["-n", "-x", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 1000 });
  const current = lstatSync(lockPath(store));
  if (stat.dev !== current.dev || stat.ino !== current.ino || lock.error || lock.signal ||
      ![0, 1].includes(lock.status)) invalid();
  return lock.status === 0;
}

// Call while owning the producer slot. A legacy producer could have died
// after binding its guard. Fence new assignments without recovering or
// rewriting any retired Dashboard state.
export function legacyProducerNeedsRecovery(store) {
  const dir = legacyDirectory(store);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) invalid();

  let fd;
  try { fd = openSync(join(dir, "runs.json"), readFlags); }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  try {
    checkFile(fd);
    const state = JSON.parse(readFileSync(fd, "utf8"));
    const { active, cleanup, cleanupBinding } = state ?? {};
    if (state?.version !== 1 || !(cleanup === null || uuid(cleanup)) ||
        (active !== null && (!uuid(active?.id) || (active.binding != null && !uuid(active.binding)))) ||
        (cleanup && active) || (cleanupBinding !== undefined && (!cleanup || !uuid(cleanupBinding)))) invalid();
    // Only explicit null proves the producer never committed a binding.
    return cleanup !== null || (active !== null && active.binding !== null);
  } finally { closeSync(fd); }
}
