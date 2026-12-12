import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const validator = fileURLToPath(new URL("./waystation-release.mjs", import.meta.url));
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const repoPattern = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i;
const ghTimeout = 120_000;
const ghEnv = { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" };

class PublishError extends Error {}

function fail(message) {
  throw new PublishError(message);
}

function inputs(argv) {
  const usage = "Usage: waystation-publish.mjs --tag <vSEMVER> --archive <path> --checksum <path> [--repo <owner/name>]";
  const options = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!["--tag", "--archive", "--checksum", "--repo"].includes(flag) ||
        options.has(flag) || !value || value.startsWith("--") || /[\x00-\x1f\x7f]/.test(value)) {
      fail(usage);
    }
    options.set(flag, value);
  }
  const tag = options.get("--tag");
  const archiveInput = options.get("--archive");
  const checksumInput = options.get("--checksum");
  if (!tag || !archiveInput || !checksumInput) fail(usage);
  const version = tag.slice(1);
  const match = versionPattern.exec(version);
  if (!tag.startsWith("v") || !match || match[4]?.split(".").some((part) => /^0\d+$/.test(part))) {
    fail("Expected an exact vSEMVER release tag.");
  }
  const repo = options.get("--repo") ?? process.env.GITHUB_REPOSITORY;
  if (!repo || !repoPattern.test(repo) || repo.endsWith("/.") || repo.endsWith("/..") || /[\x00-\x1f\x7f]/.test(repo)) {
    fail("Set an explicit GitHub repository using --repo <owner/name> or GITHUB_REPOSITORY.");
  }
  const archive = resolve(archiveInput);
  const checksum = resolve(checksumInput);
  const archiveName = `the-waystation-${version}.tar.gz`;
  if (basename(archive) !== archiveName || basename(checksum) !== `${archiveName}.sha256`) {
    fail(`Expected assets named ${archiveName} and ${archiveName}.sha256 for ${tag}.`);
  }
  return { tag, version, prerelease: match[4] !== undefined, repo, archive, checksum };
}

function command(binary, args, { cwd, env, timeout, failure }) {
  const result = spawnSync(binary, args, {
    cwd, env, timeout, killSignal: "SIGKILL", encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) fail(failure);
  return result.stdout;
}

function json(text, failure) {
  try {
    return JSON.parse(text);
  } catch {
    fail(failure);
  }
}

function gh(args, failure, cwd) {
  return command("gh", args, { cwd, env: ghEnv, timeout: ghTimeout, failure });
}

function api(args) {
  return ["api", "--hostname", "github.com", ...args];
}

function validate(archive, checksum, version, sha256, label) {
  const failure = `${label} failed local archive/checksum validation.`;
  const result = json(command(process.execPath, [
    validator, "validate", "--archive", archive, "--checksum", checksum,
  ], { timeout: 300_000, failure }), failure);
  if (result?.status !== "validated" || result.sha256 !== sha256 || typeof result.artifact?.version !== "string") {
    fail(failure);
  }
  if (result.artifact.version !== version) fail(`${label} package version does not match the release tag.`);
}

async function capture(source, output, size) {
  let bytes = 0;
  const hash = createHash("sha256");
  const limit = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > size) return done(new Error("Asset exceeds expected size."));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(source, limit, createWriteStream(output, { flags: "wx", mode: 0o600 }));
  if (bytes !== size) throw new Error("Asset is shorter than expected.");
  return { path: output, size, sha256: hash.digest("hex") };
}

async function snapshot(source, directory) {
  const name = basename(source);
  try {
    const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || !Number.isSafeInteger(info.size)) fail("Expected a regular file.");
      return await capture(file.createReadStream(), join(directory, name), info.size);
    } finally {
      await file.close();
    }
  } catch {
    fail(`Cannot copy local asset ${name} for validation.`);
  }
}

function releasesForTag(root, tag) {
  const failure = "Cannot establish release state from GitHub.";
  const pages = json(gh(api(["--paginate", "--slurp", root]), failure), failure);
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) fail(failure);
  const releases = pages.flat();
  if (releases.some((release) => typeof release?.tag_name !== "string")) fail(failure);
  return releases.filter((release) => release.tag_name === tag);
}

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function identifyDraft(matches, names) {
  const [release] = matches;
  if (matches.length !== 1 || release.draft !== true || !validId(release.id) ||
      !Array.isArray(release.assets) || release.assets.length !== names.length) {
    fail("Cannot identify a unique draft with the expected uploaded assets.");
  }
  const ids = names.map((name) => {
    const matches = release.assets.filter((asset) => asset?.name === name);
    if (matches.length !== 1 || !validId(matches[0].id)) fail(`Cannot identify the uploaded asset ${name}.`);
    return matches[0].id;
  });
  if (new Set(ids).size !== ids.length) fail("GitHub returned duplicate uploaded asset IDs.");
  return { id: release.id, ids };
}

async function download(root, id, original, directory) {
  const name = basename(original.path);
  const child = spawn("gh", api([`${root}/assets/${id}`, "-H", "Accept: application/octet-stream"]), {
    env: ghEnv, stdio: ["ignore", "pipe", "ignore"], timeout: ghTimeout, killSignal: "SIGKILL",
  });
  const exit = new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolveExit();
      else reject(new Error("GitHub asset download failed."));
    });
  });
  const bytes = capture(child.stdout, join(directory, name), original.size);
  let received;
  try {
    [received] = await Promise.all([bytes, exit]);
  } catch {
    child.kill("SIGKILL");
    await Promise.allSettled([bytes, exit]);
    fail(`Cannot download the expected bytes for ${name}.`);
  }
  if (received.sha256 !== original.sha256) fail(`Downloaded asset ${name} differs from the upload.`);
  return received;
}

async function publish(options, scratch) {
  const { repo, tag, version, prerelease } = options;
  const inputs = join(scratch, "inputs");
  const downloaded = join(scratch, "downloaded");
  mkdirSync(inputs, { mode: 0o700 });
  mkdirSync(downloaded, { mode: 0o700 });
  const archive = await snapshot(options.archive, inputs);
  const checksum = await snapshot(options.checksum, inputs);
  validate(archive.path, checksum.path, version, archive.sha256, "Input artifact");

  const root = `repos/${repo}/releases`;
  if (releasesForTag(root, tag).length) fail(`A release already exists for ${tag} in ${repo}; nothing was changed.`);

  const names = [basename(archive.path), basename(checksum.path)];
  let phase = "create";
  try {
    // Only pass basenames: gh interprets '#' in an upload argument as an asset label.
    gh([
      "release", "create", tag, ...names, "--draft", "--verify-tag", "--repo", repo,
      ...(prerelease ? ["--prerelease"] : []),
      "--title", tag, "--notes", `Waystation ${version} packaged artifact.`,
    ], `Cannot create the draft release for ${tag} in ${repo}.`, inputs);
    phase = "verify";
    const { id, ids } = identifyDraft(releasesForTag(root, tag), names);
    const remoteArchive = await download(root, ids[0], archive, downloaded);
    const remoteChecksum = await download(root, ids[1], checksum, downloaded);
    validate(remoteArchive.path, remoteChecksum.path, version, remoteArchive.sha256, "Downloaded artifact");

    phase = "promote";
    const failure = `Cannot confirm publication of ${tag} in ${repo}.`;
    const promoted = json(gh(api(["--method", "PATCH", `${root}/${id}`, "-F", "draft=false"]), failure), failure);
    if (promoted?.id !== id || promoted.tag_name !== tag || promoted.draft !== false) fail(failure);
    return { status: "published", repo, tag, releaseId: id };
  } catch (error) {
    const guidance = {
      create: "Check GitHub for a partial draft before retrying.",
      verify: "The draft was left unpublished; the publisher did not delete it or the tag.",
      promote: "Promotion was requested; check the release status on GitHub before retrying.",
    };
    fail(`${error instanceof PublishError ? error.message : "Release publication failed."} ${guidance[phase]}`);
  }
}

let scratch;
try {
  const options = inputs(process.argv.slice(2));
  scratch = mkdtempSync(join(tmpdir(), "waystation-publish-"));
  console.log(JSON.stringify(await publish(options, scratch)));
} catch (error) {
  console.error(error instanceof PublishError ? error.message : "Cannot prepare publication work files.");
  process.exitCode = 1;
} finally {
  if (scratch) {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      console.error("Cannot remove private publication work files.");
    }
  }
}
