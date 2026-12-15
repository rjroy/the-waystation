import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

// Keep service-owned Wick state outside the canonical data directory, which
// Waystation's backup command stages into Git in its entirety.
const statePath = (store) => join(dirname(store), `.${basename(store)}.wick`);

function stateDir(store) {
  const dir = statePath(store);
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error("Invalid Wick state directory");
    }
    return dir;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export function readWickStateFile(store, name, maxBytes) {
  const dir = stateDir(store);
  if (!dir) return undefined;
  let fd;
  try {
    fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
        (stat.mode & 0o077) || stat.size > maxBytes) throw new Error("Invalid Wick state file");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

// Writers hold the canonical store lock, including during directory creation.
export function writeWickStateFileLocked(store, name, state) {
  let dir = stateDir(store);
  if (!dir) {
    dir = statePath(store);
    mkdirSync(dir, { mode: 0o700 });
    syncDirectory(dirname(store));
  }
  writePrivateFile(dir, name, state);
}

// Admission already created the directory. Only the exclusive Wick producer
// and its child may stage a completion before taking the canonical store lock.
export function writeWickCompletion(store, name, state) {
  const dir = stateDir(store);
  if (!dir) throw new Error("Missing Wick state directory");
  writePrivateFile(dir, name, state);
}

function writePrivateFile(dir, name, state) {
  const temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify(state) + "\n"); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temp, join(dir, name));
    syncDirectory(dir);
  } finally {
    try { unlinkSync(temp); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

export function removeWickStateFileLocked(store, name) {
  const dir = stateDir(store);
  if (!dir) return;
  // A previous atomic replacement may be visible even if its sync failed.
  syncDirectory(dir);
  unlinkSync(join(dir, name));
  syncDirectory(dir);
}
