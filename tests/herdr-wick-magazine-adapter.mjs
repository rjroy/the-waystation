// Disposable Linux verification only. In the copied layout's Spaces block set
// waystationService = { command: <absolute node>, args: [<absolute path to this
// file>, <private /tmp/opencode/ws-... directory>, "full"],
// url: "https://wick-magazine.fixture.invalid" }. Leave project unpinned.
// Launch with XDG_CONFIG_HOME inside that directory and HERDR_APP_HOME unset.
// Use "raster" to load a real, test-owned PNG on the cover and beside the
// existing diagram in the first story. No real art or external requests.
// Other scenarios: "empty", "denied", "failed", "missing-graphics".
// requests.ndjson records requests and separate fake-run events for comparison.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { compileDashboardFigures } from "../src/dashboard-figures.mjs";
import {
  addMagazineIllustration, magazineAddress, magazineBundle, magazineReaderPage, magazineScope,
} from "./herdr-wick-magazine-fixtures.mjs";

const [sandbox, scenario, json] = process.argv.slice(2);
const fixtureOrigin = "https://wick-magazine.fixture.invalid";
const bundle = magazineBundle();
if (scenario === "raster") {
  addMagazineIllustration(bundle, 0);
  addMagazineIllustration(bundle, 1);
}
const { manifest, pages } = bundle;
const scope = magazineScope;
const dashboardId = "77777777-7777-4777-8777-000000000001";
const runId = "77777777-7777-4777-8777-000000000002";
const availableScenarios = ["full", "raster", "empty", "denied", "failed", "missing-graphics"];
const denied = () => ({ ok: false, error: { code: "edition_unavailable", message: "Fixture authorization denied" } });
const ok = result => ({ ok: true, result });

async function prepare() {
  if (typeof sandbox !== "string" || dirname(sandbox) !== "/tmp/opencode" || await realpath(sandbox) !== sandbox ||
      !availableScenarios.includes(scenario) || process.env.HERDR_APP_HOME !== undefined) {
    throw new Error("Use a private fixture sandbox and the Linux default Herdr profile");
  }
  const directory = await stat(sandbox);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) {
    throw new Error("Fixture sandbox must be owner-only");
  }
  const config = process.env.XDG_CONFIG_HOME;
  if (!config || !resolve(config).startsWith(`${sandbox}/`) || await realpath(config) !== config) {
    throw new Error("XDG_CONFIG_HOME must be a real directory inside the fixture sandbox");
  }
  return join(config, "herdr-app");
}

async function log(event) {
  const file = await open(join(sandbox, "requests.ndjson"),
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(`${JSON.stringify({ scenario, ...event })}\n`); }
  finally { await file.close(); }
}

async function graphics(profile, page) {
  if (await realpath(profile) !== profile) throw new Error("Fixture profile must not be a symbolic link");
  const directory = join(profile, "wick-assets");
  await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  if (await realpath(directory) !== directory) throw new Error("Fixture assets must not be a symbolic link");
  const address = magazineAddress(page);
  async function install(name, bytes) {
    await writeFile(join(directory, name), bytes, { mode: 0o600, flag: "wx" })
      .catch(error => { if (error.code !== "EEXIST") throw error; });
    return `wick-assets/${name}`;
  }
  const assets = [];
  for (const [index, svg] of compileDashboardFigures(page.document).entries()) {
    const name = createHash("sha256").update(JSON.stringify([fixtureOrigin, scope, address, index, svg])).digest("hex") + ".svg";
    assets.push({ index, path: await install(name, svg) });
  }
  const result = { ...address, scope, assets };
  if (page.illustration) {
    const { digest } = page.illustration;
    const name = createHash("sha256").update(JSON.stringify([fixtureOrigin, scope, address, digest])).digest("hex") + ".png";
    result.illustration = { digest, path: await install(name, Buffer.from(page.illustrationBytes, "base64")) };
  }
  return ok(result);
}

async function respond(profile, { operation, project, params = {} }) {
  switch (operation) {
    case "magazine.manifest":
      if (scenario === "failed") throw new Error("Fixture transport failure");
      if (scenario === "denied" || project !== undefined ||
          (params.editionId !== undefined && params.editionId !== manifest.editionId)) return denied();
      return ok({ scope, manifest: scenario === "empty" ? null : manifest });
    case "magazine.page":
    case "magazine.graphics": {
      if (scenario === "failed") throw new Error("Fixture transport failure");
      if (project !== undefined || scenario === "denied" || scenario === "empty") return denied();
      const page = pages.find(record => Object.entries(magazineAddress(record)).every(([key, value]) => params[key] === value));
      if (!page) return denied();
      if (operation === "magazine.page") return ok(magazineReaderPage(page));
      if (scenario === "missing-graphics") throw new Error("Fixture graphics unavailable");
      return graphics(profile, page);
    }
    case "magazine.releaseGraphics":
    case "dashboard.releaseGraphics": return ok({ editionId: params.editionId });
    case "dashboard.sweepGraphics": return ok({});
    case "dashboard.latest": return ok({
      scope, run: null, outcome: null, available: true,
      edition: {
        id: dashboardId, scope, capturedAt: manifest.publishedAt, publishedAt: manifest.publishedAt,
        document: { version: 1, brief: { text: "Live Dashboard fixture. Generation is enabled.", refs: ["alpha"] }, blocks: [] },
        evidence: { projects: [{ project: "alpha" }], issues: [], series: [] },
      },
    });
    case "dashboard.refresh":
      await log({ event: "fake-run", trigger: params.trigger });
      return ok({ scope, status: "started", run: { id: runId, deadline: Date.now() + 60_000 }, latestEditionId: dashboardId });
    case "dashboard.wait": return ok({ scope, status: "failed" });
    case "projects.list": return ok({ projects: [] });
    case "creation.list": return ok({ checkouts: [] });
    case "observation.overview": return ok({ observations: [], total: 0 });
    default: throw new Error(`Unimplemented fixture operation: ${operation}`);
  }
}

try {
  const profile = await prepare();
  const request = JSON.parse(json);
  if (request.url !== fixtureOrigin || typeof request.operation !== "string") throw new Error("Not a fixture request");
  await log({ event: "request", operation: request.operation, project: request.project, params: request.params });
  console.log(JSON.stringify(await respond(profile, request)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
