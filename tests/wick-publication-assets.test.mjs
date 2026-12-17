import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serviceMagazine } from "../src/service-client.mjs";
import { magazineAddress, sealMagazinePage } from "./herdr-wick-magazine-fixtures.mjs";
import { evidence, sourceId } from "./herdr-wick-publication-fixtures.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";

const adapter = fileURLToPath(new URL("../bin/waystation-herdr.mjs", import.meta.url));
const exec = promisify(execFile);
const editionId = "33333333-3333-4333-8333-333333333333";
const otherEditionId = "44444444-4444-4444-8444-444444444444";
const alpha = { project: "alpha", projects: ["alpha"] };
const portfolio = { project: null, projects: ["alpha"] };
const caption = "Fixture caption stays native.";
const alt = "Fixture text equivalent stays native.";
const fill = "#125abc";
const assetName = /^wick-assets\/[0-9a-f]{64}\.svg(?![\s\S])/;

function pageResponse(scope = alpha, { count = 1, color = fill, pageId = "diagram" } = {}) {
  return sealMagazinePage({
    scope,
    editionId, storyId: "field-notes", pageId,
    document: {
      version: 2,
      children: Array.from({ length: count }, (_, index) => ({
        type: "figure", caption, alt, refs: [sourceId], width: 80, height: 40,
        marks: [{ type: "rect", x: index + 1, y: 2, width: 10, height: 7, fill: color }],
      })),
    },
    evidence,
  });
}

const address = magazineAddress(pageResponse());

async function fixture(t, { defaultProfile = false, useXdgConfig = !defaultProfile } = {}) {
  const cwd = await mkdtemp("/tmp/opencode/ws-wick-assets-");
  const disposers = [];
  t.after(async () => {
    try {
      for (const close of disposers.reverse()) await close();
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await assert.rejects(access(cwd), { code: "ENOENT" });
    }
  });
  const appHome = defaultProfile ? join(cwd, ".config", "herdr-app") : join(cwd, "app");
  const assetDir = join(appHome, "wick-assets");
  const xdgConfigHome = join(cwd, "config");
  await mkdir(appHome, { recursive: true, mode: 0o700 });
  const requests = [];
  let response = { body: pageResponse() };
  const { url, caFile } = await startHttpsFixture({ after: (close) => disposers.push(close) }, cwd, {
    async handler(req, res) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      let body;
      try { body = JSON.parse(text); }
      catch { body = text; }
      requests.push({ method: req.method, path: req.url, body });
      res.writeHead(response.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(response.body));
    },
  });

  async function invoke(action, {
    project = alpha.project, params = address, root = defaultProfile ? undefined : appHome,
  } = {}) {
    const request = { url, project: project ?? undefined, operation: `magazine.${action}`, params };
    const env = {
      PATH: process.env.PATH, HOME: cwd,
      ...(useXdgConfig ? { XDG_CONFIG_HOME: xdgConfigHome } : {}),
      XDG_CACHE_HOME: join(cwd, "cache"), XDG_DATA_HOME: join(cwd, "data"),
      XDG_STATE_HOME: join(cwd, "state"), XDG_RUNTIME_DIR: cwd, TMPDIR: cwd,
      ...(root === undefined ? {} : { HERDR_APP_HOME: root }), NODE_EXTRA_CA_CERTS: caFile,
      WAYSTATION_MODE: "local", WAYSTATION_URL: "not-an-origin", WAYSTATION_PROJECT: "ambient",
    };
    const { stdout, stderr, code = 0 } = await exec(process.execPath, [adapter, JSON.stringify(request)], {
      cwd, env, timeout: 8_000, killSignal: "SIGKILL",
    }).catch((error) => {
      if (typeof error.code !== "number") throw error;
      return error;
    });
    let reply;
    assert.doesNotThrow(() => { reply = JSON.parse(stdout); },
      `${request.operation} did not emit a JSON envelope (exit ${code}): ${stderr || stdout}`);
    if (reply?.ok === true) assert.equal(code, 0, stderr);
    return reply;
  }

  return {
    cwd, appHome, assetDir, xdgConfigHome, requests, url,
    graphics: (options) => invoke("graphics", options),
    releaseGraphics: (options) => invoke("releaseGraphics", options),
    sweepGraphics: (options) => invoke("sweepGraphics", options),
    replyWith: (next) => { response = next; },
  };
}

const lookup = (project = alpha.project, params = address) => ({
  method: "POST",
  path: "/v1/wick/magazine/page",
  body: { ...params, ...(project === null ? {} : { project }) },
});

function assets(reply, scope, count, params = address) {
  assert.equal(reply?.ok, true, JSON.stringify(reply));
  const mappings = reply.result?.assets;
  assert.ok(Array.isArray(mappings), "expected a batch of asset mappings");
  assert.equal(mappings.length, count);
  const paths = mappings.map(({ path }) => path);
  for (const path of paths) assert.match(path, assetName);
  assert.deepEqual(reply, {
    ok: true, result: { scope, ...params, releasable: true, assets: paths.map((path, index) => ({ index, path })) },
  });
  return paths;
}

function denied(reply) {
  assert.equal(reply?.ok, false, JSON.stringify(reply));
  assert.deepEqual(Object.keys(reply).sort(), ["error", "ok"]);
  assert.match(reply.error?.code ?? "", /\S/);
  assert.match(reply.error?.message ?? "", /\S/);
  assert.ok(!JSON.stringify(reply).includes(caption), "failure exposed page content");
}

async function assertAsset(f, path, { x = 1, color = fill } = {}) {
  const file = join(f.appHome, path);
  const stat = await lstat(file);
  assert.ok(stat.isFile(), `${path} must be a regular file, not a symlink`);
  assert.equal(stat.uid, process.getuid());
  assert.equal(stat.mode & 0o177, 0, `${path} must be private and non-executable`);
  const svg = await readFile(file, "utf8");
  const match = /^(?:<\?xml[^?]*\?>\s*)?<svg(\s[^<>]*)>\s*<rect(\s[^<>]*?)(?:\/>|>\s*<\/rect>)\s*<\/svg>$/.exec(svg.trim());
  assert.ok(match, "expected an SVG containing only the fixture rectangle");
  const [, root, rect] = match;
  assert.match(root, /\bxmlns=(["'])http:\/\/www\.w3\.org\/2000\/svg\1/);
  assert.doesNotMatch(`${root} ${rect}`, /\b(?:href|style|on\w+)\s*=|url\s*\(/i);
  for (const [name, value] of Object.entries({ x, y: 2, width: 10, height: 7, fill: color })) {
    assert.match(rect, new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])${value}\\1`));
  }
  assert.ok(!svg.includes(caption) && !svg.includes(alt), "native text must not enter the SVG");
  return svg;
}

async function cacheEntries(f) {
  const entries = await readdir(f.assetDir).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  return entries.sort();
}

test("graphics writes to the default Herdr profile when HERDR_APP_HOME and XDG_CONFIG_HOME are unset",
  { timeout: 20_000 }, async (t) => {
    const f = await fixture(t, { defaultProfile: true });
    const [path] = assets(await f.graphics(), alpha, 1);
    await assertAsset(f, path);
    assert.deepEqual(await cacheEntries(f), [basename(path)]);
    assert.deepEqual(f.requests, [lookup()]);
  });

test("graphics prefers XDG_CONFIG_HOME over HOME and honors an explicit HERDR_APP_HOME",
  { timeout: 30_000 }, async (t) => {
    const f = await fixture(t, { defaultProfile: true, useXdgConfig: true });
    const appHome = join(f.xdgConfigHome, "herdr-app");
    const xdgProfile = { appHome, assetDir: join(appHome, "wick-assets") };
    await mkdir(xdgProfile.appHome, { recursive: true, mode: 0o700 });

    const [path] = assets(await f.graphics(), alpha, 1);
    await assertAsset(xdgProfile, path);
    assert.deepEqual(await readdir(f.appHome), [], "the HOME profile must remain untouched");

    const color = "#af2301";
    const changed = pageResponse(alpha, { color });
    const params = magazineAddress(changed);
    f.replyWith({ body: changed });
    const [overridden] = assets(await f.graphics({ root: f.appHome, params }), alpha, 1, params);
    await assertAsset(f, overridden, { color });
    assert.deepEqual(await cacheEntries(f), [basename(overridden)]);
    assert.deepEqual(await cacheEntries(xdgProfile), [basename(path)]);
    assert.deepEqual(f.requests, [lookup(), lookup(alpha.project, params)]);
  });

for (const [action, params] of [
  ["releaseGraphics", address],
  ["sweepGraphics", { startup: true }],
]) {
  test(`${action} cleans the default Herdr profile when HERDR_APP_HOME is unset`, { timeout: 30_000 }, async (t) => {
    const f = await fixture(t, { defaultProfile: true });
    const [path] = assets(await f.graphics({ root: f.appHome }), alpha, 1);
    await assertAsset(f, path);

    const reply = await f[action]({ params });
    assert.equal(reply?.ok, true, JSON.stringify(reply));
    await assert.rejects(lstat(join(f.appHome, path)), { code: "ENOENT" });
    assert.deepEqual(f.requests, [lookup()]);
  });
}

test("invalid explicit roots do not fall back to the default Herdr profile", { timeout: 35_000 }, async (t) => {
  const f = await fixture(t, { defaultProfile: true });
  for (const root of ["", "relative-profile", join(f.cwd, "missing-profile")]) {
    denied(await f.graphics({ root }));
  }
  assert.deepEqual(await readdir(f.appHome), []);
  assert.deepEqual(f.requests, [lookup(), lookup(), lookup()]);
});

test("graphics writes private SVGs with different names for changed geometry and scope", { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const [first] = assets(await f.graphics(), alpha, 1);
  const before = await assertAsset(f, first);
  const directory = await lstat(f.assetDir);
  assert.ok(directory.isDirectory());
  assert.equal(directory.uid, process.getuid());
  assert.equal(directory.mode & 0o077, 0, "asset directory must be private");

  const color = "#af2301";
  const changedPage = pageResponse(alpha, { color });
  const params = magazineAddress(changedPage);
  f.replyWith({ body: changedPage });
  const [changed] = assets(await f.graphics({ params }), alpha, 1, params);
  assert.notEqual(changed, first);
  const after = await assertAsset(f, changed, { color });
  assert.notEqual(after, before);

  f.replyWith({ body: pageResponse(portfolio, { color }) });
  const [otherScope] = assets(await f.graphics({ project: null, params }), portfolio, 1, params);
  assert.notEqual(otherScope, changed);
  assert.notEqual(otherScope, first);
  await assertAsset(f, otherScope, { color });
  assert.deepEqual(f.requests, [lookup(), lookup(alpha.project, params), lookup(null, params)]);
});

test("a cold or warm 16-figure batch makes one exact lookup and a warm cache cannot bypass denial",
  { timeout: 35_000 }, async (t) => {
    const f = await fixture(t);
    const body = pageResponse(alpha, { count: 16 });
    const params = magazineAddress(body);
    const read = lookup(alpha.project, params);
    f.replyWith({ body });
    const cold = assets(await f.graphics({ params }), alpha, 16, params);
    assert.deepEqual(f.requests, [read]);
    assert.equal(new Set(cold).size, 16);
    await Promise.all(cold.map((path, index) => assertAsset(f, path, { x: index + 1 })));
    assert.deepEqual(await cacheEntries(f), cold.map((path) => basename(path)).sort(), "no temporary files remain");

    assert.deepEqual(assets(await f.graphics({ params }), alpha, 16, params), cold);
    assert.deepEqual(f.requests, [read, read]);

    f.replyWith({ status: 403, body: { error: "project_unavailable" } });
    denied(await f.graphics({ params }));
    assert.deepEqual(f.requests, [read, read, read]);

    f.replyWith({ body: { ...body, editionId: otherEditionId } });
    denied(await f.graphics({ params }));
    assert.deepEqual(f.requests, [read, read, read, read]);
  });

test("an exact-page 404 evicts the previously cached graphics", { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const body = pageResponse(alpha, { count: 2 });
  const params = magazineAddress(body);
  f.replyWith({ body });
  const cached = assets(await f.graphics({ params }), alpha, 2, params);
  await Promise.all(cached.map((path, index) => assertAsset(f, path, { x: index + 1 })));

  f.replyWith({ status: 404, body: { error: "edition_unavailable" } });
  denied(await f.graphics({ params }));
  assert.deepEqual(f.requests, [lookup(alpha.project, params), lookup(alpha.project, params)]);
  for (const path of cached) await assert.rejects(lstat(join(f.appHome, path)), { code: "ENOENT" });
});

test("releaseGraphics removes only the exact page's assets with no service request", { timeout: 35_000 }, async (t) => {
  const f = await fixture(t);
  const target = pageResponse(alpha, { count: 2 });
  const params = magazineAddress(target);
  f.replyWith({ body: target });
  const released = assets(await f.graphics({ params }), alpha, 2, params);
  await Promise.all(released.map((path, index) => assertAsset(f, path, { x: index + 1 })));

  f.replyWith({ body: { ...target, scope: portfolio } });
  const otherScope = assets(await f.graphics({ project: null, params }), portfolio, 2, params);
  const otherPage = pageResponse(alpha, { pageId: "followup" });
  const otherAddress = magazineAddress(otherPage);
  f.replyWith({ body: otherPage });
  const [otherPath] = assets(await f.graphics({ params: otherAddress }), alpha, 1, otherAddress);
  const kept = [...otherScope, otherPath];
  const before = await Promise.all(kept.map((path, index) => assertAsset(f, path, { x: index === 1 ? 2 : 1 })));
  const requests = [lookup(alpha.project, params), lookup(null, params), lookup(alpha.project, otherAddress)];
  assert.deepEqual(f.requests, requests);

  const reply = await f.releaseGraphics({ params });
  assert.equal(reply?.ok, true, JSON.stringify(reply));
  for (const path of released) await assert.rejects(lstat(join(f.appHome, path)), { code: "ENOENT" });
  assert.deepEqual(await Promise.all(kept.map((path) => readFile(join(f.appHome, path), "utf8"))), before);
  assert.deepEqual(await cacheEntries(f), kept.map((path) => basename(path)).sort());
  assert.deepEqual(f.requests, requests);
});

test("serviceMagazine rejects the local-only graphics operations before HTTP", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const env = { WAYSTATION_URL: f.url, WAYSTATION_PROJECT: alpha.project };
  for (const operation of ["graphics", "releaseGraphics", "sweepGraphics"]) {
    await assert.rejects(serviceMagazine(operation, address, env), { message: "Invalid magazine request" });
  }
  assert.deepEqual(f.requests, []);
});

test("graphics rejects caller-supplied paths, origins and scope overrides", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  for (const params of [
    { ...address, pageId: "../outside.svg" },
    { ...address, path: "../outside.svg" },
    { ...address, url: "https://example.invalid" },
    { ...address, project: "beta" },
  ]) {
    denied(await f.graphics({ params }));
  }
  assert.deepEqual(f.requests, [], "invalid parameters must not reach the service");
  assert.deepEqual(await readdir(f.appHome), []);
});

test("graphics denies a symlinked app root or asset directory without writing through it",
  { timeout: 25_000 }, async (t) => {
    const f = await fixture(t, { defaultProfile: true });
    const target = join(f.cwd, "outside");
    const linkedRoot = join(f.cwd, "linked-app");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, linkedRoot, "dir");
    denied(await f.graphics({ root: linkedRoot }));
    assert.deepEqual(await readdir(target), []);
    assert.deepEqual(await readdir(f.appHome), []);
    assert.ok((await lstat(linkedRoot)).isSymbolicLink());

    await symlink(target, f.assetDir, "dir");
    denied(await f.graphics({ root: f.appHome }));
    assert.deepEqual(await readdir(target), []);
    assert.ok((await lstat(f.assetDir)).isSymbolicLink());
  });

test("graphics denies a symlink in place of a warm asset", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  const [path] = assets(await f.graphics(), alpha, 1);
  const file = join(f.appHome, path);
  const target = join(f.cwd, "outside.svg");
  const original = await readFile(file, "utf8");
  await writeFile(target, original, { mode: 0o600 });
  await rm(file);
  await symlink(target, file, "file");

  denied(await f.graphics());
  assert.ok((await lstat(file)).isSymbolicLink());
  assert.equal(await readFile(target, "utf8"), original);
  assert.deepEqual(await cacheEntries(f), [basename(path)], "no temporary files remain after denial");
});

test("graphics rejects an oversized or invalid batch before installing any assets", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const oversized = pageResponse(alpha, { count: 17 });
  const oversizedAddress = magazineAddress(oversized);
  f.replyWith({ body: oversized });
  denied(await f.graphics({ params: oversizedAddress }));
  assert.deepEqual(f.requests, [lookup(alpha.project, oversizedAddress)]);
  assert.deepEqual(await cacheEntries(f), []);

  const malformed = pageResponse(alpha, { count: 2 });
  malformed.document.children[1].marks[0].fill = "url(../outside.svg)";
  f.replyWith({ body: sealMagazinePage(malformed) });
  const malformedAddress = magazineAddress(malformed);
  denied(await f.graphics({ params: malformedAddress }));
  assert.deepEqual(f.requests, [lookup(alpha.project, oversizedAddress), lookup(alpha.project, malformedAddress)]);
  assert.deepEqual(await cacheEntries(f), []);
});
