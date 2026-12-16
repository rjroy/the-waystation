import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { magazineDigest, magazineEvidenceAuthority } from "../src/magazine-investigation.mjs";
import {
  addMagazineIllustration, copy, fixturePng, magazineAddress, magazineBundle, magazineReaderPage,
  magazineScope, portfolio, privateSentinel,
} from "./herdr-wick-magazine-fixtures.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";
import { approvedProvider, charge, editorialPortfolio, guide, knowledgeSecret } from "./wick-magazine-editorial-fixtures.mjs";

const exec = promisify(execFile);
const entry = (path) => fileURLToPath(new URL(path, import.meta.url));
const adapter = entry("../bin/waystation-herdr.mjs");
const operator = entry("../bin/waystation-magazine.mjs");
const daemon = entry("./wick-magazine-press-daemon.mjs");
const probeModule = entry("./wick-magazine-press-probe.mjs");
const day = 86_400_000;
const active = new Set(["queued", "paused", "running", "survey", "selection", "commissions", "edit", "preflight", "commit"]);

async function until(read, description, timeout = 8_000) {
  const end = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(20);
  } while (performance.now() < end);
  assert.fail(`Timed out waiting for ${description}`);
}

function post({ socketPath, url, ca }, path, body) {
  return new Promise((resolve, reject) => {
    const options = {
      ...(url ? { ca } : { socketPath, path }),
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(4_000),
    };
    const receive = async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch (error) { reject(error); }
    };
    const req = url ? httpsRequest(new URL(path, url), options, receive) : request(options, receive);
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

function fixture(t) {
  const cleanup = [];
  const f = editorialPortfolio({ after: (close) => cleanup.push(close) }, { includeOutside: false });
  const { dir, profile } = f;
  const resources = { after: (close) => cleanup.push(close) };
  const clock = join(dir, "clock");
  let now = Date.now();
  const setTime = (value) => {
    now = value;
    writeFileSync(`${clock}.next`, String(value));
    renameSync(`${clock}.next`, clock);
  };
  const eventsFile = join(dir, "events");
  writeFileSync(eventsFile, "");
  setTime(now);
  const events = (type) => readFileSync(eventsFile, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line)).filter(({ event }) => !type || event === type);
  t.after(async () => {
    try {
      const closing = await Promise.allSettled(cleanup.slice(1).reverse().map(async (close) => close()));
      const errors = closing.filter(({ status }) => status === "rejected").map(({ reason }) => reason);
      if (errors.length) throw new AggregateError(errors, "disposable listeners and subprocesses did not clean up");
      assert.deepEqual(events("fixture-error"), [], "no runner assertion failed inside the disposable service");
    } finally {
      await cleanup[0]();
    }
  });
  mkdirSync(join(profile.XDG_CONFIG_HOME, "herdr-app"), { recursive: true, mode: 0o700 });
  const shims = join(dir, "shims");
  mkdirSync(shims);
  // Delay a single real checkout Git invocation below the investigation timeout.
  writeFileSync(join(shims, "git"), `#!/bin/sh
fixture="$(dirname "$0")/.."
case " $* " in
  *" ls-files "*) if mv -f -- "$fixture/slow-next-git" "$fixture/slow-git-start" 2>/dev/null; then
    sleep 0.70
    : > "$fixture/slow-git-end"
  fi ;;
esac
exec /usr/bin/git "$@"
`, { mode: 0o700 });

  function set(name, enabled = true) {
    if (enabled) writeFileSync(join(dir, name), "");
    else rmSync(join(dir, name), { force: true });
  }
  async function launch(name, { enabled = true, model = approvedProvider.model, probe = false, forkProbe = false } = {}) {
    if (enabled) assert.ok(existsSync(operator), "Missing authority-local magazine commission/status/cancel CLI");
    const socketPath = join(dir, `${name}.sock`);
    const operatorSocket = join(dir, `${name}-op.sock`);
    const env = { ...profile, PATH: `${shims}:${profile.PATH}`, WAYSTATION_WICK_MODEL: model,
      ...(probe || forkProbe ? { WS_PRESS_PROBE_DIR: dir } : {}),
      ...(forkProbe ? { NODE_OPTIONS: `--import=${probeModule}` } : {}) };
    const args = [...(probe && !forkProbe ? ["--import", probeModule] : []), daemon, dir, socketPath, operatorSocket, enabled ? "on" : "off"];
    const child = spawn(process.execPath, args, {
      cwd: f.dashboardDirectory, env, stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "", exit;
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-20_000); });
    const finished = new Promise((resolve) => {
      child.once("close", (code, signal) => { exit = { code, signal }; resolve(exit); });
      child.once("error", (error) => { exit = { error }; resolve(exit); });
    });
    async function stop(signal = "SIGKILL") {
      if (!exit) child.kill(signal);
      return finished;
    }
    resources.after(() => stop());
    await until(async () => {
      assert.equal(exit, undefined, `The disposable service exited before /v1/work: ${stderr}`);
      try { return (await post({ socketPath }, "/v1/work", { project: "alpha" })).status === 200; }
      catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
        return false;
      }
    }, "the real daemon to serve work");
    const https = await startHttpsFixture(resources, dir, { socket: socketPath });
    if (enabled) {
      const socket = statSync(operatorSocket);
      assert.equal(socket.isSocket(), true);
      assert.equal(socket.mode & 0o777, 0o600, "separate operator socket is owner-only");
    } else assert.equal(existsSync(operatorSocket), false, "generation is opt-in");
    async function read(operation, params = {}, project) {
      const { stdout } = await exec(process.execPath, [adapter, JSON.stringify({
        url: https.url, operation, params, ...(project ? { project } : {}),
      })], { cwd: dir, env: { ...profile, NODE_EXTRA_CA_CERTS: https.caFile }, timeout: 5_000 });
      return JSON.parse(stdout);
    }
    async function command(operation, input) {
      const command = exec(process.execPath, [operator, operation], {
        cwd: dir, env: { ...profile, WAYSTATION_MAGAZINE_SOCKET: operatorSocket }, timeout: 5_000,
      });
      command.child.stdin.on("error", () => { /* The command's own error is reported below. */ });
      command.child.stdin.end(JSON.stringify(input));
      const { stdout } = await command;
      const payload = JSON.parse(stdout);
      assert.ok(typeof payload.job?.id === "string", `${operation}: ${stdout}`);
      return payload.job;
    }
    return {
      read, command, finished: () => until(() => exit, `service crash:\n${stderr}`), stop,
      rawOperator: (operation, body) => post({ socketPath: operatorSocket }, `/${operation}`, body),
      remote: (path, body) => post(https, path, body),
      submit: (requestId, options = {}) => command("commission", {
        requestId, deadline: now + 300_000, authorization: f.authorization(options),
      }),
      terminal: ({ id }) => until(async () => {
        const job = await command("status", { jobId: id });
        return active.has(job.status) ? null : job;
      }, `job ${id} to reach a terminal status`, 15_000),
    };
  }
  return { f, dir, launch, set, setTime, now: () => now, events };
}

function success(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.result;
}
function denied(reply) {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, "edition_unavailable", JSON.stringify(reply));
  assert.equal(reply.result, undefined);
}

const manifest = async (service, editionId) => success(await service.read("magazine.manifest",
  editionId ? { editionId } : {})).manifest;
const addressFor = (manifest, index = 0) => magazineAddress({
  editionId: manifest.editionId, storyId: manifest.stories[index].storyId, ...manifest.stories[index].pages[0],
});

// Seed committed reader input directly. This slice must not depend on an
// editorial assignment, a raster generator, or the production publication path.
function seedMagazineIssues(store, fixtures) {
  const directory = join(dirname(store), `.${basename(store)}.magazine`);
  mkdirSync(directory, { mode: 0o700 });
  const entries = fixtures.map(({ bundle, kind }, index) => {
    const { editionId, publishedAt, scope } = bundle.manifest;
    const json = JSON.stringify(bundle);
    writeFileSync(join(directory, `issue-${editionId}.json`), json, { mode: 0o600 });
    return {
      editionId, publishedAt, bytes: Buffer.byteLength(json), digest: magazineDigest(bundle),
      jobId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, project: scope.project, kind,
      binding: magazineEvidenceAuthority(store, scope, [], undefined, { exactScope: true }).binding,
    };
  });
  writeFileSync(join(directory, "head.json"), JSON.stringify({ version: 1, entries, digest: magazineDigest(entries) }),
    { mode: 0o600 });
}

async function published(service, job) {
  const completed = await service.terminal(job);
  assert.equal(completed.status, "published", JSON.stringify(completed));
  const edition = await manifest(service);
  assert.equal(completed.editionId, edition.editionId);
  assert.deepEqual(edition.scope, magazineScope);
  assert.deepEqual(edition.stories.map(({ title }) => title), [copy.short, copy.feature]);
  return edition;
}

test("magazine reads work with the press off, and neither ingress nor Herdr can commission a job", { timeout: 25_000 }, async (t) => {
  const f = fixture(t);
  const service = await f.launch("off", { enabled: false });
  const response = success(await service.read("magazine.manifest"));
  assert.deepEqual(response, { scope: magazineScope, manifest: null });
  for (const op of ["commission", "status", "cancel", "pause", "resume"]) {
    assert.equal((await service.remote(`/v1/wick/magazine/${op}`, {
      requestId: "ingress-should-not-dispatch", authorization: f.f.authorization(),
    })).status, 404);
    assert.equal((await service.read(`magazine.${op}`)).ok, false);
  }
  assert.deepEqual(f.events("inference"), []);
  assert.deepEqual(f.events("dashboard"), [], "empty magazine must not create a Dashboard edition");
});

test("magazine raster reaches the private native cache only after an exact authorized read", { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const legacy = magazineBundle();
  const illustrated = magazineBundle({ number: 21 });
  const bytes = fixturePng({ width: 700, height: 700, level: 0 });
  const cover = addMagazineIllustration(illustrated, 0, { bytes, width: 700, height: 700 });
  const story = addMagazineIllustration(illustrated, 1);
  const corrupt = magazineBundle({ number: 22 });
  const corruptCover = addMagazineIllustration(corrupt, 0);
  corruptCover.illustrationBytes = fixturePng({ tone: 37 }).toString("base64");
  f.setTime(corrupt.manifest.publishedAt + 100);
  seedMagazineIssues(f.f.store, [
    { bundle: corrupt, kind: "standalone" },
    { bundle: illustrated, kind: "published" },
    { bundle: legacy, kind: "published" },
  ]);
  const service = await f.launch("raster", { enabled: false });
  assert.deepEqual(await manifest(service), illustrated.manifest);

  const coverAddress = magazineAddress(cover);
  const onWire = await service.remote("/v1/wick/magazine/page", coverAddress);
  assert.equal(onWire.status, 200);
  assert.deepEqual(onWire.body, cover, "the exact authorized wire response carries the bounded raster");
  assert.ok(Buffer.byteLength(JSON.stringify(onWire.body)) < 1024 * 1024);

  const profile = join(f.f.profile.XDG_CONFIG_HOME, "herdr-app");
  async function cached(page, diagramCount) {
    const address = magazineAddress(page);
    const read = success(await service.read("magazine.page", address));
    assert.deepEqual(read, magazineReaderPage(page), "the native page gets a descriptor, not embedded bytes");
    const reply = success(await service.read("magazine.graphics", address));
    assert.deepEqual(magazineAddress(reply), address);
    assert.deepEqual(reply.scope, page.scope);
    assert.equal(reply.releasable, true);
    assert.equal(reply.assets.length, diagramCount, "raster illustration is independent of the SVG diagram indices");
    for (const { path } of reply.assets) assert.match(readFileSync(join(profile, path), "utf8"), /<svg\b/);
    const { path } = reply.illustration;
    assert.deepEqual(reply.illustration, { digest: page.illustration.digest, path });
    assert.match(path, /^wick-assets\/[0-9a-f]{64}\.png$/);
    const file = join(profile, path);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(file), Buffer.from(page.illustrationBytes, "base64"), "cache the verified PNG bytes");
    return file;
  }
  const coverFile = await cached(cover, 0);
  await cached(story, 1);

  const legacyAddress = magazineAddress(legacy.pages[1]);
  assert.deepEqual(success(await service.read("magazine.page", legacyAddress)), legacy.pages[1]);
  const oldGraphics = success(await service.read("magazine.graphics", legacyAddress));
  assert.equal(oldGraphics.illustration, undefined);
  assert.equal(oldGraphics.assets.length, 1);

  for (const address of [
    { ...coverAddress, editionId: legacy.manifest.editionId },
    { ...coverAddress, storyId: story.storyId, pageId: story.pageId },
    { ...coverAddress, digest: "f".repeat(64) },
    magazineAddress(corruptCover),
  ]) denied(await service.read("magazine.graphics", address));
  denied(await service.read("magazine.page", magazineAddress(corruptCover)));
  denied(await service.read("magazine.graphics", coverAddress, "alpha"));

  // A same-length local replacement must not be handed to the native loader.
  writeFileSync(coverFile, Buffer.alloc(bytes.length));
  const tampered = await service.read("magazine.graphics", coverAddress);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.error.code, "graphics_unavailable");
  success(await service.read("magazine.releaseGraphics", coverAddress));
  assert.equal(existsSync(coverFile), false);
  const warm = await cached(cover, 0);
  f.f.revokeProject("beta");
  denied(await service.read("magazine.graphics", coverAddress));
  assert.equal(existsSync(warm), false, "a warmed raster cache does not bypass changed scope");
  assert.deepEqual(f.events("inference"), []);
});

test("serial authority-local publication, exact-address replay and local graphics survive a read-only restart", { timeout: 85_000 }, async (t) => {
  const f = fixture(t);
  const service = await f.launch("write");
  assert.equal(await manifest(service), null);
  assert.equal((await service.remote("/v1/wick/magazine/commission", {
    requestId: "enabled-public-probe", deadline: f.now() + 300_000, authorization: f.f.authorization(),
  })).status, 404, "the writer flag must not expose commissioning through ingress");
  f.set("hold-pitch");
  const [first, duplicate] = await Promise.all([service.submit("first"), service.submit("first")]);
  assert.equal(duplicate.id, first.id, "duplicate requests attach to the same durable job");
  await until(() => f.events("inference").length === 1, "first pitch inference");
  const dashboard = success(await service.read("dashboard.refresh", { requestId: "c6cc43df-8033-46c4-85a2-32e9ba2dd1db", trigger: "manual" }));
  assert.notEqual(dashboard.status, "started", "magazine and Dashboard share the active slot");
  assert.deepEqual(f.events("dashboard"), []);
  f.set("hold-pitch", false);
  const firstEdition = await published(service, first);
  const firstAddress = addressFor(firstEdition);
  const firstPage = success(await service.read("magazine.page", firstAddress));
  assert.ok(Object.values(firstPage.evidence.sources).some(({ excerpt }) => excerpt.includes(portfolio.alpha.excerpt)));
  const graphics = success(await service.read("magazine.graphics", firstAddress));
  assert.deepEqual(magazineAddress(graphics), firstAddress);
  assert.deepEqual(graphics.scope, magazineScope);
  assert.equal(graphics.assets.length, 1);
  const [{ path }] = graphics.assets;
  assert.match(path, /^wick-assets\/[^/]+\.svg$/);
  const svg = join(f.f.profile.XDG_CONFIG_HOME, "herdr-app", path);
  assert.equal(statSync(svg).mode & 0o777, 0o600);
  assert.match(readFileSync(svg, "utf8"), /<svg\b/);
  assert.equal((await service.remote("/v1/wick/magazine/graphics", firstAddress)).status, 404,
    "the native adapter must get graphics by fetching the authorized page, not by asking the server to write assets");

  f.setTime(f.now() + day);
  f.set("hold-pitch");
  const second = await service.submit("second");
  await until(() => f.events("inference").filter(({ kind }) => kind === "pitch").length === 2, "next issue in production");
  const replacementModel = "fixture-provider/replacement#balanced";
  assert.equal(success(await service.read("settings.update", { wickModel: replacementModel })).wickModel, replacementModel);
  assert.deepEqual(await manifest(service), firstEdition);
  assert.deepEqual(success(await service.read("magazine.page", firstAddress)), firstPage);
  f.set("hold-pitch", false);
  const secondEdition = await published(service, second);
  for (const { provider } of f.events("inference")) assert.deepEqual(provider, approvedProvider);
  assert.notEqual(secondEdition.editionId, firstEdition.editionId);
  assert.deepEqual(await manifest(service, firstEdition.editionId), firstEdition);
  assert.deepEqual(success(await service.read("magazine.page", firstAddress)), firstPage);

  for (const operation of ["magazine.page", "magazine.graphics"]) {
    for (const wrong of [
      { ...firstAddress, editionId: secondEdition.editionId },
      { ...firstAddress, pageId: "d99ed701-4ba7-4c35-9709-284620eb3d06" },
      { ...firstAddress, storyId: firstEdition.stories[1].storyId },
      { ...firstAddress, digest: "f".repeat(64) },
    ]) denied(await service.read(operation, wrong));
    denied(await service.read(operation, firstAddress, "alpha"));
  }
  denied(await service.read("magazine.manifest", { editionId: firstEdition.editionId }, "alpha"));
  const proof = JSON.stringify({ firstEdition, firstPage, graphics });
  for (const privateData of [knowledgeSecret, privateSentinel, approvedProvider.endpoint, "maxCost", "reserveInference"]) {
    assert.ok(!proof.includes(privateData), `public response contained ${privateData}`);
  }

  // Same process and cache, but a retained non-head has expired.
  f.setTime(firstEdition.publishedAt + 7 * day + 1);
  denied(await service.read("magazine.manifest", { editionId: firstEdition.editionId }));
  denied(await service.read("magazine.page", firstAddress));
  denied(await service.read("magazine.graphics", firstAddress));
  assert.deepEqual(await manifest(service), secondEdition);
  assert.deepEqual(f.events("dashboard"), []);
  const legacy = success(await service.read("dashboard.refresh", { trigger: "manual", requestId: "69b4d28b-100e-49e4-9fce-a4842f0c714b" }, "alpha"));
  assert.equal(legacy.status, "started");
  await until(async () => {
    const { status } = success(await service.read("dashboard.wait", { runId: legacy.run.id }, "alpha"));
    if (status === "pending") return false;
    assert.equal(status, "published");
    return true;
  }, "the old V1 chain to publish without the magazine");

  const inferenceCount = f.events("inference").length;
  await service.stop();
  const reader = await f.launch("read-only", { enabled: false });
  assert.deepEqual(await manifest(reader), secondEdition);
  assert.equal(success(await reader.read("dashboard.latest", {}, "alpha")).edition.document.version, 1);
  assert.equal(f.events("inference").length, inferenceCount);
  assert.equal(f.events("dashboard").length, 1);
  const secondAddress = addressFor(secondEdition);
  success(await reader.read("magazine.graphics", secondAddress)); // Warm the new client's cache.
  f.f.revokeProject("beta");
  denied(await reader.read("magazine.manifest", { editionId: secondEdition.editionId }));
  denied(await reader.read("magazine.page", secondAddress));
  denied(await reader.read("magazine.graphics", secondAddress));
});

test("a cancelled or expired job cannot replace the issue; standalone publication has its own address", { timeout: 85_000 }, async (t) => {
  const f = fixture(t);
  const service = await f.launch("operator");
  const saved = await published(service, await service.submit("saved"));
  f.set("hold-pitch");
  const cancelled = await service.submit("cancelled");
  const jobId = cancelled.id;
  await until(() => f.events("inference").filter(({ kind }) => kind === "pitch").length === 2, "cancel target entered inference");
  // An independent scope has to wait for the slot, not overlap with the held pitch.
  const queued = await service.submit("queued", { scope: { project: "alpha", projects: ["alpha"] } });
  assert.notEqual(queued.id, jobId);
  assert.equal((await service.command("pause", { jobId: queued.id })).status, "paused");
  await service.command("cancel", { jobId });
  f.set("hold-pitch", false);
  const stopped = await service.terminal(cancelled);
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.editionId ?? null, null);
  assert.equal((await service.submit("cancelled")).id, jobId);
  assert.deepEqual(await manifest(service), saved);
  assert.equal(f.events("inference").length, 8, "one cancelled pitch and no queued, overlapping or stale assignment");
  f.setTime(f.now() + day);
  await service.command("resume", { jobId: queued.id });
  const expired = await service.terminal(queued);
  assert.ok(["held", "expired", "failed"].includes(expired.status), JSON.stringify(expired));
  assert.equal(f.events("inference").length, 8, "resume must not renew the original deadline");
  assert.deepEqual(await manifest(service), saved);

  f.set("standalone");
  const sketch = await service.terminal(await service.submit("sketch"));
  assert.equal(sketch.status, "standalone", JSON.stringify(sketch));
  assert.notEqual(sketch.editionId, saved.editionId);
  const standalone = await manifest(service, sketch.editionId);
  assert.deepEqual(standalone.stories.map(({ title }) => title), [copy.short]);
  assert.deepEqual(await manifest(service), saved);
  assert.equal(success(await service.read("magazine.page", addressFor(standalone))).editionId, sketch.editionId);

  f.set("standalone", false);
  const before = f.events("inference").length;
  const budget = { ...f.f.authorization().budget, maxAssignments: 1, maxCost: charge.cost };
  const bounded = await service.terminal(await service.submit("bounded", { budget }));
  assert.equal(bounded.status, "held", JSON.stringify(bounded));
  assert.equal(f.events("inference").length, before + 1);
  assert.deepEqual(await manifest(service), saved);
});

test("the durable head, not the job acknowledgement, decides recovery around the atomic switch", { timeout: 100_000 }, async (t) => {
  const f = fixture(t);
  let service = await f.launch("before");
  const saved = await published(service, await service.submit("baseline"));
  f.set("enospc-before-head");
  const diskFull = await service.terminal(await service.submit("disk-full"));
  assert.ok(["held", "failed"].includes(diskFull.status), JSON.stringify(diskFull));
  const unlinked = f.events("before-head").at(-1).editionId;
  assert.ok(unlinked && unlinked !== saved.editionId, "failure happened after building a new immutable issue");
  denied(await service.read("magazine.manifest", { editionId: unlinked }));
  assert.deepEqual(await manifest(service), saved);
  f.set("enospc-before-head", false);

  f.set("hold-head");
  const changing = await service.submit("checkout-changed-before-commit");
  const head = f.f.git("alpha", "rev-parse", "HEAD");
  const staged = await until(() => {
    const { editionId } = f.events("before-head").at(-1);
    return editionId !== unlinked && editionId;
  }, "staging an issue backed by the original checkout evidence");
  f.f.write("alpha", portfolio.alpha.path, `${portfolio.alpha.excerpt}${"\n".repeat(110)}changed untracked tail\n`);
  assert.equal(f.f.git("alpha", "rev-parse", "HEAD"), head);
  f.set("hold-head", false);
  assert.ok(["held", "failed"].includes((await service.terminal(changing)).status));
  denied(await service.read("magazine.manifest", { editionId: staged }));
  assert.deepEqual(await manifest(service), saved);

  f.set("kill-before-head");
  const abandoned = await service.submit("kill-before-head");
  assert.equal((await service.finished()).signal, "SIGKILL");
  const before = f.events("before-head").at(-1).editionId;
  assert.ok(before && before !== unlinked);
  f.set("kill-before-head", false);
  service = await f.launch("after");
  assert.deepEqual(await manifest(service), saved);
  denied(await service.read("magazine.manifest", { editionId: before }));
  assert.equal((await service.command("status", { jobId: abandoned.id })).id, abandoned.id);

  f.set("kill-after-head");
  const committed = await service.submit("kill-after-head");
  assert.equal((await service.finished()).signal, "SIGKILL");
  const after = f.events("after-head").at(-1).editionId;
  assert.ok(after && after !== saved.editionId && after !== before);
  const dispatches = f.events("inference").length;
  f.set("kill-after-head", false);
  service = await f.launch("recovered");
  const duplicate = await service.submit("kill-after-head");
  assert.equal(duplicate.id, committed.id, "retry after losing the publication acknowledgement attaches to the original job");
  const recovered = await published(service, duplicate);
  assert.equal(recovered.editionId, after);
  assert.equal(f.events("inference").length, dispatches, "a committed issue must not be produced again");
  assert.deepEqual(await manifest(service, saved.editionId), saved);
});

test("restart preserves the approved provider and an unknown charge without sending the job to new defaults", { timeout: 55_000 }, async (t) => {
  const f = fixture(t);
  let service = await f.launch("unknown");
  f.set("hold-pitch");
  const job = await service.submit("unknown-outcome");
  const running = await until(() => f.events("inference")[0], "one confirmed disclosure before crash");
  assert.deepEqual(running.provider, approvedProvider);
  assert.equal((await service.stop()).signal, "SIGKILL");
  f.set("hold-pitch", false);
  f.set("provider-unavailable");
  const replacement = "fixture-provider/replacement#balanced";
  service = await f.launch("unknown-restart", { model: replacement });
  assert.equal(success(await service.read("settings.get")).wickModel, replacement);
  const resumed = await service.submit("unknown-outcome");
  assert.equal(resumed.id, job.id);
  const result = await service.terminal(resumed);
  assert.ok(["held", "outcome_unknown"].includes(result.status), JSON.stringify(result));
  assert.deepEqual(result.authorization.provider, approvedProvider);
  assert.equal(result.usage.assignments, 1);
  assert.equal(result.usage.uncertainCost, charge.cost);
  assert.deepEqual(f.events("inference"), [running], "an unknown provider outcome cannot be replayed or sent to replacement");
  assert.equal(await manifest(service), null);
});

test("slow synchronous checkout investigation runs off the foreground read listener", { timeout: 45_000 }, async (t) => {
  const f = fixture(t);
  const service = await f.launch("responsive");
  f.set("slow-investigation");
  const job = await service.submit("slow-read");
  await until(() => existsSync(join(f.dir, "slow-git-start")), "controlled real Git inspection to begin");
  const work = await service.remote("/v1/work", { project: "alpha" });
  assert.equal(work.status, 200, JSON.stringify(work.body));
  assert.equal(existsSync(join(f.dir, "slow-git-end")), false, "work must complete while the real file investigation is still blocked");
  f.set("slow-investigation", false);
  await published(service, job);
});

test("P3-03 unresolved provider reservations survive retention even without a guard binding", { timeout: 65_000 }, async (t) => {
  for (const cancelled of [true, false]) {
    await t.test(cancelled ? "cancelled before binding, killed before settlement" : "provider granted but acknowledgement was lost",
      async (t) => {
        const f = fixture(t);
        const service = await f.launch("unconfirmed");
        if (cancelled) {
          f.set("hold-verification");
          f.set("hold-settlement");
        } else f.set("lose-grant-ack");
        const job = await service.submit("unbound-reservation");
        const run = await until(() => f.events(cancelled ? "verifying-grant" : "grant-created")[0],
          "provider reservation created before any guard binding");
        if (cancelled) {
          assert.equal((await service.command("cancel", { jobId: job.id })).status, "cancelled");
          const settling = await until(() => f.events("settled")[0], "attempted but still blocked settlement");
          assert.equal(settling.runId, run.runId);
          assert.equal(settling.disclosed, false);
        } else {
          assert.ok(["held", "outcome_unknown"].includes((await service.terminal(job)).status));
        }
        assert.deepEqual(f.events("inference"), []);
        assert.equal((await service.stop()).signal, "SIGKILL");

        f.set("hold-verification", false);
        f.set("hold-settlement", false);
        // The provider is still unreachable. No successful reconciliation
        // justifies forgetting the obligation or reusing the request key.
        f.set("provider-unavailable");
        f.setTime(f.now() + 8 * day);
        const recovered = await f.launch("retained");
        const reply = await recovered.command("status", { jobId: job.id });
        const retained = reply.runs.find(({ runId }) => runId === run.runId);
        assert.ok(retained, "the original reservation must remain available for reconciliation");
        assert.ok(retained.maxCost >= charge.cost, "retain at least the possible provider liability");
        assert.notEqual(retained.reservationSettled, true, "no acknowledgement of settlement was received");
        if (cancelled) assert.equal(reply.status, "cancelled");
        assert.equal((await recovered.submit("unbound-reservation")).id, job.id);
        assert.equal(f.events("reservation-attempt").length, 1, "no new reservation for the unresolved request");
        assert.deepEqual(f.events("inference"), []);
        assert.equal(await manifest(recovered), null);
      });
  }
});

function seedPitchIssues(f, count) {
  const issues = Array.from({ length: count }, (_, index) => f.f.issue("create", {
    project: "alpha", type: "task", name: `Fixture repair record ${index + 1}`,
    description: "A controlled issue dependency for magazine verification.",
  }));
  writeFileSync(join(f.dir, "pitch-issues.json"), JSON.stringify(issues.map(({ id, name }) =>
    ({ id, name, project: "alpha" }))));
  return issues;
}

test("P3-04 graceful shutdown during verification resumes from the accepted pitch with the same budget", { timeout: 55_000 }, async (t) => {
  const f = fixture(t);
  seedPitchIssues(f, 1);
  f.set("arm-after-pitch");
  const producer = await f.launch("checkpoint", { probe: true });
  const job = await producer.submit("checkpoint-pitch");
  await until(() => f.events("verification-gated")[0], "issue dependency verification for the next assignment");
  try {
    const pitch = await producer.command("status", { jobId: job.id });
    assert.equal(pitch.usage.cost, charge.cost);
    assert.equal(pitch.usage.assignments, 1);
    assert.deepEqual(pitch.runs.map(({ kind, phase }) => [kind, phase]), [["pitch", "accepted"]]);
    assert.equal(f.events("reservation-attempt").length, 1, "commission has not reserved anything");
    const stopping = producer.stop("SIGTERM");
    await until(() => f.events("shutdown-request")[0], "the production service's shutdown handler");
    f.set("verification-gate", false);
    assert.deepEqual(await stopping, { code: 0, signal: null });
  } finally {
    f.set("arm-after-pitch", false);
    f.set("verification-gate", false);
  }

  const replacement = await f.launch("checkpoint-restart");
  const before = f.events("inference")[0];
  const completed = await replacement.terminal(job);
  assert.equal(completed.status, "published", JSON.stringify(completed));
  const calls = f.events("inference");
  assert.deepEqual(calls.map(({ kind }) => kind), ["pitch", "commission", "article", "article", "review", "review", "select"]);
  assert.deepEqual(calls[0], before, "no duplicate pitch or disclosure");
  assert.equal(completed.usage.assignments, calls.length);
  assert.equal(completed.usage.cost, calls.length * charge.cost);
  const reservation = f.events("reservation-attempt").find(({ runId }) => runId === calls[1].runId);
  assert.equal(reservation?.maxCost, f.f.authorization().budget.maxCost - charge.cost, "remaining budget includes the accepted pitch");
  assert.equal((await manifest(replacement)).editionId, completed.editionId);
});

test("P3-05 commit verifies issue dependencies in bounded passes and lets cancellation fence the pending head", { timeout: 85_000 }, async (t) => {
  const f = fixture(t);
  const issues = seedPitchIssues(f, 5);
  const service = await f.launch("batch", { probe: true });
  f.set("measure-commit");
  const first = await service.submit("measure-batch");
  const saved = await published(service, first);
  assert.deepEqual(f.events("issue-observed").map(({ id }) => id), issues.map(({ id }) => id),
    "each distinct issue is a genuine dependency of the edition");
  const scans = f.events("issue-store-scan").length;

  f.set("arm-commit-gate");
  const pending = await service.submit("cancel-batch");
  const staged = await until(() => f.events("before-head").find(({ editionId }) => editionId !== saved.editionId),
    "a replacement bundle staged but not committed");
  await until(() => f.events("verification-gated")[0], "real issue dependency I/O paused before commit");
  try {
    const cancelled = await service.command("cancel", { jobId: pending.id });
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(f.events("verification-released"), [], "cancellation was acknowledged before the dependency read could finish");
  } finally {
    f.set("verification-gate", false);
    f.set("arm-commit-gate", false);
  }
  // Drain the prior commit path before checking the fence. A replacement
  // worker may instead terminate the cancelled verification immediately.
  const budget = { ...f.f.authorization().budget, maxAssignments: 1, maxCost: charge.cost };
  const drained = await service.terminal(await service.submit("drain-cancelled-commit", { budget }));
  assert.equal(drained.status, "held");
  assert.equal((await service.terminal(pending)).status, "cancelled");
  assert.deepEqual(await manifest(service), saved, "late verification must not install the cancelled head");
  denied(await service.read("magazine.manifest", { editionId: staged.editionId }));

  f.set("hold-head");
  const changing = await service.submit("issue-revised-during-commit");
  const revised = await until(() => f.events("before-head").find(({ editionId }) =>
    editionId !== saved.editionId && editionId !== staged.editionId), "attempt to publish against the original issue revisions");
  try {
    const { id, revision } = issues.at(-1);
    f.f.issue("patch", { id, revision, changes: { description: "The operator revised the source after staging." } });
  } finally {
    f.set("hold-head", false);
  }
  assert.ok(["held", "failed"].includes((await service.terminal(changing)).status));
  assert.deepEqual(await manifest(service), saved, "an updated source revision must still fence a batched commit");
  denied(await service.read("magazine.manifest", { editionId: revised.editionId }));
  // One coherent issue-store pass for preflight, and at most one to fence
  // commit. Targeted verification may avoid a full pass altogether.
  assert.ok(scans <= 2, `${scans} issue-store scans after staging ${issues.length} dependencies`);
});

test("P3-05 distinct admission cannot make the listener wait for a commit worker's store lock", { timeout: 55_000 }, async (t) => {
  const f = fixture(t);
  seedPitchIssues(f, 2);
  const service = await f.launch("admission", { probe: true });
  f.set("arm-commit-gate");
  f.set("watch-admission");
  const committing = await service.submit("locked-verification");
  await until(() => f.events("verification-gated")[0], "commit verifying a real issue file");
  let admission, beforeRelease;
  const distinct = {
    requestId: "distinct-during-verification", deadline: f.now() + 300_000,
    authorization: f.f.authorization({
      scope: { project: "alpha", projects: ["alpha"] }, knowledge: [],
      budget: { ...f.f.authorization().budget, maxAssignments: 1, maxCost: charge.cost },
    }),
  };
  try {
    await assert.rejects(exec("flock", ["-n", "-x", join(f.dir, ".store.waystation.lock"), "/usr/bin/true"]),
      { code: 1 }, "the gate really holds the canonical store lock");
    admission = service.rawOperator("commission", distinct).then(response => ({ response }), error => ({ error }));
    await until(() => f.events("distinct-commission-received")[0], "listener receives the distinct request before control traffic");
    const current = await service.command("status", { jobId: committing.id });
    assert.ok(active.has(current.status));
    assert.equal((await service.command("cancel", { jobId: committing.id })).status, "cancelled");
    beforeRelease = f.events("verification-released");
  } finally {
    f.set("verification-gate", false);
    f.set("arm-commit-gate", false);
  }
  const { response, error } = await admission;
  assert.ifError(error);
  assert.deepEqual(beforeRelease, [], "status and cancel completed while the worker still held the verification gate");
  // A gate and an observed lock call, not a millisecond latency threshold,
  // distinguish a responsive queue from a synchronous flock timeout.
  assert.deepEqual(f.events("listener-lock-wait"), [], "operator admission must never block the listener on this lock");
  if (response.status === 200) {
    assert.ok(response.body.job.id && response.body.job.id !== committing.id, "distinct scope must not attach to the other job");
    const replay = await service.rawOperator("commission", distinct);
    assert.equal(replay.body.job?.id, response.body.job.id, "an accepted request can be reconciled by its stable ID");
  } else {
    assert.ok([409, 429, 503].includes(response.status), `expected queued admission or explicit busy: ${JSON.stringify(response)}`);
    await until(async () => {
      const retry = await service.rawOperator("commission", distinct);
      return retry.status === 200 && retry.body.job?.id;
    }, "the distinct request becomes admissible after the worker releases the lock");
  }
  assert.equal((await service.terminal(committing)).status, "cancelled");
  assert.equal(await manifest(service), null);
});

test("P3-05 knowledge index queries share a bounded commit snapshot without missing review changes", { timeout: 85_000 }, async (t) => {
  const f = fixture(t);
  const tokens = ["violet", "rectangle", "solder", "spring"];
  const paths = tokens.map((token, index) => {
    const path = `workshop/batch-card-${index + 1}.md`;
    f.f.review("dormant", path, `The ${token} repair notation was reviewed.`);
    return path;
  });
  const queries = [
    ...tokens.map((query, index) => ({ query, paths: [paths[index]] })),
    { query: "repair notation", paths },
    { query: "untouched source copy", paths: [guide] },
    { query: "unmatched caption", paths: [] },
  ];
  writeFileSync(join(f.dir, "pitch-knowledge.json"), JSON.stringify(queries));
  const options = { knowledge: [...paths, guide].map(path => ({ project: "dormant", path })) };
  const service = await f.launch("knowledge", { probe: true });
  f.set("measure-knowledge-commit");
  const saved = await published(service, await service.submit("knowledge-snapshot", options));
  assert.deepEqual(f.events("knowledge-index-observed").map(({ query, paths }) => ({ query, paths })), queries);
  const opens = f.events("knowledge-file-open");
  assert.ok(opens.length > 0, "the probe observed actual knowledge opens during commit verification");
  for (const path of opens.map(entry => entry.path)) assert.ok(options.knowledge.some(item => item.path === path));

  f.set("hold-head");
  const pending = await service.submit("knowledge-revised", options);
  const staged = await until(() => f.events("before-head").find(({ editionId }) => editionId !== saved.editionId),
    "a second bundle verified against the original reviewed knowledge and staged for commit");
  try {
    f.f.revokeReview(); // Only a redacted credential changed, but the reviewed digest is invalid.
  } finally {
    f.set("hold-head", false);
  }
  assert.ok(["held", "failed"].includes((await service.terminal(pending)).status));
  assert.deepEqual(await manifest(service), saved);
  denied(await service.read("magazine.manifest", { editionId: staged.editionId }));

  // A background preflight and the final lock-held check may each build one
  // snapshot. Seven query variants must not reopen any item seven times.
  for (const { path } of options.knowledge) {
    const reads = opens.filter(entry => entry.path === path).length;
    assert.ok(reads <= 2, `${path} was opened ${reads} times for one commit`);
  }
});

test("X02 a latest read already pinned to A survives an intervening commit of B", { timeout: 55_000 }, async (t) => {
  const f = fixture(t);
  const service = await f.launch("head-race", { forkProbe: true });
  const a = await published(service, await service.submit("first-head"));
  f.set("hold-head");
  const next = await service.submit("second-head");
  const staged = await until(() => f.events("before-head").find(({ editionId }) => editionId !== a.editionId),
    "B staged without changing the readable head");
  writeFileSync(join(f.dir, "bundle-read-gate"), a.editionId);
  const inFlight = service.read("magazine.manifest").then(response => ({ response }), error => ({ error }));
  try {
    await until(() => f.events("bundle-read-parked").some(({ issue }) => issue === a.editionId),
      "the HTTPS reader selected A and opened its immutable bundle outside the store lock");
    f.set("hold-head", false);
    await until(() => f.events("after-head").some(({ editionId }) => editionId === staged.editionId),
      "the real atomic head switch to B while the A read is parked");
  } finally {
    f.set("hold-head", false);
    f.set("bundle-read-gate", false);
  }
  const { response, error } = await inFlight;
  assert.ifError(error);
  assert.deepEqual(success(response).manifest, a, "recheck committed A instead of reselecting the moving head");
  assert.equal((await published(service, next)).editionId, staged.editionId);
  assert.deepEqual(await manifest(service, a.editionId), a, "A is still committed and authorized after B");
});

test("X03 pause and resume during worker teardown reuse the durable accepted pitch", { timeout: 55_000 }, async (t) => {
  const f = fixture(t);
  seedPitchIssues(f, 1);
  f.set("arm-after-pitch");
  const service = await f.launch("rapid-resume", { probe: true });
  const job = await service.submit("resume-accepted-pitch");
  const jobId = job.id;
  await until(() => f.events("verification-gated")[0], "verification after checkpoint and before the next reservation");
  try {
    const accepted = await service.command("status", { jobId });
    assert.deepEqual(accepted.runs.map(({ kind, phase }) => [kind, phase]), [["pitch", "accepted"]]);
    assert.equal(accepted.usage.cost, charge.cost);
    assert.equal((await service.command("pause", { jobId })).status, "paused");
    f.set("hold-editorial-teardown");
    f.set("verification-gate", false);
    await until(() => f.events("teardown-gated")[0], "the drained editorial worker tears down before returning to the press");
    assert.equal(f.events("reservation-attempt").length, 1, "commission has not been reserved during pause");
    assert.ok(active.has((await service.command("resume", { jobId })).status));
  } finally {
    f.set("arm-after-pitch", false);
    f.set("verification-gate", false);
    f.set("hold-editorial-teardown", false);
  }
  const completed = await service.terminal(job);
  assert.equal(completed.status, "published", JSON.stringify(completed));
  const turns = f.events("inference");
  assert.deepEqual(turns.map(({ kind }) => kind), ["pitch", "commission", "article", "article", "review", "review", "select"]);
  assert.equal(completed.usage.assignments, turns.length);
  assert.equal(completed.usage.cost, turns.length * charge.cost, "resume must not reset consumed spend");
  const commission = f.events("reservation-attempt").find(({ runId }) => runId === turns[1].runId);
  assert.equal(commission?.maxCost, f.f.authorization().budget.maxCost - charge.cost);
});

test("Q01 contended old-head pruning leaves operator controls available and can retry", { timeout: 70_000 }, async (t) => {
  const f = fixture(t);
  const service = await f.launch("prune", { forkProbe: true });
  const issue = await published(service, await service.submit("old-issue"));
  const oldBundle = join(f.dir, ".store.magazine", `issue-${issue.editionId}.json`);
  f.setTime(issue.publishedAt + 8 * day);
  f.set("standalone");
  f.set("hold-after-head");
  const standalone = await service.submit("fresh-standalone");
  await until(() => f.events("after-head").find(({ editionId }) => editionId !== issue.editionId),
    "a different-kind head committed without acknowledging the job");
  assert.ok(existsSync(oldBundle), "the old full issue is still the latest of its kind before revocation");
  f.f.revokeProject("beta");

  // Keep a real canonical flock via a disposable child (no fork beneath flock).
  const locker = spawn("flock", ["--no-fork", "-x", "-w", "4", join(f.dir, ".store.waystation.lock"), process.execPath, "-e", `
    const { existsSync, writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const dir = process.argv[1];
    writeFileSync(join(dir, "maintenance-lock-acquired"), "");
    const until = Date.now() + 12_000;
    const timer = setInterval(() => {
      if (existsSync(join(dir, "maintenance-lock-release"))) clearInterval(timer);
      else if (Date.now() >= until) { clearInterval(timer); process.exitCode = 2; }
    }, 10);
  `, f.dir], { cwd: f.dir, env: f.f.profile, stdio: "ignore" });
  const unlocked = new Promise((resolve, reject) => {
    locker.once("error", reject);
    locker.once("close", (code, signal) => resolve({ code, signal }));
  });
  // Handle startup rejection while waiting for the separate acquired marker.
  void unlocked.catch(() => {});
  try {
    await until(() => existsSync(join(f.dir, "maintenance-lock-acquired")), "external writer owning the store lock");
    f.set("watch-prune");
    f.set("hold-after-head", false);
    await until(() => f.events("prune-lock-result").some(({ status }) => status === 1), "old-head prune encounters the held lock");
    const replay = await service.command("status", { jobId: standalone.id });
    assert.equal(replay.status, "standalone", "maintenance contention must not poison the press or hide durable outcomes");
    assert.ok(existsSync(oldBundle), "no unsafe prune while the lock is held");
  } finally {
    f.set("hold-after-head", false);
    f.set("maintenance-lock-release");
    assert.deepEqual(await unlocked, { code: 0, signal: null });
  }
  f.set("watch-prune", false);
  // A bounded new job gives maintenance its next normal retry opportunity
  // without shortening the production timer or waiting a minute for it.
  const next = await service.submit("after-contended-prune", {
    scope: { project: "alpha", projects: ["alpha"] }, knowledge: [],
    budget: { ...f.f.authorization().budget, maxAssignments: 1, maxCost: charge.cost },
  });
  assert.equal((await service.terminal(next)).status, "held");
  await until(() => !existsSync(oldBundle), "a later maintenance pass removes the revoked old bundle");
  assert.equal((await service.command("status", { jobId: standalone.id })).status, "standalone");
});
