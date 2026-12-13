import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startHttpsFixture } from "./https-fixture.mjs";

const adapter = fileURLToPath(new URL("../bin/waystation-herdr.mjs", import.meta.url));
const admin = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
const exec = promisify(execFile);

async function bounded(action, wait) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${action}`)), 7_000);
  });
  try { return await Promise.race([wait, deadline]); }
  finally { clearTimeout(timer); }
}

function closeServer(server) {
  return new Promise((done, fail) => {
    server.close((error) => error ? fail(error) : done());
    server.closeAllConnections();
  });
}

function scratch(t) {
  const cwd = mkdtempSync("/tmp/opencode/ws-herdr-adapter-");
  const disposers = [];
  const onCleanup = (action, dispose) => disposers.push({ action, dispose });
  t.after(async () => {
    // Drain listeners in reverse startup order. The daemon's close handler
    // removes its socket guard, which must still exist when it runs.
    const errors = [];
    try {
      for (const { action, dispose } of disposers.reverse()) {
        try { await bounded(action, dispose()); }
        catch (error) { errors.push(error); }
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
    if (errors.length) throw new AggregateError(errors, errors.map(({ message }) => message).join("; "));
  });
  const env = {
    PATH: process.env.PATH, HOME: cwd, XDG_CONFIG_HOME: join(cwd, "config"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const run = (file, args, overrides) => exec(file, args, {
    cwd, env: { ...env, ...overrides }, timeout: 10_000, killSignal: "SIGKILL",
  });
  const https = (options) => bounded("start HTTPS fixture", startHttpsFixture({
    after: (dispose) => onCleanup("close HTTPS fixture", dispose),
  }, cwd, options));
  const invoke = async (request, overrides) => {
    const { stdout, stderr, code = 0 } = await run(process.execPath, [adapter, JSON.stringify(request)], overrides)
      .catch((error) => {
        if (typeof error.code !== "number") throw error;
        return error;
      });
    let reply;
    assert.doesNotThrow(() => { reply = JSON.parse(stdout); },
      `${request.operation} did not emit a JSON envelope (exit ${code}): ${stderr || stdout}`);
    if (reply?.ok === true) assert.equal(code, 0, stderr);
    return reply;
  };
  return { cwd, invoke, run, https, onCleanup };
}

function success(reply, result) {
  assert.deepEqual(reply, { ok: true, result });
}

function failure(reply, code) {
  assert.equal(reply?.ok, false, JSON.stringify(reply));
  assert.equal(typeof reply.error?.code, "string");
  assert.match(reply.error.code, /\S/);
  assert.equal(typeof reply.error.message, "string");
  assert.match(reply.error.message, /\S/);
  assert.deepEqual(reply, { ok: false, error: { code: code ?? reply.error.code, message: reply.error.message } });
}

async function seedObservations({ cwd, run, onCleanup }, { observationWrite = true, alphaName } = {}) {
  const { startService } = await import("../src/service-socket.mjs");
  const { runIssueOperationLocked } = await import("../src/issue-store.mjs");
  const { withStoreLockTimeout } = await import("../src/store-init.mjs");
  const store = join(cwd, "store");
  const socket = join(cwd, "authority.sock");
  const env = { WAYSTATION_MODE: "local", WAYSTATION_STORE: store };
  await run(process.execPath, [admin, "init"], env);
  const issues = [];
  for (const project of ["alpha", "beta"]) {
    const repo = join(cwd, project);
    await run("git", ["init", "-q", repo]);
    const name = project === "alpha" && alphaName ? ["--name", alphaName] : [];
    await run(process.execPath, [admin, "register", project, repo, ...name], env);
    issues.push(withStoreLockTimeout(store, () => runIssueOperationLocked(store, "create", {
      project, type: "task", status: "observation", name: `Observation in ${project}`,
    }), 3));
  }
  const startup = new AbortController();
  const timer = setTimeout(() => startup.abort(), 6_000);
  let daemon;
  try {
    daemon = await bounded("start authority daemon", startService({
      store, socket, observationWrite, signal: startup.signal,
    }));
  } finally {
    clearTimeout(timer);
  }
  onCleanup("close authority daemon", () => {
    daemon.stopWorkers();
    return closeServer(daemon);
  });
  return { store, socket, issues };
}

const preview = ({ id, project, name, status, revision }) => ({ id, project, name, status, revision });

async function patchAtAuthority(url, ca, params) {
  const response = await new Promise((resolve, reject) => {
    const request = httpsRequest(new URL("/v1/observation/patch", url), {
      method: "POST", ca, headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(5_000),
    }, resolve);
    request.on("error", reject);
    request.end(JSON.stringify(params));
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) };
}

test("the packaged Herdr adapter exposes the HTTPS service contract", async (t) => {
  assert.ok(existsSync(adapter), "Missing packaged entrypoint: bin/waystation-herdr.mjs");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.bin?.["waystation-herdr"], "./bin/waystation-herdr.mjs");
  assert.ok(manifest.files.includes("bin/waystation-herdr.mjs"), "The package must ship the adapter script");

  await t.test("inventory, overview, and revision-checked patches honor project limits", { timeout: 35_000 }, async (t) => {
    const fixture = scratch(t);
    const alphaName = "Alpha Studio & Research";
    const projectNames = { alpha: alphaName };
    const { store, socket, issues: [alpha, beta] } = await seedObservations(fixture, { alphaName });
    const { url, caFile } = await fixture.https({ socket });
    const env = { NODE_EXTRA_CA_CERTS: caFile };
    const invoke = (operation, params = {}, project) => fixture.invoke({ url, project, operation, params }, env);

    const inventory = await invoke("projects.list");
    success({ ...inventory, result: { ...inventory.result, projects: inventory.result?.projects?.toSorted() } },
      { projects: ["alpha", "beta"], projectNames });
    success(await invoke("projects.list", {}, "alpha"), { projects: ["alpha"], projectNames });
    const unnamed = await invoke("projects.list", {}, "beta");
    assert.equal(unnamed.ok, true, JSON.stringify(unnamed));
    assert.deepEqual(unnamed.result.projects, ["beta"]);
    assert.deepEqual(unnamed.result.projectNames ?? {}, {}, "scoped inventories must not expose other project names");
    failure(await invoke("projects.list", {}, alphaName));
    failure(await invoke("projects.list", {}, "global"));

    const overview = await invoke("observation.overview");
    success({ ...overview, result: { ...overview.result, observations:
      overview.result?.observations?.toSorted((a, b) => a.project.localeCompare(b.project)) } },
    { observations: [preview(alpha), preview(beta)], total: 2, projectNames });
    success(await invoke("observation.overview", {}, "alpha"), { observations: [preview(alpha)], total: 1, projectNames });

    const patch = { project: "beta", id: beta.id, revision: beta.revision, text: "Edited through Herdr" };
    failure(await invoke("observation.patch", patch, "alpha"));
    success(await invoke("observation.overview", {}, "beta"), { observations: [preview(beta)], total: 1 });

    const edited = await invoke("observation.patch", patch);
    const revision = edited.result?.revision;
    assert.match(revision ?? "", /^[a-f0-9]{64}$/, JSON.stringify(edited));
    assert.notEqual(revision, beta.revision);
    success(edited, { ...beta, name: patch.text, revision });
    failure(await invoke("observation.patch", patch), "revision_conflict");

    const closed = await invoke("observation.patch", { project: "beta", id: beta.id, revision, status: "closed" }, "beta");
    const closedRevision = closed.result?.revision;
    assert.match(closedRevision ?? "", /^[a-f0-9]{64}$/, JSON.stringify(closed));
    assert.notEqual(closedRevision, revision);
    success(closed, { ...edited.result, status: "closed", revision: closedRevision });
    success(await invoke("observation.overview", {}, "beta"), { observations: [], total: 0 });

    failure(await fixture.invoke({ project: "alpha", operation: "projects.list", params: {} }, {
      ...env, WAYSTATION_MODE: "local", WAYSTATION_STORE: store,
    }));
  });

  for (const scenario of [
    { label: "a valid patch when authority writes are disabled", observationWrite: false, code: "writes_disabled" },
    { label: "a patch for a missing Observation", missingIssue: true, code: "observation_unavailable" },
    {
      label: "a patch for an unregistered project", project: "unregistered", code: "unregistered",
      wire: { status: 404, body: { error: "project_unregistered" } },
    },
    {
      label: "a patch that exceeds the authority request limit", code: "request_too_large",
      text: "x".repeat(17 * 1024), wire: { status: 413, body: { error: "body_too_large" } },
    },
  ]) {
    await t.test(`${scenario.label} is a definite rejection`, { timeout: 35_000 }, async (t) => {
      const fixture = scratch(t);
      const { socket, issues: [alpha] } = await seedObservations(fixture, scenario);
      const { url, caFile, ca } = await fixture.https({ socket });
      const env = { NODE_EXTRA_CA_CERTS: caFile };
      const overview = { url, project: "alpha", operation: "observation.overview", params: {} };
      const unchanged = { observations: [preview(alpha)], total: 1 };
      success(await fixture.invoke(overview, env), unchanged);
      const project = scenario.project ?? alpha.project;
      const id = scenario.project ? `${project}-abc` : alpha.id;
      const params = {
        project, id: scenario.missingIssue ? `${id}.1` : id,
        revision: alpha.revision, text: scenario.text ?? "Must not be saved",
      };
      if (scenario.wire) assert.deepEqual(await patchAtAuthority(url, ca, params), scenario.wire);
      const reply = await fixture.invoke({ url, project, operation: "observation.patch", params }, env);
      const code = scenario.code === "request_too_large" && reply?.error?.code === "body_too_large"
        ? "body_too_large" : scenario.code;
      failure(reply, code);
      success(await fixture.invoke(overview, env), unchanged);
    });
  }

  await t.test("Wick uses the explicit verified HTTPS origin and never ambient scope or transport", { timeout: 35_000 }, async (t) => {
    const { cwd, invoke, https, onCleanup } = scratch(t);
    const oldServerLatest = {
      project: "alpha", status: "ready",
      answer: { text: "Review alpha-1.", issueIds: ["alpha-1"] },
    };
    const latest = { ...oldServerLatest, latestIssueCreatedAt: "2025-01-01T00:00:00.000Z" };
    let latestResponse = {
      ...latest, diagnostics: { server: "future" },
      answer: { ...latest.answer, sources: ["future source"] },
    };
    const issue = {
      id: "alpha-1", name: "Review the fixture", status: "open", priority: "P2",
      blocked: false, description: "Fixture issue detail", notes: "",
    };
    const requests = [];
    const { url, caFile } = await https({
      async handler(req, res) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push({
          method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()),
          wickFields: req.headers["waystation-wick-fields"],
        });
        const reply = {
          "/v1/wick/latest": latestResponse,
          "/v1/wick/issue": { ...issue, diagnostics: { server: "future" } },
        }[req.url];
        res.writeHead(reply ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(reply ?? { error: "not_found" }));
      },
    });
    const socket = join(cwd, "legacy.sock");
    const legacy = createServer((_req, res) => res.writeHead(500).end());
    let legacyConnections = 0;
    legacy.on("connection", () => { legacyConnections++; });
    const ready = once(legacy, "listening");
    legacy.listen(socket);
    onCleanup("close legacy socket", () => legacy.listening && closeServer(legacy));
    await bounded("start legacy socket", ready);

    const env = { NODE_EXTRA_CA_CERTS: caFile, WAYSTATION_PROJECT: "beta", WAYSTATION_URL: url, WAYSTATION_SOCKET: socket };
    const request = { url, operation: "wick.latest", params: { project: "alpha" } };
    success(await invoke(request, { ...env, WAYSTATION_MODE: "local", WAYSTATION_URL: "not-an-origin" }), latest);
    success(await invoke({ url, project: "alpha", operation: "wick.issue", params: { project: "alpha", id: issue.id } }, env), issue);

    const timestampCases = [
      { response: oldServerLatest, valid: true },
      { response: { ...latest, latestIssueCreatedAt: null }, valid: true },
      { response: { ...latest, latestIssueCreatedAt: "2025-02-30T00:00:00.000Z" }, valid: false },
      { response: { ...latest, latestIssueCreatedAt: 1_735_689_600_000 }, valid: false },
      { response: { ...latest, diagnostics: true, answer: { text: latest.answer.text } }, valid: false },
      { response: { ...latest, project: "beta", diagnostics: true }, valid: false },
    ];
    for (const { response, valid } of timestampCases) {
      latestResponse = response;
      const reply = await invoke(request, env);
      if (valid) success(reply, response);
      else failure(reply, "service_error");
    }

    // The authority must verify that the explicit and configured selectors
    // refer to the same project. A valid HTTP 200 answer alone is not proof.
    latestResponse = {
      ...latest,
      answer: { text: "Unverified fixture recommendation", issueIds: ["alpha-1"] },
    };
    const unverified = await invoke({ ...request, project: "beta" }, env);
    failure(unverified, "service_error");
    assert.doesNotMatch(JSON.stringify(unverified), /Unverified fixture recommendation|alpha-1/);
    failure(await invoke({ ...request, params: {} }, env));
    for (const invalidUrl of [undefined, url.replace("https:", "http:"), `${url}/path`, `${url}?q=1`,
      `${url}#fragment`, url.replace("://", "://user:pass@")]) {
      failure(await invoke({ ...request, url: invalidUrl }, env));
    }
    failure(await invoke(request, { WAYSTATION_SOCKET: socket, NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
    assert.equal(legacyConnections, 0, "The adapter contacted an ambient Unix socket");
    const readLatest = {
      method: "POST", path: "/v1/wick/latest", body: { project: "alpha" }, wickFields: "latestIssueCreatedAt",
    };
    assert.deepEqual(requests, [
      readLatest,
      { method: "POST", path: "/v1/wick/issue", body: { project: "alpha", id: issue.id }, wickFields: undefined },
      ...timestampCases.map(() => readLatest),
      { ...readLatest, body: { project: "alpha", expectedProject: "beta" } },
    ]);
  });

  await t.test("an unknown write outcome is structured and never retried", { timeout: 15_000 }, async (t) => {
    const { invoke, https } = scratch(t);
    const params = { project: "alpha", id: "alpha-1", revision: "a".repeat(64), text: "Uncertain edit" };
    const requests = [];
    const { url, caFile } = await https({
      async handler(req, res) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString() });
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "write_outcome_unknown" }));
      },
    });
    const reply = await invoke({ url, operation: "observation.patch", params }, { NODE_EXTRA_CA_CERTS: caFile });
    failure(reply, "write_outcome_unknown");
    assert.deepEqual(requests.map(({ body, ...rest }) => ({ ...rest, body: JSON.parse(body) })),
      [{ method: "POST", path: "/v1/observation/patch", body: params }]);
  });
});
