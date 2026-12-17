import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { magazineEvidenceAuthority } from "../src/magazine-investigation.mjs";
import { fixturePng, sealMagazinePage, sha256 } from "./herdr-wick-magazine-fixtures.mjs";
import { approvedProvider } from "./wick-magazine-editorial-fixtures.mjs";

const exec = promisify(execFile);
const entry = path => fileURLToPath(new URL(path, import.meta.url));
const admin = entry("../bin/waystation.mjs");
const operator = entry("../bin/waystation-magazine.mjs");
const daemon = entry("./wick-magazine-press-daemon.mjs");
const installedService = entry("../bin/waystation-service.mjs");
const projects = ["alpha", "beta"];
const name = { alpha: "The paper bridge", beta: "The wooden gate" };
const anchor = project => `${name[project]} opens by hand`;
const checkoutOnly = project => `${project} catalogued on Thursday`;
const observation = project => `${anchor(project)}.`;
const privateNote = "Unpublished fixture editorial note";
const creativeCopy = [
  { kind: "fiction", text: "Imagine the bridge dreaming about the gate.", citationKeys: [] },
  { kind: "exercise", text: "Sketch a crossing with two ways to open it.", citationKeys: [] },
];

function draft() {
  return {
    project: null,
    issue: {
      title: "Two crossings",
      issueNumber: 1,
      teaser: "Two ways across the stream.",
      cover: { contents: projects.map(project => ({ storyId: project, title: name[project], line: "A short crossing." })) },
      stories: projects.map(project => ({
        id: project,
        title: name[project],
        teaser: "A short crossing.",
        sections: [{
          subheading: "At the crossing",
          paragraphs: [
            { kind: "observation", text: observation(project), citationKeys: [`${project}-opening`] },
            ...structuredClone(creativeCopy),
          ],
        }],
      })),
    },
    sources: {
      note: privateNote,
      sources: Object.fromEntries(projects.map(project => [`${project}-opening`, {
        tool: "wick_dashboard_read",
        input: { project, path: "README.md", startLine: 2 },
        endLine: 2,
        anchor: anchor(project),
        supports: observation(project),
      }])),
    },
  };
}

async function until(read, description) {
  const deadline = performance.now() + 8_000;
  do {
    const result = await read();
    if (result) return result;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

function post(socketPath, path, body, { discardReceipt = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(4_000) }, async res => {
      try {
        if (discardReceipt) {
          res.destroy();
          resolve({ status: res.statusCode });
          return;
        }
        let text = "";
        for await (const chunk of res.setEncoding("utf8")) text += chunk;
        resolve({ status: res.statusCode, body: JSON.parse(text) });
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function fixture(t, { providerFree = false } = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-manual-");
  let child, closed;
  async function stop() {
    if (!child) return;
    child.kill("SIGTERM");
    await closed;
    child = undefined;
  }
  t.after(async () => {
    try {
      await stop();
      const events = existsSync(join(dir, "events")) ? readEvents() : [];
      assert.deepEqual(events.filter(({ event }) =>
        ["reservation-attempt", "grant-created", "inference", "guard-cleanup", "fixture-error"].includes(event)), [],
      "manual publication must not touch inference, the provider, or the inference guard");
    } finally {
      rmSync(dir, { force: true, recursive: true });
      assert.equal(existsSync(dir), false, "removed only the test-owned workspace");
    }
  });
  const store = join(dir, "store");
  const socket = join(dir, "read.sock");
  const operatorSocket = join(dir, "op.sock");
  const neutral = join(dir, "neutral");
  const readEvents = () => readFileSync(join(dir, "events"), "utf8").trim().split("\n")
    .filter(Boolean).map(line => JSON.parse(line));
  const profile = {
    HOME: dir, TMPDIR: dir, PATH: process.env.PATH, XDG_RUNTIME_DIR: dir,
    XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    WAYSTATION_MODE: "local", WAYSTATION_STORE: store,
  };
  const run = (program, ...args) => execFileSync(program, args, { cwd: dir, env: profile, timeout: 5_000 });
  const manage = (...args) => run(process.execPath, admin, ...args);
  const file = project => join(dir, project, "README.md");
  const flag = (name, enabled) => enabled ? writeFileSync(join(dir, name), "") : rmSync(join(dir, name), { force: true });
  mkdirSync(neutral);
  writeFileSync(join(dir, "events"), "");
  writeFileSync(join(dir, "clock"), String(Date.now()));
  flag("provider-unavailable", true);
  manage("init");
  function register(project) {
    const checkout = join(dir, project);
    const git = (...args) => run("git", "-C", checkout, ...args);
    run("git", "init", "-q", checkout);
    git("remote", "add", "origin", `https://github.com/fixture/${project}.git`);
    writeFileSync(file(project), `Outside the requested excerpt\n${anchor(project)} (${checkoutOnly(project)}).\n` +
      "api_key: FIXTURE-ONLY-VALUE\n");
    if (project === "alpha") {
      writeFileSync(join(dir, "outside.md"), "Off-checkout manuscript source");
      symlinkSync("../outside.md", join(checkout, "outside.md"));
    }
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture source");
    manage("register", project, checkout);
  }
  for (const project of projects) register(project);

  const read = (operation, input = {}) => post(socket, `/v1/wick/magazine/${operation}`, input);
  async function start() {
    const args = providerFree ? [installedService] : [daemon, dir, socket, operatorSocket, "on"];
    const env = providerFree ? {
      ...profile, WAYSTATION_INGRESS: "local", WAYSTATION_SOCKET: socket, WAYSTATION_MAGAZINE_SOCKET: operatorSocket,
      WAYSTATION_MAGAZINE_DIRECTORY: neutral,
    } : profile;
    child = spawn(process.execPath, args, { cwd: neutral, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "", exit, spawnError;
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.once("error", error => { spawnError = error; });
    closed = new Promise(resolve => child.once("close", (code, signal) => { exit = { code, signal }; resolve(); }));
    await until(async () => {
      assert.ifError(spawnError);
      assert.equal(exit, undefined, stderr);
      try { return (await read("manifest")).status === 200; }
      catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      }
    }, "the real reader socket");
    assert.equal(statSync(operatorSocket).mode & 0o777, 0o600);
  }
  await start();

  async function command(operation, input, socketPath = operatorSocket) {
    const proc = exec(process.execPath, [operator, operation], {
      env: { ...profile, WAYSTATION_MAGAZINE_SOCKET: socketPath }, cwd: neutral, timeout: 5_000,
    });
    proc.child.stdin.on("error", () => {});
    proc.child.stdin.end(JSON.stringify(input));
    const { stdout } = await proc;
    const { job } = JSON.parse(stdout);
    assert.equal(typeof job?.id, "string", stdout);
    return job;
  }
  async function terminal(job) {
    return until(async () => {
      const status = await command("status", { jobId: job.id });
      return ["published", "standalone", "held", "cancelled", "expired", "outcome_unknown"].includes(status.status) && status;
    }, `terminal job ${job.id}`);
  }
  let seenStages = 0;
  async function beforeHead() {
    const staged = await until(() => readEvents().filter(({ event }) => event === "before-head")[seenStages],
      "the next edition to stage before switching the head");
    seenStages++;
    return staged;
  }
  const durableJobs = () => JSON.parse(readFileSync(join(dir, ".store.magazine", "jobs.json"), "utf8")).ledger.jobs;
  const binding = members => magazineEvidenceAuthority(store, { project: null, projects: members }, [], undefined,
    { exactScope: true }).binding;
  return { socket, operatorSocket, read, command, terminal, flag, beforeHead, file, register, stop, start, durableJobs, binding };
}

function nodes(document) {
  return document.children.flatMap(node => node.type === "group" ? nodes(node) : [node]);
}

test("an authored issue publishes locally using live evidence and an atomic reader head", { timeout: 60_000 }, async t => {
  const service = await fixture(t);
  const { read, command, terminal, flag, beforeHead } = service;
  assert.deepEqual(await read("manifest"), {
    status: 200, body: { scope: { project: null, projects }, manifest: null },
  });
  assert.equal((await read("publish", draft())).status, 404, "there is no public publication route");
  await assert.rejects(command("publish", draft(), service.socket), { code: 1 });

  flag("hold-head", true);
  let job, editionId;
  try {
    job = await command("publish", draft());
    ({ editionId } = await beforeHead());
    assert.ok(editionId);
    assert.equal((await read("manifest")).body.manifest, null, "staging must not replace the reader head");
    assert.equal((await read("manifest", { editionId })).status, 404, "staging must not grant exact-edition access");
  } finally { flag("hold-head", false); }
  const completed = await terminal(job);
  assert.equal(completed.status, "published", JSON.stringify(completed));
  assert.equal(completed.editionId, editionId);
  const latest = await read("manifest");
  assert.equal(latest.status, 200);
  const { manifest } = latest.body;
  assert.equal(manifest.title, "Two crossings");
  assert.equal(manifest.editionId, editionId);
  assert.deepEqual(manifest.scope, { project: null, projects });
  assert.deepEqual(manifest.stories.map(({ storyId, title }) => [storyId, title]), projects.map(p => [p, name[p]]));
  assert.deepEqual(await read("manifest", { editionId }), latest);
  assert.equal((await read("manifest", { editionId, project: "alpha" })).status, 404);
  const { pageId, digest } = manifest.cover;
  assert.equal((await read("page", { editionId, storyId: null, pageId, digest })).status, 200);

  for (const { storyId, pages: [{ pageId, digest }] } of manifest.stories) {
    const reply = await read("page", { editionId, storyId, pageId, digest });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const { document, evidence } = reply.body;
    assert.equal(document.version, 2);
    const observed = nodes(document).find(node => node.type === "text" && node.text === observation(storyId));
    assert.equal(observed?.role, "fact", "the authored observation reaches the V2 reader intact");
    assert.equal(observed.refs.length, 1);
    for (const { text } of creativeCopy) {
      const node = nodes(document).find(item => item.type === "text" && item.text === text);
      assert.equal(node?.role, "imagination");
      assert.deepEqual(node.refs, []);
    }
    const source = evidence.sources[observed.refs[0]];
    assert.equal(source?.tool, "wick_dashboard_read");
    assert.equal(source.project, storyId);
    assert.equal(source.path, "README.md");
    assert.ok(source.excerpt.includes(checkoutOnly(storyId)), "source excerpt must come from the actual checkout");
    assert.ok(!source.excerpt.includes("Outside the requested excerpt"));
    assert.ok(!JSON.stringify(reply.body).includes(privateNote));
  }

  for (const [name, mutate] of [
    ["an uncited feature even when the other feature has a real citation", input => {
      input.issue.stories[0].sections[0].paragraphs = structuredClone(creativeCopy);
    }],
    ["an anchor made only of a generated line number", input => {
      input.sources.sources["alpha-opening"].anchor = "2:";
    }],
    ["an anchor made only of a generated redaction placeholder", input => {
      const source = input.sources.sources["alpha-opening"];
      source.input.startLine = source.endLine = 3;
      source.anchor = "[redacted]";
    }],
    ["anchor outside the returned excerpt", input => {
      const source = input.sources.sources["alpha-opening"];
      source.anchor = "Outside the requested excerpt";
    }],
    ["source outside the selected project", input => { input.project = "alpha"; }],
    ["symlink to a file outside the checkout", input => {
      const source = input.sources.sources["alpha-opening"];
      source.input.path = "outside.md";
      source.input.startLine = 1;
      source.endLine = 1;
      source.anchor = "Off-checkout manuscript source";
    }],
  ]) {
    await t.test(`rejects ${name} without replacing the head`, async () => {
      const input = draft();
      mutate(input);
      const submitted = await command("publish", input).catch(error => {
        assert.equal(error.code, 1);
        return null;
      });
      if (submitted) assert.equal((await terminal(submitted)).status, "held");
      assert.deepEqual(await read("manifest"), latest);
      assert.equal((await read("manifest", { project: "alpha" })).body.manifest, null);
    });
  }

  await t.test("changed checkout evidence cannot commit even when the anchor still matches", async () => {
    flag("hold-head", true);
    let pending, staged;
    try {
      const input = draft();
      input.issue.title = "The next crossings";
      pending = await command("publish", input);
      staged = await beforeHead();
      assert.notEqual(staged.editionId, editionId);
      assert.deepEqual(await read("manifest"), latest);
      writeFileSync(service.file("beta"), `Outside the requested excerpt\n${anchor("beta")} (recatalogued on Friday).\n`);
    } finally { flag("hold-head", false); }
    assert.equal((await terminal(pending)).status, "held");
    assert.deepEqual(await read("manifest"), latest);
    assert.equal((await read("manifest", { editionId: staged.editionId })).status, 404);
  });

  await t.test("combined scope cannot grow between staging and commit", async () => {
    flag("hold-head", true);
    let pending, staged;
    try {
      const input = draft();
      input.issue.title = "A third edition";
      pending = await command("publish", input);
      staged = await beforeHead();
      service.register("gamma");
    } finally { flag("hold-head", false); }
    assert.equal((await terminal(pending)).status, "held");
    assert.deepEqual((await read("manifest")).body.manifest, latest.body.manifest,
      "the earlier edition remains readable after a pure registration addition");
    assert.equal((await read("manifest", { editionId: staged.editionId })).status, 404);
  });
});

test("operator preconditions reject stale head and scope at admission without recording jobs", { timeout: 35_000 }, async t => {
  const press = await fixture(t, { providerFree: true });
  const previousBinding = press.binding(projects);
  const first = await press.terminal(await press.command("publish", draft()));
  assert.equal(first.status, "published");
  const manuscript = draft();
  manuscript.issue.title = "A conditioned manuscript";
  const publish = (binding, prior) => post(press.operatorSocket, "/publish", { manuscript, precondition: { binding, prior } });

  const before = press.durableJobs().length;
  assert.equal((await publish(previousBinding, null)).status, 409, "the head is no longer empty");
  assert.equal(press.durableJobs().length, before);
  const accepted = await press.terminal(await press.command("publish", {
    manuscript, precondition: { binding: previousBinding, prior: first.editionId },
  }));
  assert.equal(accepted.status, "published");
  assert.equal(press.durableJobs().length, before + 1);

  press.register("gamma");
  manuscript.issue.title = "Prepared for the old scope";
  assert.equal((await publish(previousBinding, accepted.editionId)).status, 409, "a matching visible head does not excuse a stale scope binding");
  assert.equal(press.durableJobs().length, before + 1);
  assert.equal((await press.read("manifest")).body.manifest.editionId, accepted.editionId);
});

test("the local operator publishes large PNG attachments and rejects a mismatched image digest", { timeout: 35_000 }, async t => {
  const { read, command, terminal } = await fixture(t);
  const input = { ...draft(), attachments: {} };
  const width = 700, height = 600;
  let pngBytes = 0;
  for (const [index, id] of ["cover", ...projects].entries()) {
    const bytes = fixturePng({ width, height, tone: 30 + 60 * index, level: 0 });
    pngBytes += bytes.length;
    input.attachments[id] = {
      illustration: {
        digest: sha256(bytes), width, height,
        alt: `${id} color samples.`, caption: `${id} illustration.`, credit: "Test fixture.",
      },
      illustrationBytes: bytes.toString("base64"),
    };
  }
  assert.ok(pngBytes > 1024 * 1024, "the PNGs alone exceed one MiB before base64 encoding");

  const published = await terminal(await command("publish", input));
  assert.equal(published.status, "published", JSON.stringify(published));
  const latest = await read("manifest");
  assert.equal(latest.status, 200);
  const { manifest } = latest.body;
  assert.equal(manifest.editionId, published.editionId);
  assert.deepEqual(manifest.stories.map(({ storyId }) => storyId), projects);

  const destinations = [
    { storyId: null, ...manifest.cover },
    ...manifest.stories.map(({ storyId, pages: [page] }) => ({ storyId, ...page })),
  ];
  for (const { storyId, pageId, digest } of destinations) {
    const address = { editionId: manifest.editionId, storyId, pageId, digest };
    const reply = await read("page", address);
    assert.equal(reply.status, 200, JSON.stringify(reply.body.error));
    for (const [key, value] of Object.entries(address)) assert.equal(reply.body[key], value, key);
    const expected = input.attachments[storyId ?? "cover"];
    assert.deepEqual(reply.body.illustration, expected.illustration);
    assert.ok(reply.body.illustrationBytes === expected.illustrationBytes, `wrong PNG bytes at ${storyId ?? "cover"}`);
    assert.equal(sealMagazinePage({ ...reply.body }).digest, digest, "the page digest binds the illustration");
  }
  assert.equal((await read("page", {
    editionId: manifest.editionId, storyId: null, pageId: manifest.cover.pageId, digest: manifest.stories[0].pages[0].digest,
  })).status, 404, "a valid digest from another page cannot retrieve the cover");

  input.issue.title = "An invalid illustrated edition";
  input.attachments.beta.illustration.digest = input.attachments.alpha.illustration.digest;
  const submitted = await command("publish", input).catch(error => {
    assert.equal(error.code, 1);
    return null;
  });
  if (submitted) assert.equal((await terminal(submitted)).status, "held");
  assert.deepEqual(await read("manifest"), latest, "a wrong image digest must not replace the committed head");
});

test("the provider-free service reconciles a lost publish receipt across restart", { timeout: 35_000 }, async t => {
  const { operatorSocket, read, command, terminal, stop, start, durableJobs } = await fixture(t, { providerFree: true });
  const commission = {
    requestId: "no-provider",
    deadline: Date.now() + 300_000,
    authorization: {
      scope: { project: null, projects }, provider: approvedProvider, knowledge: [],
      budget: { maxAssignments: 2, maxCost: 1, maxActiveMs: 60_000 },
    },
  };
  await assert.rejects(command("commission", commission), { code: 1 });
  assert.deepEqual(durableJobs(), [], "commission is unavailable, not accepted as a job that later fails");

  const manuscript = draft();
  // Drop the HTTP response body containing the job ID, not the request.
  assert.deepEqual(await post(operatorSocket, "/publish", manuscript, { discardReceipt: true }), { status: 200 });
  assert.equal(durableJobs().length, 1);
  const [{ id }] = durableJobs();
  const original = await terminal({ id });
  assert.equal(original.status, "published", JSON.stringify(original));
  const latest = await read("manifest");
  assert.equal(latest.status, 200);
  assert.equal(latest.body.manifest.editionId, original.editionId);

  await stop();
  await start();
  assert.deepEqual(await read("manifest"), latest);
  // The same JSON manuscript can be serialized with a different key order.
  const { project, issue, sources } = manuscript;
  const retry = await command("publish", {
    sources: { sources: Object.fromEntries(Object.entries(sources.sources).reverse()), note: sources.note },
    issue,
    project,
  });
  assert.equal(retry.id, id, "the retry must identify the original durable job");
  const reconciled = await terminal(retry);
  assert.equal(reconciled.status, "published");
  assert.equal(reconciled.editionId, original.editionId);
  assert.deepEqual(durableJobs().map(job => job.id), [id], "the retry must not admit a second job");
  assert.deepEqual(await read("manifest"), latest);
});
