import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readlinkSync, readSync, readdirSync, renameSync, rmSync, rmdirSync, symlinkSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { appBins, appExports, herdrFiles, inspectPath, isObject, layoutPath, modNames, versionPattern } from "./waystation-paths.mjs";

const payloadTrees = ["app", "herdr"];
const unsafePathBytes = /[\x00-\x1f\x7f]/;

function pathIsLiteral(path) {
  return path.length > 0 && !unsafePathBytes.test(path);
}
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export class ArtifactError extends Error {
  constructor(code, path, message) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

function fail(code, path, message) {
  throw new ArtifactError(code, path, message);
}

function withFile(path, flags, mode, fn) {
  const fd = openSync(path, flags, mode);
  try {
    return fn(fd);
  } finally {
    closeSync(fd);
  }
}

function withDirectory(path, fn) {
  // Linux fd anchors keep each open bound to the inspected parent, even if its name changes.
  return withFile(path, readFlags | constants.O_DIRECTORY, 0, (fd) => fn(`/proc/self/fd/${fd}`));
}

function literalName(bytes, code, path) {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes) || unsafePathBytes.test(text)) {
    fail(code, path, "Expected a literal UTF-8 artifact path.");
  }
  return text;
}

function names(path) {
  return readdirSync(path, { encoding: "buffer" }).sort(Buffer.compare);
}

function fileDigest(path, displayPath, mode, output) {
  return withFile(path, readFlags, 0, (src) => {
    const stat = fstatSync(src);
    if (!stat.isFile() || (stat.mode & 0o7777) !== mode) {
      fail("artifact_incompatible", displayPath, "Artifact file changed during inspection.");
    }
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(64 * 1024);
    function read(dst) {
      let size;
      while ((size = readSync(src, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, size));
        if (dst !== undefined) {
          for (let offset = 0; offset < size;) {
            offset += writeSync(dst, buf, offset, size - offset);
          }
        }
      }
    }
    if (output === undefined) read();
    else {
      withFile(output, "wx", 0o600, (dst) => {
        read(dst);
        fchmodSync(dst, mode);
      });
    }
    return hash.digest("hex");
  });
}

// Resolve links in the inventory, not via the filesystem. Process '..' only after
// the preceding component has been resolved, including when that component is a link.
function checkLinks(displayPath, entries) {
  for (const [link, record] of entries) {
    if (record.type !== "link") continue;
    const location = displayPath(link);
    const unsafe = () => fail("artifact_unsafe_link", location, "Expected a relative npm link resolving within app.");
    let current = dirname(link).split("/");
    let remaining = record.value.split("/");
    let traversals = 1;
    while (remaining.length) {
      const part = remaining.shift();
      if (part === "." || part === "") continue;
      if (part === "..") {
        if (current.length === 1) unsafe();
        current.pop();
        continue;
      }
      const next = entries.get(`${current.join("/")}/${part}`);
      if (!next) unsafe();
      if (next.type === "link") {
        if (++traversals > 40) unsafe();
        remaining = [...next.value.split("/"), ...remaining];
      } else {
        if (remaining.length && next.type !== "directory") unsafe();
        current.push(part);
      }
    }
  }
}

function scanPayload(directory, { exactRoot = false, copy, applicationOnly = false } = {}) {
  const entries = new Map();
  const displayPath = (path) => join(directory, applicationOnly ? path.slice("app/".length) : path);
  function visit(path, relativePath) {
    const location = displayPath(relativePath);
    const stat = lstatSync(path);
    const mode = stat.mode & 0o7777;
    const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "link" : null;
    if (!type || (mode & 0o7000) !== 0 || (payloadTrees.includes(relativePath) && type !== "directory")) {
      fail("artifact_incompatible", location, "Unsupported artifact entry type or mode.");
    }
    const expected = copy?.entries.get(relativePath);
    if (copy && (expected?.type !== type || expected.mode !== mode)) {
      fail("artifact_incompatible", location, "Source payload changed during staging.");
    }
    const output = copy && join(copy.directory, relativePath);
    const record = { type, mode, value: null };
    entries.set(relativePath, record);
    if (type === "directory") {
      if (output !== undefined) {
        mkdirSync(output, { mode: 0o700 });
        copy.directories.push(output);
      }
      withDirectory(path, (childDir) => {
        for (const bytes of names(childDir)) {
          const child = literalName(bytes, "artifact_incompatible", location);
          visit(join(childDir, child), `${relativePath}/${child}`);
        }
      });
      if (output !== undefined) chmodSync(output, mode);
    } else if (type === "file") {
      record.value = fileDigest(path, location, mode, output);
      if (copy && record.value !== expected.value) {
        fail("artifact_incompatible", location, "Source file changed during staging.");
      }
    } else {
      const code = "artifact_unsafe_link";
      record.value = literalName(readlinkSync(path, { encoding: "buffer" }), code, location);
      if (!relativePath.startsWith("app/node_modules/") || !record.value || isAbsolute(record.value)) {
        fail(code, location, "Only relative links within the npm payload are supported.");
      }
      if (copy) {
        if (record.value !== expected.value) fail(code, location, "Source link changed during staging.");
        symlinkSync(record.value, output);
      }
    }
  }
  if (applicationOnly) visit(directory, "app");
  else {
    withDirectory(directory, (root) => {
      if (exactRoot && names(root).map((name) => name.toString("utf8")).join("/") !== payloadTrees.join("/")) {
        fail("artifact_incompatible", directory, "Staged releases contain only the app and herdr payload trees.");
      }
      for (const tree of payloadTrees) visit(join(root, tree), tree);
    });
  }
  checkLinks(displayPath, entries);
  return entries;
}

// Hash the ordered names, types, modes, file byte digests and literal link targets.
export function inventoryArtifact(directory, options) {
  let entries;
  try {
    entries = scanPayload(directory, options);
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    fail("artifact_incompatible", directory, "Cannot inventory the artifact payload.");
  }
  const digest = createHash("sha256");
  for (const [name, { type, mode, value }] of entries) {
    digest.update(JSON.stringify([name, type, mode, value])).update("\n");
  }
  return { entries, digest: digest.digest("hex") };
}

// Give a standalone installed app the same logical root and npm link rules as a staged app.
export function inventoryApplication(appDir) {
  return inventoryArtifact(appDir, { applicationOnly: true });
}

function destinationStat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    fail("stage_destination_invalid", path, "Cannot inspect the destination.");
  }
}

function alreadyPublished(destination, digest) {
  const stat = destinationStat(destination);
  if (!stat) return false;
  if (stat.isDirectory()) {
    try {
      if (inventoryArtifact(destination, { exactRoot: true }).digest === digest) return true;
    } catch (error) {
      if (!(error instanceof ArtifactError)) throw error;
    }
  }
  fail("stage_conflict", destination, "A different or invalid release already occupies the destination.");
}

function lockDestination(path, destination) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") fail("stage_busy", destination, "Another publisher holds the destination lock.");
    fail("stage_io", destination, "Cannot acquire the destination lock.");
  }
}

function discardTemporary(directory, directories) {
  for (const path of directories) chmodSync(path, 0o700);
  rmSync(directory, { recursive: true, force: true });
}

export function stageArtifact(directory, destination, validate) {
  if (directory === destination || directory.startsWith(`${destination}/`) || destination.startsWith(`${directory}/`)) {
    fail("stage_destination_invalid", destination, "Source and destination must not overlap.");
  }
  const { version, manifestDigest } = validate(directory);
  const candidate = inventoryArtifact(directory);
  if (candidate.entries.get("app/package.json")?.value !== manifestDigest) {
    fail("artifact_incompatible", join(directory, "app/package.json"), "Application manifest changed during inspection.");
  }
  const result = (status) => ({ status, artifact: { directory: destination, version, digest: candidate.digest } });
  if (alreadyPublished(destination, candidate.digest)) return result("unchanged");

  const sibling = join(dirname(destination), `.${basename(destination)}.stage`);
  const lock = `${sibling}-lock`;
  lockDestination(lock, destination);
  let temporary;
  const directories = [];
  try {
    if (alreadyPublished(destination, candidate.digest)) return result("unchanged");
    temporary = mkdtempSync(`${sibling}-`);
    const copy = { directory: temporary, entries: candidate.entries, directories };
    scanPayload(directory, { copy });
    const staged = inventoryArtifact(temporary, { exactRoot: true });
    if (staged.digest !== candidate.digest || validate(temporary).manifestDigest !== manifestDigest) {
      fail("artifact_incompatible", directory, "Staged payload does not match the verified source.");
    }
    // The fixed lock serializes cooperating publishers. POSIX rename is not a
    // no-replace operation, so also recheck the destination immediately before it.
    if (alreadyPublished(destination, candidate.digest)) return result("unchanged");
    renameSync(temporary, destination);
    temporary = undefined;
    return result("staged");
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    fail("stage_io", destination, "Cannot copy, verify or publish the release.");
  } finally {
    try {
      try {
        if (temporary !== undefined) discardTemporary(temporary, directories);
      } finally {
        rmdirSync(lock);
      }
    } catch {
      fail("stage_io", destination, "Cannot remove staging work files or release the destination lock.");
    }
  }
}

// ------------------------------------------------------------ inspection --

// The release artifact contract. A staged release has exactly two payload
// trees: the expanded npm application and the Herdr layout and mods.
function appManifest(app, code, withDigest = false) {
  const path = join(app, "package.json");
  // Read the manifest without following links, so a symlinked manifest cannot
  // stand in for the real one.
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    fail(code, path, "Expected an application manifest.");
  }
  let text;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) fail(code, path, "Expected an application manifest.");
    const bytes = readFileSync(fd);
    text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes)) fail(code, path, "Expected a UTF-8 manifest.");
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    fail(code, path, "Expected an application manifest.");
  } finally {
    closeSync(fd);
  }
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    fail(code, path, "Expected a JSON application manifest.");
  }
  const version = typeof pkg?.version === "string" && versionPattern.exec(pkg.version);
  if (pkg?.name !== "the-waystation" || !version || version[4]?.split(".").some((part) => /^0\d+$/.test(part))) {
    fail(code, path, "Expected a versioned the-waystation package.");
  }
  return withDigest ? { pkg, manifestDigest: createHash("sha256").update(text).digest("hex") } : pkg;
}

function inspectCompleteArtifact(app, herdr, pkg) {
  const code = "artifact_incompatible";
  const manifest = join(app, "package.json");
  if (pkg.files !== undefined) {
    if (!Array.isArray(pkg.files)) fail(code, manifest, "Expected a list of packaged application files.");
    for (const file of pkg.files) {
      if (typeof file !== "string" || !pathIsLiteral(file) || normalize(file) !== file ||
          isAbsolute(file) || file === "." || file === ".." || file.startsWith("../") || /[*?[\]{}]/.test(file)) {
        fail(code, manifest, "Expected literal paths in the packaged application files list.");
      }
      inspectPath(join(app, file), "file", { code });
    }
  }
  if (pkg.dependencies !== undefined) {
    if (!isObject(pkg.dependencies)) fail(code, manifest, "Expected a production dependency map.");
    for (const name of Object.keys(pkg.dependencies)) {
      if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) {
        fail(code, manifest, "Expected named production dependencies in the expanded application.");
      }
      inspectPath(join(app, "node_modules", name, "package.json"), "file", { code });
    }
  }
  for (const file of herdrFiles) inspectPath(join(herdr, file), "file", { code });
}

// Validate a release directory and return its manifest identity. `complete`
// additionally checks the packaged file list, production dependencies and
// every managed Herdr file.
export function inspectArtifact(directory, complete = false) {
  const code = "artifact_incompatible";
  inspectPath(directory, "directory", { code, missing: "artifact_missing" });
  const app = join(directory, "app");
  const { pkg, manifestDigest } = appManifest(app, code, true);
  if (pkg.type !== "module") fail(code, join(app, "package.json"), "Expected an ES module application.");
  for (const [field, entries] of [["bin", appBins], ["exports", appExports]]) {
    for (const [key, relative] of Object.entries(entries)) {
      if (pkg[field]?.[key] !== relative) {
        fail(code, join(app, "package.json"), `Expected ${field} entry ${key} to point to ${relative}.`);
      }
      inspectPath(join(app, relative), "file", { code });
    }
  }
  const herdr = join(directory, "herdr");
  inspectPath(join(herdr, layoutPath), "file", { code });
  for (const name of modNames) {
    for (const file of ["mod.json", "main.js"]) {
      inspectPath(join(herdr, "mods", name, file), "file", { code });
    }
  }
  if (complete) inspectCompleteArtifact(app, herdr, pkg);
  return { directory, version: pkg.version, manifest: pkg, manifestDigest };
}
