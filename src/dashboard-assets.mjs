import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, futimesSync, linkSync, lstatSync, mkdirSync,
  openSync, opendirSync, readSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { debuglog } from "node:util";
import { windowsCache, windowsProfile } from "./dashboard-assets-windows.mjs";
import { compileDashboardFigures } from "./dashboard-figures.mjs";
import { parseServiceOrigin, serviceDashboard, serviceMagazine } from "./service-client.mjs";

const directoryName = "wick-assets";
const assetName = /^[0-9a-f]{64}\.(?:svg|png)(?![\s\S])/;
const temporaryName = /^\.write-[0-9a-f-]{36}(?![\s\S])/;
// Bump when the compiler's rendering rules change.
const compilerVersion = 1;
const maxBatchBytes = 512 * 1024;
const maxCacheBytes = 8 * 1024 * 1024;
const maxCacheEntries = 256;
const idleMs = 60 * 60_000;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const debug = debuglog("waystation-dashboard-assets");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const descriptorPath = (fd) => `/proc/self/fd/${fd}`;

function unavailable() {
  return Object.assign(new Error("Wick graphics are unavailable."), { code: "graphics_unavailable" });
}

// The adapter resolves Herdr's Linux profile from its override, XDG config, or HOME.
// Open only an existing profile and do not follow symlinks in its path.
function openAppRoot(root) {
  if (process.platform !== "linux" || process.getuid() !== process.geteuid() ||
      !root || !isAbsolute(root) || resolve(root) !== root || root === "/") throw unavailable();
  const uid = process.getuid();
  const parts = root.slice(1).split("/");
  let fd = openSync("/", readFlags | constants.O_DIRECTORY);
  try {
    for (const [index, part] of parts.entries()) {
      const child = openSync(`${descriptorPath(fd)}/${part}`, readFlags | constants.O_DIRECTORY);
      closeSync(fd);
      fd = child;
      const { mode, uid: owner } = fstatSync(fd);
      const final = index === parts.length - 1;
      if (final ? owner !== uid || (mode & 0o022) :
        (owner !== uid && owner !== 0) || ((mode & 0o022) && !(mode & 0o1000))) throw unavailable();
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function openCache(rootFd, create) {
  const path = `${descriptorPath(rootFd)}/${directoryName}`;
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  let fd;
  try { fd = openSync(path, readFlags | constants.O_DIRECTORY); }
  catch (error) {
    if (!create && error.code === "ENOENT") return null;
    throw error;
  }
  const { uid, mode } = fstatSync(fd);
  if (uid === process.getuid() && !(mode & 0o7077)) return fd;
  closeSync(fd);
  throw unavailable();
}

// Serialize the quota check, install and removal across short-lived adapters.
// The kernel releases this Linux abstract socket lock even if a writer dies.
async function lockCache(rootFd) {
  const { dev, ino } = fstatSync(rootFd, { bigint: true });
  const path = `\0waystation-wick-${process.getuid()}-${dev}-${ino}`;
  for (let attempt = 0; attempt < 40; attempt++) {
    const server = createServer((socket) => socket.destroy());
    try {
      await new Promise((accept, reject) => {
        server.once("error", reject);
        server.listen(path, accept);
      });
      return server;
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      await delay(25);
    }
  }
  throw unavailable();
}

async function withCache(root, { files, prefix, startup }) {
  let rootFd, cacheFd, lock;
  try {
    if (process.platform === "win32") {
      return windowsCache(root, { files, prefix, startup, maxCacheBytes, maxCacheEntries, idleMs });
    }
    rootFd = openAppRoot(root);
    lock = await lockCache(rootFd);
    cacheFd = openCache(rootFd, !!files?.length);
    if (cacheFd === null) return;
    const directory = descriptorPath(cacheFd);
    if (files) installBatch(directory, files);
    else sweep(directory, { prefix, startup });
  } catch (error) {
    debug("cache operation rejected (%s)", error.code ?? "unknown");
    throw unavailable();
  } finally {
    if (cacheFd != null) closeSync(cacheFd);
    lock?.close();
    if (rootFd !== undefined) closeSync(rootFd);
  }
}

function privateFile(stat) {
  return stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7177) === 0;
}

function sweep(directory, { prefix, startup = false } = {}) {
  const names = [];
  const dir = opendirSync(directory);
  try {
    for (let entry; (entry = dir.readSync()) !== null;) {
      names.push(entry.name);
      // Allow one interrupted write beyond the installed-file quota.
      if (names.length > maxCacheEntries + 1) throw unavailable();
    }
  } finally { dir.closeSync(); }

  // A killed writer can leave both names of an atomic install linked.
  for (const name of names.filter((name) => temporaryName.test(name))) {
    const path = `${directory}/${name}`;
    if (!privateFile(lstatSync(path))) throw unavailable();
    unlinkSync(path);
  }

  const entries = new Map();
  const cutoff = Date.now() - idleMs;
  for (const name of names.filter((name) => !temporaryName.test(name))) {
    if (!assetName.test(name)) throw unavailable();
    const path = `${directory}/${name}`;
    const stat = lstatSync(path);
    const remove = prefix ? name.startsWith(prefix) : startup || stat.mtimeMs <= cutoff;
    if (remove && privateFile(stat) && stat.nlink === 1) {
      unlinkSync(path);
    } else {
      entries.set(name, stat);
    }
  }
  return entries;
}

function verifyAsset(path, expected) {
  const fd = openSync(path, readFlags);
  try {
    const stat = fstatSync(fd);
    if (!privateFile(stat) || stat.nlink !== 1 || stat.size !== expected.length) throw unavailable();
    const bytes = Buffer.alloc(expected.length);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) throw unavailable();
      offset += count;
    }
    if (!expected.equals(bytes)) throw unavailable();
    const now = Date.now() / 1000;
    futimesSync(fd, now, now);
  } finally { closeSync(fd); }
}

function writeAsset(directory, path, bytes) {
  const temp = `${directory}/.write-${randomUUID()}`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, bytes); }
    finally { closeSync(fd); }
    // Publish complete bytes without replacing any existing name.
    linkSync(temp, path);
  } finally { unlinkSync(temp); }
}

function installBatch(directory, batch) {
  const entries = sweep(directory);
  const pending = batch.filter(({ name }) => !entries.has(name));
  const storedBytes = [...entries.values()].reduce((sum, stat) => sum + stat.size, 0);
  if (entries.size + pending.length > maxCacheEntries ||
      pending.reduce((sum, { bytes }) => sum + bytes.length, storedBytes) > maxCacheBytes) throw unavailable();
  for (const { name, bytes } of batch) {
    if (entries.has(name)) verifyAsset(`${directory}/${name}`, bytes);
  }
  const installed = [];
  try {
    for (const { name, bytes } of pending) {
      const path = `${directory}/${name}`;
      writeAsset(directory, path, bytes);
      installed.push(path);
    }
  } catch (error) {
    for (const path of installed) unlinkSync(path);
    throw error;
  }
}

function editionPrefix(env, editionId) {
  // A close needs only the configured selector and ID, never a path or another
  // authority lookup. The rest of the name also binds the two validated scopes.
  const origin = parseServiceOrigin(env.WAYSTATION_URL).origin;
  return digest(JSON.stringify([origin, env.WAYSTATION_PROJECT ?? null, editionId])).slice(0, 32);
}

function pagePrefix(env, { editionId, storyId, pageId, digest: pageDigest }) {
  return digest(JSON.stringify(["magazine", editionPrefix(env, editionId), storyId, pageId, pageDigest])).slice(0, 32);
}

function compileBatch(result, prefix) {
  const { scope, edition } = result;
  const figures = edition.document.version === 2 ? compileDashboardFigures(edition.document) : [];
  if (figures.length > 16) throw unavailable();
  let size = 0;
  const scopeKey = ({ project, projects }) => [project, [...projects].sort()];
  const binding = [scopeKey(scope), scopeKey(edition.scope), compilerVersion];
  return figures.map((svg, index) => {
    size += Buffer.byteLength(svg);
    if (size > maxBatchBytes) throw unavailable();
    const suffix = digest(JSON.stringify([...binding, index, digest(svg)])).slice(0, 32);
    return { name: `${prefix}${suffix}.svg`, bytes: Buffer.from(svg) };
  });
}

export async function dashboardGraphics(address, env, root) {
  const { editionId } = address;
  const magazine = Object.hasOwn(address, "pageId");
  const prefix = magazine ? pagePrefix(env, address) : editionPrefix(env, editionId);
  // A failed local profile check must not mask revocation of a magazine page.
  if (!magazine) {
    try {
      // The Windows helper checks the actual directory once, under the cache lock.
      if (process.platform === "win32") windowsProfile(root);
      else closeSync(openAppRoot(root));
    }
    catch (error) {
      debug("app root rejected (%s)", error.code ?? "unknown");
      throw unavailable();
    }
  }
  let result;
  try {
    // Even a warm cache must follow the exact same authorization and document
    // validation path as a cold cache. Never use the latest-edition fallback.
    if (magazine) {
      const edition = await serviceMagazine("page", address, env);
      result = { scope: edition.scope, edition };
    } else result = await serviceDashboard("edition", { editionId }, env);
  } catch (error) {
    if (["edition_unavailable", "project_unregistered", "project_unavailable"].includes(error.code)) {
      try { await withCache(root, { prefix }); }
      catch { /* withCache logs the cleanup failure; retain the authority error. */ }
    }
    throw error;
  }
  const batch = compileBatch(result, prefix);
  const illustration = magazine ? result.edition.illustration : undefined;
  let raster;
  if (illustration) {
    // serviceMagazine already verified the exact page, its descriptor and PNG
    // bytes. Use the same authority/page ownership and release prefix as SVGs.
    const { digest: imageDigest } = illustration;
    const { project, projects } = result.scope;
    const suffix = digest(JSON.stringify(["png", project, [...projects].sort(), imageDigest])).slice(0, 32);
    raster = {
      name: `${prefix}${suffix}.png`,
      bytes: Buffer.from(result.edition.illustrationBytes, "base64"),
    };
  }
  const files = raster ? [...batch, raster] : batch;
  await withCache(root, { files });
  debug("batch ready (%d figures, raster=%s)", batch.length, !!raster);
  const reply = {
    scope: result.scope, ...address, releasable: true,
    assets: batch.map(({ name }, index) => ({ index, path: `${directoryName}/${name}` })),
  };
  if (raster) reply.illustration = { digest: illustration.digest, path: `${directoryName}/${raster.name}` };
  return reply;
}

export async function closeDashboardGraphics(address, env, root) {
  const prefix = Object.hasOwn(address, "pageId") ? pagePrefix(env, address) : editionPrefix(env, address.editionId);
  await withCache(root, { prefix });
  return address;
}

export async function sweepDashboardGraphics({ startup }, root) {
  await withCache(root, { startup });
  return {};
}
