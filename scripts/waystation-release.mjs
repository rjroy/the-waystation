import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, createWriteStream, linkSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { inspectArtifact, stageArtifact } from "./waystation-artifact.mjs";
import { appBins, cleanAbsolute, inspectPath, layoutPath, managedMods } from "./waystation-paths.mjs";

const checkout = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const extractor = fileURLToPath(new URL("./waystation-release-extract.py", import.meta.url));
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const maxArchiveBytes = 512 * 1024 * 1024;
const herdrSources = [layoutPath, ...managedMods].map(path => `herdr/${path}`);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function parse(args) {
  const usage = "Usage: waystation-release.mjs build --output <absolute-dir>; " +
    "validate|smoke --archive <path> --checksum <path>";
  const [command] = args;
  const allowed = command === "build" ? ["--output"] :
    command === "validate" || command === "smoke" ? ["--archive", "--checksum"] : [];
  if (!allowed.length || args.length !== 1 + 2 * allowed.length) fail("usage", usage);
  const options = new Map();
  for (let i = 1; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    if (!allowed.includes(flag) || options.has(flag) || !value || value.startsWith("--") ||
        /[\x00-\x1f\x7f]/.test(value)) fail("usage", usage);
    options.set(flag, resolve(value));
    if (flag === "--output" && !isAbsolute(value)) fail("usage", usage);
  }
  return { command, output: options.get("--output"), archive: options.get("--archive"),
    checksum: options.get("--checksum") };
}

function run(tool, args, cwd, code) {
  const env = { ...process.env };
  if (tool === "tar") {
    delete env.TAR_OPTIONS;
    delete env.GZIP;
  }
  const result = spawnSync(tool, args, { cwd, env, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 0 || result.error) {
    const detail = result.error?.message || result.stderr?.trim() || `exit ${result.status ?? result.signal}`;
    fail(code, `${tool}: ${detail.slice(0, 2000)}`);
  }
  return result.stdout;
}

function archiveName(version) {
  return `the-waystation-${version}.tar.gz`;
}

function hashStream(sha, limit) {
  let bytes = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) {
        done(Object.assign(new Error("Compressed release archive exceeds 512 MiB."), { code: "archive_too_large" }));
        return;
      }
      sha.update(chunk);
      done(null, chunk);
    },
  });
}

async function withRegularFile(path, code, read) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail(code, "Cannot open a regular release input."));
  try {
    const stat = await file.stat();
    if (!stat.isFile()) fail(code, "Expected a regular release input.");
    return await read(file, stat);
  } finally {
    await file.close();
  }
}

async function expectedHash(archive, checksum) {
  return withRegularFile(checksum, "checksum_invalid", async (file, stat) => {
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    const text = bytes.toString("utf8");
    const line = /^([a-f0-9]{64}) [ *]([^\x00-\x1f\x7f]+)\n$/.exec(text);
    if (bytesRead !== stat.size || bytesRead === buffer.length || !Buffer.from(text).equals(bytes) ||
        !line || line[0] !== text || line[2] !== basename(archive)) {
      fail("checksum_invalid", "Expected one SHA-256 checksum line naming the supplied archive basename.");
    }
    return line[1];
  });
}

// Keep a private copy of exactly the bytes we hash. The upload path is never
// reopened for extraction, even if someone replaces or edits it concurrently.
async function archiveDigest(archive, snapshot) {
  return withRegularFile(archive, "archive_invalid", async (file, stat) => {
    if (stat.size > maxArchiveBytes) fail("archive_too_large", "Compressed release archive exceeds 512 MiB.");
    const sha = createHash("sha256");
    if (snapshot) {
      await pipeline(file.createReadStream({ autoClose: false }), hashStream(sha, maxArchiveBytes),
        createWriteStream(snapshot, { flags: "wx", mode: 0o600 }));
    } else {
      for await (const chunk of file.createReadStream({ autoClose: false })) sha.update(chunk);
    }
    return sha.digest("hex");
  });
}

async function validate(archive, checksum, scratch, smoke) {
  const expected = await expectedHash(archive, checksum);
  const snapshot = join(scratch, "upload.tar.gz");
  const sha256 = await archiveDigest(archive, snapshot);
  if (sha256 !== expected) fail("checksum_mismatch", "SHA-256 checksum does not match the archive bytes.");

  const unpacked = join(scratch, "unpacked");
  run("python3", ["-I", extractor, snapshot, unpacked], scratch, "archive_invalid");
  const staged = join(scratch, "staged");
  // Preserve the deleted installer's stage checks and failure codes
  // (stage_destination_invalid here; artifact_incompatible, artifact_missing,
  // stage_conflict, stage_busy and stage_io bubble up from stageArtifact and
  // its complete inspection). Passing `true` keeps the complete validation
  // (packaged files, production dependencies and every managed Herdr file)
  // that the old stage command performed.
  const parent = dirname(staged);
  const parentStat = inspectPath(parent, "directory", { code: "stage_destination_invalid" });
  if (parentStat.uid !== process.geteuid() || (parentStat.mode & 0o022) !== 0) {
    fail("stage_destination_invalid", "The destination parent must be owned by and writable only by the publishing user.");
  }
  const { artifact } = stageArtifact(unpacked, staged, (path) => inspectArtifact(path, true));
  const { version, digest } = artifact;
  if (basename(archive) !== archiveName(version)) {
    fail("archive_version_mismatch", "Archive basename does not match the staged package version.");
  }
  if (smoke) {
    const workDir = join(scratch, "smoke");
    mkdirSync(workDir, { mode: 0o700 });
    const { smokeStagedRelease } = await import("./waystation-release-smoke.mjs");
    await smokeStagedRelease(staged, workDir);
  }
  return { status: smoke ? "smoked" : "validated", artifact: { version, digest }, archive, checksum, sha256 };
}

function copyHerdr(payload) {
  const tracked = run("git", ["ls-files", "-z", "--", ...herdrSources], checkout, "herdr_inventory_failed");
  for (const path of tracked.split("\0").filter(Boolean)) {
    if (!herdrSources.includes(path)) {
      fail("herdr_inventory_failed", "Unexpected path in the tracked Herdr payload.");
    }
    const source = join(checkout, path);
    inspectPath(source, "file", { code: "herdr_inventory_failed" });
    const destination = join(payload, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
  }
}

function makeAppBinsExecutable(app) {
  const { bin } = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  // Older artifacts remain installable; only the authority needs this CLI.
  const commands = { ...appBins };
  if (Object.hasOwn(bin ?? {}, "waystation-magazine")) commands["waystation-magazine"] = "./bin/waystation-magazine.mjs";
  for (const [command, relativePath] of Object.entries(commands)) {
    if (bin?.[command] !== relativePath) fail("manifest_invalid", `Unexpected package bin for ${command}.`);
    const path = join(app, relativePath);
    inspectPath(path, "file", { code: "manifest_invalid" });
    chmodSync(path, 0o755);
  }
}

function publishLocally(output, archive, checksum) {
  if (!cleanAbsolute(output)) fail("output_invalid", "Expected a clean absolute output directory.");
  inspectPath(dirname(output), "directory", { code: "output_invalid" });
  try {
    mkdirSync(output, { mode: 0o755 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  inspectPath(output, "directory", { code: "output_invalid" });

  const temporary = mkdtempSync(join(output, ".release-"));
  const paths = [archive, checksum].map((path) => [path, join(temporary, basename(path)), join(output, basename(path))]);
  const linked = [];
  try {
    for (const [source, work] of paths) copyFileSync(source, work, constants.COPYFILE_EXCL);
    for (const [, work, destination] of paths) {
      linkSync(work, destination);
      linked.push(destination);
    }
  } catch (error) {
    for (const destination of linked) unlinkSync(destination);
    if (error.code === "EEXIST") fail("output_exists", "A release archive or checksum already exists at the output path.");
    throw error;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return paths.map(([, , destination]) => destination);
}

async function build(output, work) {
  const { name, version } = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
  if (name !== "the-waystation" || typeof version !== "string" || !versionPattern.test(version)) {
    fail("manifest_invalid", "Expected a versioned the-waystation npm package.");
  }
  const payload = join(work, "payload");
  const app = join(payload, "app");
  mkdirSync(app, { recursive: true });
  run("npm", ["pack", "--ignore-scripts", "--pack-destination", work], checkout, "npm_pack_failed");
  run("tar", ["-xzf", join(work, `${name}-${version}.tgz`), "--directory", app, "--strip-components=1",
    "--no-same-owner", "--no-same-permissions"], work, "npm_unpack_failed");
  const lock = join(app, "package-lock.json");
  const checkoutLock = join(checkout, "package-lock.json");
  inspectPath(checkoutLock, "file", { code: "manifest_invalid" });
  copyFileSync(checkoutLock, lock, constants.COPYFILE_EXCL);
  run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], app, "npm_ci_failed");
  unlinkSync(lock);
  rmSync(join(app, "node_modules", ".package-lock.json"), { force: true });
  makeAppBinsExecutable(app);
  copyHerdr(payload);

  const archive = join(work, archiveName(version));
  const checksum = `${archive}.sha256`;
  run("tar", ["--format=gnu", "--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner",
    "--hard-dereference", "-czf", archive, "--directory", payload, "app", "herdr"], work, "archive_build_failed");
  writeFileSync(checksum, `${await archiveDigest(archive)}  ${basename(archive)}\n`, { flag: "wx" });
  const result = await validate(archive, checksum, work, false);
  const [publishedArchive, publishedChecksum] = publishLocally(output, archive, checksum);
  return { ...result, status: "built", archive: publishedArchive, checksum: publishedChecksum };
}

async function main() {
  const { command, output, archive, checksum } = parse(process.argv.slice(2));
  // Keep room for the smoke test's Unix socket, independently of the checkout
  // or output path. mkdtemp creates this workspace with mode 0700.
  const scratch = mkdtempSync(join(realpathSync("/tmp"), "ws-release-"));
  try {
    if (/\s/.test(scratch) || Buffer.byteLength(join(scratch, "smoke/run/w/s")) > 107) {
      fail("scratch_invalid", "The release workspace path is unsuitable for the smoke test.");
    }
    return command === "build" ? await build(output, scratch) :
      await validate(archive, checksum, scratch, command === "smoke");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().then((result) => console.log(JSON.stringify(result))).catch((error) => {
  console.log(JSON.stringify({ errors: [{ code: error.code ?? "release_failed", path: error.path ?? null,
    message: error.message }] }));
  process.exitCode = 1;
});
