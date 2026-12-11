import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

const hostPattern = /^[A-Za-z0-9_-]{1,64}(?![\s\S])/;
const tokenPattern = /^[A-Za-z0-9_-]{20,256}(?![\s\S])/;
const maxFile = 128 * 1024;

export function validateKnowledgeHosts(value) {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("Invalid knowledge hosts configuration");
  const entries = Object.entries(value);
  if (entries.length > 512 || entries.some(([id, hash]) =>
    !hostPattern.test(id) || typeof hash !== "string" || !/^[a-f0-9]{64}(?![\s\S])/.test(hash))) {
    throw new Error("Invalid knowledge hosts configuration");
  }
  return new Map(entries.map(([id, hash]) => [id, Buffer.from(hash, "hex")]));
}

export function authenticateKnowledgeHost(header, hosts) {
  if (typeof header !== "string") return null;
  const match = /^Waystation-Host ([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{20,256})(?![\s\S])/.exec(header);
  if (!match || !hostPattern.test(match[1]) || !tokenPattern.test(match[2])) return null;
  const digest = createHash("sha256").update(match[2]).digest();
  const expected = hosts.get(match[1]);
  return timingSafeEqual(digest, expected ?? Buffer.alloc(32)) && expected ? match[1] : null;
}

export function readKnowledgeHostsFile(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || typeof process.getuid !== "function") {
    throw new Error("Invalid knowledge hosts file");
  }
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
        stat.nlink !== 1 || stat.size > maxFile) throw new Error();
    const bytes = Buffer.alloc(maxFile + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > maxFile) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    const value = JSON.parse(text);
    validateKnowledgeHosts(value);
    return value;
  } catch {
    throw new Error("Invalid or unsafe knowledge hosts file");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
