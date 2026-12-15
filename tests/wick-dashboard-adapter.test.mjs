import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startHttpsFixture } from "./https-fixture.mjs";

const adapter = fileURLToPath(new URL("../bin/waystation-herdr.mjs", import.meta.url));
const exec = promisify(execFile);
const requestId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const editionId = "33333333-3333-4333-8333-333333333333";
const otherEditionId = "44444444-4444-4444-8444-444444444444";
const date = "2024-02-29";
const capturedAt = Date.parse(`${date}T12:00:00Z`);
const publishedAt = capturedAt + 1_000;
const run = { id: runId, deadline: capturedAt + 300_000 };
const portfolio = { project: null, projects: ["alpha", "beta"] };
const alpha = { project: "alpha", projects: ["alpha"] };
const oldAlpha = { project: "oldalpha", projects: ["oldalpha"] };
const privateText = "Fixture dashboard prose must not escape a rejected response.";

function bundle(scope, id = editionId) {
  return {
    id, scope, capturedAt, publishedAt,
    document: {
      version: 1,
      brief: { text: privateText, refs: [] },
      blocks: [
        { type: "text", text: "Keep this first.", refs: [] },
        { type: "text", text: "Keep this second.", refs: [] },
      ],
    },
    evidence: {
      projects: scope.projects.map((project) => ({ project })),
      issues: scope.projects.map((project) => ({ id: `${project}-1`, project })),
      series: [],
    },
  };
}

const emptyLatest = (scope) => ({ scope, edition: null, run: null, outcome: null });
const savedLatest = (scope) => ({ ...emptyLatest(scope), edition: bundle(scope), run });

async function fixture(t) {
  const cwd = await mkdtemp("/tmp/opencode/ws-dashboard-adapter-");
  const disposers = [];
  t.after(async () => {
    try {
      for (const close of disposers.reverse()) await close();
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await assert.rejects(access(cwd), { code: "ENOENT" });
    }
  });
  const requests = [];
  let response = { status: 404, body: { error: "not_found" } };
  const { url, caFile } = await startHttpsFixture({ after: (close) => disposers.push(close) }, cwd, {
    async handler(req, res) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      let body;
      try { body = JSON.parse(text); }
      catch { body = text; }
      requests.push({ method: req.method, path: req.url, body });
      if (response.disconnect) {
        res.destroy();
        return;
      }
      res.writeHead(response.status ?? 200, { "content-type": "application/json", ...response.headers });
      res.end(JSON.stringify(response.body));
    },
  });

  async function invoke(operation, params, { project, origin = url, trust = true } = {}) {
    const env = {
      PATH: process.env.PATH, HOME: cwd, XDG_CONFIG_HOME: join(cwd, "config"),
      XDG_CACHE_HOME: join(cwd, "cache"), XDG_DATA_HOME: join(cwd, "data"),
      XDG_STATE_HOME: join(cwd, "state"), XDG_RUNTIME_DIR: cwd, TMPDIR: cwd,
      WAYSTATION_MODE: "local", WAYSTATION_URL: "not-an-origin", WAYSTATION_PROJECT: "ambient",
      ...(trust ? { NODE_EXTRA_CA_CERTS: caFile } : { NODE_TLS_REJECT_UNAUTHORIZED: "0" }),
    };
    const request = { url: origin, project, operation: `dashboard.${operation}`, params };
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

  return { invoke, requests, url, replyWith: (next) => { response = next; } };
}

const post = (operation, body) => ({ method: "POST", path: `/v1/wick/dashboard/${operation}`, body });

function success(reply, result, label) {
  assert.equal(reply?.ok, true, `${label}: ${JSON.stringify(reply)}`);
  assert.deepEqual(reply.result, result, label);
}

function failure(reply, label) {
  assert.equal(reply?.ok, false, `${label}: ${JSON.stringify(reply)}`);
  assert.match(reply.error?.code ?? "", /\S/, label);
  assert.match(reply.error?.message ?? "", /\S/, label);
  assert.deepEqual(Object.keys(reply).sort(), ["error", "ok"], label);
  assert.ok(!JSON.stringify(reply).includes(privateText), `${label}: rejected edition leaked`);
}

const operations = [
  ["latest", {}, (scope) => savedLatest(scope)],
  ["refresh", { trigger: "open", requestId }, (scope) => ({ scope, status: "joined", run, latestEditionId: editionId })],
  ["wait", { runId }, (scope) => ({ scope, status: "published", editionId })],
  ["history", { date }, (scope) => ({ scope, editions: [{ id: editionId, publishedAt }] })],
  ["edition", { editionId }, (scope) => ({ scope, edition: bundle(scope) })],
];

test("dashboard operations use verified HTTPS and forward layout pins on every route", { timeout: 25_000 }, async (t) => {
  const service = await fixture(t);
  const expected = [];
  for (const [operation, params, result] of operations) {
    service.replyWith({ body: result(alpha) });
    success(await service.invoke(operation, params, { project: "alpha" }), result(alpha), operation);
    expected.push(post(operation, { ...params, project: "alpha" }));
  }

  const unpinned = [
    ["latest", {}, savedLatest(portfolio)],
    ["latest", { requestId }, { ...emptyLatest(portfolio), outcome: { status: "unknown" } }],
    ["refresh", { trigger: "manual", requestId }, { scope: portfolio, status: "started", run, latestEditionId: null }],
    ...["fresh", "deferred", "busy"].map((status) => [
      "refresh", { trigger: "open", requestId }, { scope: portfolio, status, run: null, latestEditionId: editionId },
    ]),
    ["refresh", { trigger: "open", requestId }, {
      scope: { project: null, projects: [] }, status: "empty", run: null, latestEditionId: null,
    }],
    ...["pending", "failed", "stale"].map((status) => ["wait", { runId }, { scope: portfolio, status }]),
  ];
  for (const [operation, params, result] of unpinned) {
    service.replyWith({ body: result });
    success(await service.invoke(operation, params), result, operation);
    expected.push(post(operation, params));
  }
  assert.deepEqual(service.requests, expected);
});

test("dashboard adapter forwards recent history without a UTC date for pinned and portfolio scopes",
  { timeout: 20_000 }, async (t) => {
    const service = await fixture(t);
    const editions = [
      { id: otherEditionId, publishedAt: publishedAt + 60_000 },
      { id: editionId, publishedAt },
    ];
    const pinned = { scope: alpha, editions };
    service.replyWith({ body: pinned });
    success(await service.invoke("history", {}, { project: "alpha" }), pinned, "pinned recent history");

    const unpinned = { scope: portfolio, editions: [] };
    service.replyWith({ body: unpinned });
    success(await service.invoke("history", {}), unpinned, "empty portfolio recent history");
    assert.deepEqual(service.requests, [post("history", { project: "alpha" }), post("history", {})]);
  });

test("dashboard verifies a configured alias and preserves the historical edition's original scope", { timeout: 20_000 }, async (t) => {
  const service = await fixture(t);
  const latest = savedLatest(alpha);
  service.replyWith({ body: latest });
  failure(await service.invoke("latest", {}, { project: "oldalpha" }), "no proof of alias");

  const headers = { "waystation-project-aliases": JSON.stringify([["oldalpha", "alpha"]]) };
  service.replyWith({ body: latest, headers });
  success(await service.invoke("latest", {}, { project: "oldalpha" }), latest, "verified alias");

  const replay = { scope: alpha, edition: bundle(oldAlpha) };
  service.replyWith({ body: replay, headers });
  success(await service.invoke("edition", { editionId }, { project: "alpha" }), replay, "replay across rename");
  assert.deepEqual(service.requests, [
    post("latest", { project: "oldalpha" }),
    post("latest", { project: "oldalpha" }),
    post("edition", { project: "alpha", editionId }),
  ]);
});

test("pinned dashboard reads preserve captured fields but omit unknown edition data", { timeout: 20_000 }, async (t) => {
  const service = await fixture(t);
  const edition = {
    ...bundle(alpha),
    runId, previousEditionId: otherEditionId, selector: "alpha",
    timeZone: "UTC", trigger: "manual", schemaVersion: 1, rendererVersion: 1, promptVersion: 1,
    model: "fixture/model", durationMs: publishedAt - capturedAt,
    usage: {
      tokens: { input: 120, output: 40, reasoning: 7, cache: { read: 30, write: 10 } },
      cost: 0.0125,
    },
  };
  const unrelatedProjectText = "Captured notes from beta must not reach the alpha view.";
  for (const [operation, params, expected] of [
    ["latest", {}, { ...savedLatest(alpha), edition }],
    ["edition", { editionId }, { scope: alpha, edition }],
  ]) {
    service.replyWith({
      body: {
        ...expected,
        edition: { ...edition, futureContext: { project: "beta", text: unrelatedProjectText } },
      },
    });
    const reply = await service.invoke(operation, params, { project: "alpha" });
    success(reply, expected, operation);
    assert.ok(!JSON.stringify(reply).includes(unrelatedProjectText), `${operation}: unrelated project data leaked`);
  }
  assert.deepEqual(service.requests, [
    post("latest", { project: "alpha" }),
    post("edition", { project: "alpha", editionId }),
  ]);
});

test("dashboard adapter preserves citable archived sources without widening a renamed pin", { timeout: 20_000 }, async (t) => {
  const service = await fixture(t);
  const edition = bundle(oldAlpha);
  const ref = "source-archived-read";
  edition.document.brief.refs = [ref];
  edition.evidence.sources = {
    [ref]: { tool: "wick_dashboard_read", project: "oldalpha", path: "docs/handoff.txt", excerpt: "Archived handoff." },
  };
  const headers = { "waystation-project-aliases": JSON.stringify([["oldalpha", "alpha"]]) };
  const operation = "edition";
  const params = { editionId };
  const expected = { scope: alpha, edition };
  service.replyWith({ body: expected, headers });
  success(await service.invoke(operation, params, { project: "alpha" }), expected, "source survives archive selection");

  for (const changes of [{ project: "beta" }, { path: "/tmp/private/handoff.txt" }]) {
    const unsafe = structuredClone(expected);
    Object.assign(unsafe.edition.evidence.sources[ref], changes);
    service.replyWith({ body: unsafe, headers });
    failure(await service.invoke(operation, params, { project: "alpha" }), "invalid cited provenance");
  }
});

test("dashboard rejects invalid local parameters and cannot override or drop a configured pin", { timeout: 25_000 }, async (t) => {
  const service = await fixture(t);
  service.replyWith({ body: savedLatest(portfolio) });
  const invalid = [
    ["latest", null],
    ["latest", { requestId: "not-a-uuid" }],
    ["latest", { project: "alpha" }, { project: "alpha" }],
    ["latest", { project: "beta" }, { project: "alpha" }],
    ["latest", { projects: ["alpha"] }],
    ["latest", { expectedProject: "alpha" }],
    ["refresh", { trigger: "manual" }],
    ["refresh", { trigger: "timer", requestId }],
    ["refresh", { trigger: "open", requestId, prompt: "Do not accept arbitrary prompts" }],
    ["wait", {}],
    ["wait", { runId: 1 }],
    ["history", { date: "2025-02-29" }],
    ["history", { date: `${date}T00:00:00Z` }],
    ["edition", { editionId: "not-a-uuid" }],
    ["latest", {}, { project: "global" }],
    ["latest", {}, { project: "" }],
    ["latest", {}, { project: null }],
    ["latest", {}, { origin: service.url.replace("https:", "http:") }],
    ["latest", {}, { origin: `${service.url}/extra` }],
    ["latest", {}, { trust: false }],
  ];
  for (const [operation, params, config] of invalid) {
    failure(await service.invoke(operation, params, config), `${operation} ${JSON.stringify({ params, config })}`);
  }
  assert.deepEqual(service.requests, [], "invalid requests must not reach the HTTPS handler");
});

test("dashboard rejects scope mismatches, including a wider 200 for a pinned request", { timeout: 25_000 }, async (t) => {
  const service = await fixture(t);
  for (const [operation, params, result] of operations) {
    service.replyWith({ body: result(portfolio) });
    failure(await service.invoke(operation, params, { project: "alpha" }), `${operation}: dropped pin`);
  }
  for (const scope of [undefined, { project: "beta", projects: ["beta"] },
    { project: "alpha", projects: ["alpha", "beta"] }]) {
    service.replyWith({ body: { ...savedLatest(alpha), scope } });
    failure(await service.invoke("latest", {}, { project: "alpha" }), `pinned latest: ${JSON.stringify(scope)}`);
  }
  service.replyWith({ body: savedLatest(alpha) });
  failure(await service.invoke("latest", {}), "portfolio latest cannot be replaced by a pinned result");
  assert.deepEqual(service.requests, [
    ...operations.map(([operation, params]) => post(operation, { ...params, project: "alpha" })),
    post("latest", { project: "alpha" }), post("latest", { project: "alpha" }),
    post("latest", { project: "alpha" }), post("latest", {}),
  ]);
});

test("dashboard rejects malformed successful responses before exposing content", { timeout: 25_000 }, async (t) => {
  const service = await fixture(t);
  const valid = savedLatest(alpha);
  const malformed = [
    ["latest", {}, { ...valid, edition: { ...valid.edition, scope: portfolio } }],
    ["latest", {}, { ...valid, run: { ...run, deadline: "tomorrow" } }],
    ["latest", {}, { ...valid, edition: {
      ...valid.edition, document: { ...valid.edition.document, version: 999 },
    } }],
    ["latest", {}, { ...valid, edition: {
      ...valid.edition, document: { ...valid.edition.document, brief: { text: privateText, refs: [42] } },
    } }],
    ["latest", {}, { ...valid, edition: {
      ...valid.edition, document: {
        ...valid.edition.document, blocks: [{ type: "text", text: "é".repeat(40 * 1024), refs: [] }],
      },
    } }],
    ["latest", {}, { ...valid, edition: {
      ...valid.edition, evidence: { ...valid.edition.evidence, issues: [{ id: "beta-1", project: "beta" }] },
    } }],
    ["refresh", { trigger: "manual", requestId }, { scope: alpha, status: "started", run: null, latestEditionId: null }],
    ["wait", { runId }, { scope: alpha, status: "published" }],
    ["history", { date }, { scope: alpha, editions: [{ id: editionId, publishedAt: "yesterday" }] }],
    ["edition", { editionId }, { scope: alpha, edition: bundle(alpha, otherEditionId) }],
  ];
  for (const [operation, params, body] of malformed) {
    service.replyWith({ body });
    failure(await service.invoke(operation, params, { project: "alpha" }), operation);
  }
  assert.deepEqual(service.requests, malformed.map(([operation, params]) => post(operation, { ...params, project: "alpha" })));
});

test("dashboard does not retry a lost refresh acknowledgment or fall back on an older service", { timeout: 20_000 }, async (t) => {
  const service = await fixture(t);
  const params = { trigger: "manual", requestId };
  service.replyWith({ disconnect: true });
  failure(await service.invoke("refresh", params, { project: "alpha" }), "lost acknowledgment");
  service.replyWith({ status: 404, body: { error: "not_found" } });
  failure(await service.invoke("latest", {}, { project: "alpha" }), "older service");
  assert.deepEqual(service.requests, [post("refresh", { ...params, project: "alpha" }), post("latest", { project: "alpha" })]);
});
