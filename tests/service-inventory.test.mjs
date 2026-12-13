import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runIssueOperationLocked } from "../src/issue-store.mjs";
import { startService } from "../src/service-socket.mjs";
import { withStoreLock } from "../src/store-init.mjs";
import { reconcileWickLocked } from "../src/wick-worker.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";

const admin = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
const clientModule = new URL("../src/service-client.mjs", import.meta.url).href;
const exec = promisify(execFile);
const clientScript = `
  import { serviceObservation, serviceWick } from ${JSON.stringify(clientModule)};
  const { kind, operation, params } = JSON.parse(process.argv[1]);
  const call = kind === "wick" ? serviceWick : serviceObservation;
  try {
    const result = await call(operation, params, process.env);
    console.log(JSON.stringify({ result }));
  } catch (error) {
    console.log(JSON.stringify({ error: { message: error.message, code: error.code } }));
  }
`;

function scratch(t, close = () => {}) {
  const cwd = mkdtempSync("/tmp/opencode/ws-service-inventory-");
  t.after(async () => {
    try { await close(); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  return {
    cwd,
    env: {
      PATH: process.env.PATH, HOME: cwd, XDG_CONFIG_HOME: join(cwd, "config"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    },
  };
}

function httpsClient({ url, caFile }, { cwd, env }) {
  return async (kind, operation, params, project) => {
    // Load the fixture CA at Node startup, not into the test runner's trust store.
    const { stdout } = await exec(process.execPath,
      ["--input-type=module", "-e", clientScript, JSON.stringify({ kind, operation, params })],
      {
        cwd, timeout: 10_000,
        env: { ...env, NODE_EXTRA_CA_CERTS: caFile, WAYSTATION_URL: url,
          ...(project === undefined ? {} : { WAYSTATION_PROJECT: project }) },
      });
    const { result, error } = JSON.parse(stdout);
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
    return result;
  };
}

const betaTaskCreatedAt = "2025-02-01T00:00:00.000Z";

function seedAuthority(t, { cwd, env }) {
  const store = join(cwd, "store");
  const local = { cwd, env: { ...env, WAYSTATION_MODE: "local", WAYSTATION_STORE: store }, timeout: 10_000 };
  const setup = (file, args) => execFileSync(file, args, local);
  setup(process.execPath, [admin, "init"]);
  for (const project of ["alpha", "beta", "empty"]) {
    const checkout = join(cwd, project);
    setup("git", ["init", "-q", checkout]);
    setup(process.execPath, [admin, "register", project, checkout]);
  }
  const create = (fields) => runIssueOperationLocked(store, "create", { type: "task", ...fields });
  const createAt = (fields, timestamp) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(timestamp) });
    try { return create(fields); }
    finally { t.mock.timers.reset(); }
  };
  const seeded = withStoreLock(store, () => {
    const alpha = Array.from({ length: 9 }, (_, index) => create({
      project: "alpha", status: "observation", name: `Alpha observation ${index + 1}`,
    }));
    const beta = createAt({ project: "beta", status: "observation", name: "Beta observation" },
      "2025-01-01T00:00:00.000Z");
    const task = createAt({ project: "beta", name: "Review the inventory", description: "Wick detail without a checkout" },
      betaTaskCreatedAt);
    const candidate = reconcileWickLocked(store, "scan").find(({ project }) => project === "beta");
    const attempt = { ...candidate, runId: "inventory-fixture" };
    const text = `Review ${task.id}.`;
    assert.ok(reconcileWickLocked(store, "begin", attempt));
    assert.equal(reconcileWickLocked(store, "finish", { ...attempt, text }), "ready");
    return { alpha, beta, task, text };
  });
  renameSync(join(cwd, "beta"), join(cwd, "formerly-beta"));
  assert.equal(existsSync(join(cwd, "beta", ".git")), false);
  return { store, ...seeded };
}

const preview = ({ id, project, name, status, revision }) => ({ id, project, name, status, revision });

function postLatest({ url, ca }, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(new URL("/v1/wick/latest", url), {
      ca, method: "POST", headers: { "content-type": "application/json", ...headers },
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("Wick fixture request timed out")));
    req.end(JSON.stringify(body));
  });
}

test("service clients discover authority inventory and read Observations and Wick over HTTPS", async (t) => {
  let daemon;
  let closeHttps;
  const fixture = scratch(t, async () => {
    // Keep the socket guard on disk until the daemon's close handler removes it.
    try { await closeHttps?.(); }
    finally {
      if (daemon) {
        daemon.stopWorkers();
        await new Promise((done, fail) => {
          daemon.close((error) => error ? fail(error) : done());
          daemon.closeAllConnections();
        });
      }
    }
  });
  const { store, alpha, beta, task, text } = seedAuthority(t, fixture);
  const socket = join(fixture.cwd, "service.sock");
  daemon = await startService({ store, socket, observationWrite: true });
  const https = await startHttpsFixture({ after: (close) => { closeHttps = close; } }, fixture.cwd, { socket });
  const client = httpsClient(https, fixture);
  const observation = (operation, params = {}, project) => client("observation", operation, params, project);

  await t.test("unscoped inventory comes from registrations, including empty and missing checkouts", async () => {
    const result = await observation("projects");
    assert.deepEqual({ ...result, projects: result.projects.toSorted() }, { projects: ["alpha", "beta", "empty"] });
  });

  await t.test("unscoped overview returns at most eight rows across projects and counts all Observations", async () => {
    const { observations, total } = await observation("overview");
    assert.equal(total, 10, "ordinary Wick work must not count as an Observation");
    assert.equal(observations.length, 8);
    const seeded = new Map([...alpha, beta].map((item) => [item.id, preview(item)]));
    assert.equal(new Set(observations.map(({ id }) => id)).size, 8);
    for (const row of observations) assert.deepEqual(row, seeded.get(row.id));
    assert.ok(observations.some(({ id }) => id === beta.id), "the busy project must not crowd out the Beta preview");
  });

  await t.test("pinned inventory and overview never expose other projects", async () => {
    assert.deepEqual(await observation("projects", {}, "alpha"), { projects: ["alpha"] });
    assert.deepEqual(await observation("overview", {}, "alpha"), {
      observations: alpha.toSorted((a, b) => a.id.localeCompare(b.id)).slice(0, 8).map(preview),
      total: 9,
    });
    assert.deepEqual(await observation("projects", {}, "empty"), { projects: ["empty"] });
    assert.deepEqual(await observation("overview", {}, "empty"), { observations: [], total: 0 });
    await assert.rejects(observation("projects", {}, "unregistered"));
    await assert.rejects(observation("overview", {}, "unregistered"));
    await assert.rejects(observation("overview", { project: "beta" }, "alpha"));
    await assert.rejects(observation("list"));
    await assert.rejects(observation("patch", {
      project: "beta", id: beta.id, revision: beta.revision, text: "Outside the project pin",
    }, "alpha"));
    assert.deepEqual(await observation("overview", {}, "beta"), { observations: [preview(beta)], total: 1 });
  });

  await t.test("an inventory project can read a persisted Wick answer and linked issue without a checkout", async () => {
    const { projects } = await observation("projects");
    const project = projects.find((slug) => slug === "beta");
    assert.equal(project, "beta");
    const legacy = {
      project, status: "ready",
      answer: { text, issueIds: [task.id] },
    };
    const modern = { ...legacy, latestIssueCreatedAt: betaTaskCreatedAt };
    const optIn = { "Waystation-Wick-Fields": "latestIssueCreatedAt" };
    assert.deepEqual(await postLatest(https, { project }), { status: 200, body: legacy });
    assert.deepEqual(await postLatest(https, { project }, { "Waystation-Wick-Fields": "unknownField" }), {
      status: 200, body: legacy,
    });
    assert.deepEqual(await postLatest(https, { project }, optIn), { status: 200, body: modern });
    assert.deepEqual(await postLatest(https, { project, latestIssueCreatedAt: true }, optIn), {
      status: 400, body: { error: "invalid_request" },
    });
    const latest = await client("wick", "latest", { project });
    assert.deepEqual(latest, modern);
    const [id] = latest.answer.issueIds;
    assert.deepEqual(await client("wick", "issue", { project, id }), {
      id, name: task.name, description: task.description, notes: "", priority: null, blocked: false, status: "open",
    });
    await assert.rejects(client("wick", "latest", { project }, "alpha"));
  });

  await t.test("a stale patch exposes a typed client revision conflict", async () => {
    const revision = beta.revision === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
    await assert.rejects(observation("patch", { project: "beta", id: beta.id, revision, text: "Stale edit" }, "beta"),
      { code: "revision_conflict" });
  });
});

test("an ambiguous Observation write exposes a typed client error without retrying", async (t) => {
  const fixture = scratch(t);
  const requests = [];
  const params = { project: "alpha", id: "alpha-1", revision: "a".repeat(64), text: "Unconfirmed edit" };
  const https = await startHttpsFixture(t, fixture.cwd, {
    async handler(req, res) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ path: req.url, body: Buffer.concat(chunks).toString() });
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "write_outcome_unknown" }));
    },
  });
  await assert.rejects(httpsClient(https, fixture)("observation", "patch", params, "alpha"),
    { code: "write_outcome_unknown" });
  assert.deepEqual(requests.map(({ path, body }) => ({ path, body: JSON.parse(body) })),
    [{ path: "/v1/observation/patch", body: params }]);
});
