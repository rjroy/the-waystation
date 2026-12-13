import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import plugin from "../src/server.mjs";
import {
  requireServiceConfig, serviceEnvironment, serviceIssueList, serviceMode, serviceRefresh,
} from "../src/service-client.mjs";
import { workRpc } from "../src/work-rpc.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";
import { trustFixtureAuthorities } from "./opencode/tls.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
const issueCli = join(root, "bin", "waystation-issue.mjs");

test("plugin service mode uses the configured authority and refuses local mutations", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-client-");
  const savedEnv = { ...process.env };
  const savedCAs = getCACertificates("default");
  let fixture;
  let upgradedSocket;
  t.after(async () => {
    try {
      upgradedSocket?.destroy();
      await fixture?.close();
    } finally {
      setDefaultCACertificates(savedCAs);
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("WAYSTATION_") || key === "GIT_DIR" || key === "GIT_WORK_TREE") delete process.env[key];
  }
  const canonicalRepo = join(dir, "canonical");
  const decoyRepo = join(dir, "decoy");
  const canonicalStore = join(dir, "authority");
  const decoyStore = join(dir, "local");
  mkdirSync(canonicalRepo);
  mkdirSync(decoyRepo);
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1", WAYSTATION_MODE: "local",
  };
  function command(store, executable, args, input) {
    const result = spawnSync(executable, args, {
      cwd: dir, env: { ...env, WAYSTATION_STORE: store },
      input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  function setupStore(store, repo, project, name) {
    command(store, "git", ["init", "-q", repo]);
    command(store, process.execPath, [admin, "init"]);
    command(store, process.execPath, [admin, "register", project, repo]);
    return JSON.parse(command(store, process.execPath, [issueCli, "create"], { project, type: "task", name }));
  }
  const canonical = setupStore(canonicalStore, canonicalRepo, "alpha", "Authority-only work");
  const decoy = setupStore(decoyStore, decoyRepo, "beta", "Decoy-only work");
  const issuePath = join(decoyStore, "issues", `${decoy.id}.md`);
  const before = readFileSync(issuePath);
  const requests = [];
  let replyMode = "work";
  const response = {
    project: "alpha", inProgress: [],
    ready: [{ id: canonical.id, name: "Authority-only work", priority: null, blocked: false }],
  };
  function handler(req, res) {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body;
      try { body = JSON.parse(text); } catch { body = text; }
      requests.push({ method: req.method, path: req.url, body });
      if (req.method === "POST" && req.url === "/v1/work") {
        if (replyMode === "upgrade") {
          // Leave the upgraded connection open: a request close is not a
          // completed response, and must not disarm the client's deadline.
          upgradedSocket = res.socket;
          upgradedSocket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: fixture\r\n\r\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(response) + (replyMode === "oversized" ? " ".repeat(1024 * 1024 + 1) : ""));
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unassociated mutation refused" }));
      }
    });
  }
  fixture = await startHttpsFixture(t, dir, { handler });
  setDefaultCACertificates([fixture.ca.toString("utf8")]);
  process.env.WAYSTATION_STORE = decoyStore;
  process.env.WAYSTATION_URL = fixture.url;
  process.env.WAYSTATION_PROJECT = "alpha";
  const tools = new Map();
  const accesses = [];
  const registrations = [];
  const sessionHooks = [];
  const ctx = {
    get options() {
      accesses.push("options");
      return { get store() { accesses.push("options.store"); return decoyStore; } };
    },
    location: { directory: decoyRepo },
    rpc: { async register(contract, handlers) { accesses.push("rpc"); registrations.push({ contract, handlers }); } },
    tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); } },
    session: {
      async get({ sessionID }) {
        accesses.push("session.get");
        return sessionID === "unknown" ? null : { id: sessionID, location: { directory: decoyRepo } };
      },
      async hook(event, handler) { sessionHooks.push({ event, handler }); },
    },
  };
  await plugin.setup(ctx);
  const context = { sessionID: "fixture-session" };
  const work = tools.get("waystation_work");
  const claim = tools.get("waystation_issue_claim");
  assert.ok(work && claim, "real plugin must register work and claim tools");

  await t.test("service setup registers supported tools, the work RPC, and one context primer without local integration", () => {
    assert.deepEqual([...tools.keys()].filter((name) => name.startsWith("waystation_issue_")).sort(), [
      "waystation_issue_claim", "waystation_issue_create", "waystation_issue_find", "waystation_issue_get",
      "waystation_issue_patch", "waystation_issue_release", "waystation_issue_takeover",
      "waystation_issue_transfer_confirm", "waystation_issue_transfer_preview",
    ]);
    assert.deepEqual([...tools.keys()].filter((name) =>
      name.startsWith("waystation_knowledge_") && name !== "waystation_knowledge_get"), []);
    assert.ok(accesses.includes("options"), "service setup must read plugin configuration");
    assert.deepEqual(accesses.filter((access) => access !== "options"), ["rpc"],
      "service setup must not access local store options or look up a session");
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].contract, workRpc);
    assert.deepEqual(Object.keys(registrations[0].handlers).sort(), ["issue", "work"]);
    assert.deepEqual(sessionHooks.map(({ event }) => event), ["context"]);
  });

  await t.test("work posts the explicit project and returns service work, not session-path work", async () => {
    const result = await work.execute({}, context);
    assert.deepEqual(requests, [{ method: "POST", path: "/v1/work", body: { project: "alpha" } }]);
    assert.match(result.content, /Project: alpha/);
    assert.match(result.content, /Authority-only work/);
    assert.match(result.content, new RegExp(canonical.id));
    assert.doesNotMatch(result.content, /Decoy-only work|Project: beta/);
  });

  await t.test("context primer reads only scoped authority work and replaces its previous text", async () => {
    const count = requests.length;
    const accessCount = accesses.length;
    const hostPart = { type: "text", text: "Host context" };
    const event = { ...context, system: [hostPart] };
    const [{ handler: prime }] = sessionHooks;
    await prime(event);
    await prime(event);
    assert.deepEqual(requests.slice(count), [
      { method: "POST", path: "/v1/work", body: { project: "alpha" } },
      { method: "POST", path: "/v1/work", body: { project: "alpha" } },
    ]);
    assert.deepEqual(accesses.slice(accessCount), [], "explicit project primer must not access local options or session paths");
    assert.equal(event.system.length, 2, "running the context hook again must not duplicate its primer");
    assert.deepEqual(event.system[0], { type: "text", text: "Host context" });
    assert.equal(event.system[1].type, "text");
    assert.match(event.system[1].text, /^\[Waystation context\] Active project: alpha\./);
    assert.doesNotMatch(event.system[1].text, /Decoy-only work|Project: beta/);
    assert.deepEqual(readFileSync(issuePath), before, "context primer must not mutate the decoy");
  });

  await t.test("unavailable HTTPS authority refuses instead of reading the writable decoy", async () => {
    const unavailable = await startHttpsFixture(t, mkdtempSync(join(dir, "unavailable-")), { handler });
    await unavailable.close();
    process.env.WAYSTATION_URL = unavailable.url;
    try {
      const count = requests.length;
      const result = await work.execute({}, context);
      assert.match(result.content, /cannot read work|unavailable|failed|error/i);
      assert.doesNotMatch(result.content, /Authority-only work|Decoy-only work|Project: beta/);
      assert.equal(requests.length, count, "must not continue reading from the previously configured authority");
    } finally {
      process.env.WAYSTATION_URL = fixture.url;
    }
  });

  await t.test("claim with unknown host session is refused without a local mutation or service call", async () => {
    const count = requests.length;
    const result = await claim.execute({ id: decoy.id }, { sessionID: "unknown" });
    assert.deepEqual(readFileSync(issuePath), before, "service-mode claim must not alter the decoy issue");
    assert.match(result.content, /refus|unavailable|unsupported|cannot|failed|error/i);
    assert.deepEqual(requests.slice(count), [], "unknown host session must not send a service request");
  });

  async function boundedWork() {
    let timer;
    try {
      return await Promise.race([
        work.execute({}, context),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("service work did not complete within 7 seconds")), 7000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  for (const [mode, title] of [
    ["upgrade", "unexpected HTTP upgrade completes with an error rather than hanging"],
    ["oversized", "oversized response refuses even when it starts with valid work JSON"],
  ]) {
    await t.test(title, async () => {
      replyMode = mode;
      const count = requests.length;
      try {
        const result = await boundedWork();
        assert.deepEqual(requests.slice(count), [{ method: "POST", path: "/v1/work", body: { project: "alpha" } }]);
        assert.match(result.content, /cannot read work|unavailable|failed|error/i);
        assert.doesNotMatch(result.content, /Authority-only work|Decoy-only work|Project: beta/);
        assert.deepEqual(readFileSync(issuePath), before, "failed service request must not mutate the decoy");
        assert.equal(accesses.includes("options.store"), false, "service tools must not access local store options");
        assert.deepEqual(sessionHooks.map(({ event }) => event), ["context"], "service tools must not register additional session hooks");
        assert.equal(registrations.length, 1, "service tools must not register additional RPCs");
      } finally {
        replyMode = "work";
      }
    });
  }

  await t.test("invalid service configuration fails before registering or accessing local integration", async () => {
    const https = { WAYSTATION_MODE: "service", WAYSTATION_URL: fixture.url, WAYSTATION_PROJECT: "alpha" };
    const socket = join(dir, "legacy.sock");
    const cases = [
      [{ ...https, WAYSTATION_MODE: "local" }, /WAYSTATION_MODE/],
      [{ ...https, WAYSTATION_MODE: "invalid" }, /WAYSTATION_MODE/],
      [{ ...https, WAYSTATION_SOCKET: socket }, /WAYSTATION_SOCKET/],
      [{ WAYSTATION_SOCKET: socket, WAYSTATION_PROJECT: "alpha" }, /WAYSTATION_SOCKET/],
      [{ WAYSTATION_MODE: "service", WAYSTATION_PROJECT: "alpha" }, /WAYSTATION_URL/],
      [{ ...https, WAYSTATION_PROJECT: "global" }, /WAYSTATION_PROJECT/],
      [{ ...https, WAYSTATION_PROJECT: "" }, /WAYSTATION_PROJECT/],
      [{ ...https, WAYSTATION_URL: "http://example.invalid" }, /WAYSTATION_URL/],
      [{ ...https, WAYSTATION_URL: "https://user:secret@example.invalid" }, /WAYSTATION_URL/],
    ];
    const keys = ["WAYSTATION_MODE", "WAYSTATION_SOCKET", "WAYSTATION_URL", "WAYSTATION_PROJECT"];
    const saved = Object.fromEntries(keys
      .map((key) => [key, process.env[key]]));
    try {
      for (const [config, expected] of cases) {
        for (const key of keys) delete process.env[key];
        Object.assign(process.env, config);
        const calls = [];
        const guarded = new Proxy({}, {
          get(_target, property) {
            if (property === "options") return {};
            calls.push(String(property));
            throw new Error(`unexpected context access: ${String(property)}`);
          },
        });
        await assert.rejects(() => plugin.setup(guarded), expected);
        assert.deepEqual(calls, [], `invalid config accessed host integration: ${JSON.stringify(config)}`);
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

test("service options override the HTTPS origin and project without changing the source environment", () => {
  const env = { WAYSTATION_MODE: "service", WAYSTATION_URL: "https://env.example.invalid", WAYSTATION_PROJECT: "alpha" };
  const options = { serviceUrl: "https://options.example.invalid", project: "beta" };
  const result = serviceEnvironment(options, env);
  assert.deepEqual(result, { WAYSTATION_MODE: "service", WAYSTATION_URL: options.serviceUrl, WAYSTATION_PROJECT: "beta" });
  assert.deepEqual(env, { WAYSTATION_MODE: "service", WAYSTATION_URL: "https://env.example.invalid", WAYSTATION_PROJECT: "alpha" });
  assert.deepEqual(serviceEnvironment({}, env), env);
  assert.equal(serviceMode(result), true);
  assert.doesNotThrow(() => requireServiceConfig(result));
});

test("shared service client rejects a legacy socket without an HTTPS origin", () => {
  assert.throws(() => requireServiceConfig({ WAYSTATION_SOCKET: "/tmp/legacy.sock", WAYSTATION_PROJECT: "alpha" }),
    /WAYSTATION_SOCKET/);
});

test("shared service client requires an HTTPS origin in explicit service mode", () => {
  assert.throws(() => requireServiceConfig({ WAYSTATION_MODE: "service", WAYSTATION_PROJECT: "alpha" }),
    /WAYSTATION_URL/);
});

test("shared service client rejects the legacy socket option even with an HTTPS origin", () => {
  const env = { WAYSTATION_URL: "https://example.invalid", WAYSTATION_PROJECT: "alpha" };
  assert.throws(() => requireServiceConfig(serviceEnvironment({ serviceSocket: "/tmp/legacy.sock" }, env)),
    /serviceSocket|WAYSTATION_SOCKET/);
});

test("list and refresh project known response fields without relaxing cursor or reference checks", async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-tolerant-reads-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  const replies = [];
  const { url, ca } = await startHttpsFixture(t, dir, { async handler(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
    const response = replies.shift();
    res.writeHead(response ? 200 : 500, { "content-type": "application/json" });
    res.end(JSON.stringify(response ?? { error: "unexpected_fixture_request" }));
  } });
  trustFixtureAuthorities(t, ca);
  const project = "alpha";
  const env = { WAYSTATION_URL: url, WAYSTATION_PROJECT: project };

  await t.test("issue list ignores additive fields but rejects malformed required fields and cursors", async () => {
    const first = { id: "alpha-1", name: "First task", priority: "P2", status: "open" };
    const second = { ...first, id: "alpha-2", name: "Second task" };
    const page = (row, fields = {}) => ({ project, issues: [{ ...row, futureRow: true }], ...fields, futurePage: true });
    const list = () => serviceIssueList({ project, priority: "P2" }, env);
    replies.push(page(first, { next: first.id }), page(second));
    assert.deepEqual(await list(), { project, issues: [first, second] });

    for (const [label, malformedPage] of [
      ["null cursor", page(first, { next: null })],
      ["null row name", page({ ...first, name: null })],
    ]) {
      replies.push(malformedPage);
      await assert.rejects(list, /Invalid service issue list/, label);
    }
    const base = { method: "POST", path: "/v1/issue/list", body: { project, priority: "P2" } };
    assert.deepEqual(requests.splice(0), [
      base, { ...base, body: { ...base.body, after: first.id } }, base, base,
    ]);
  });

  await t.test("refresh discards additive fields but still matches every requested reference", async () => {
    const issueRef = { project: "beta", id: "beta-1" };
    const knowledgeRef = { scope: "global", path: "missing.md" };
    const input = { issueRefs: [issueRef], knowledgeRefs: [knowledgeRef] };
    const workRow = { project, id: "alpha-1", name: "Ready task", status: "open", blocked: false, priority: null };
    const ready = { ...workRow, type: "task", parent: null, blocked_by: [] };
    const claim = { session: "runner:123", generation: 2, epoch: "11111111-1111-4111-8111-111111111111" };
    const claimed = {
      ...workRow, id: "alpha-1.1", name: "Claimed task", status: "in-progress",
      type: "task", parent: ready.id, blocked_by: ["beta-2"], blocked: true,
      claim, claim_generation: claim.generation,
    };
    const unclaimed = { ...workRow, id: "alpha-3", name: "Unclaimed task", status: "in-progress" };
    const storageFields = {
      created_at: "2025-01-01T00:00:00.000Z", body_divider: "fixture-divider",
      description_bytes: 17, notes_bytes: 0,
    };
    const extendedClaimed = {
      ...claimed, ...storageFields, futureRow: true, claim: { ...claim, futureClaimField: true },
    };
    const result = {
      work: { project, inProgress: [claimed, unclaimed], ready: [ready] }, issues: [], knowledge: [],
      missing: { issueIds: [], knowledgePaths: [], issueRefs: [issueRef], knowledgeRefs: [knowledgeRef] },
    };
    const extended = {
      ...result, futureEnvelope: true,
      work: {
        ...result.work, futureWork: true, ready: [{ ...ready, ...storageFields, futureRow: true }],
        inProgress: [extendedClaimed, unclaimed],
      },
      missing: {
        ...result.missing, futureMissing: true,
        issueRefs: [{ ...issueRef, futureIssueRef: true }],
        knowledgeRefs: [{ ...knowledgeRef, futureKnowledgeRef: true }],
      },
    };
    const refresh = (params = input) => serviceRefresh(params, env, undefined, project);
    replies.push(extended, {
      ...extended, missing: { ...extended.missing, issueRefs: [{ ...issueRef, project: "gamma", futureIssueRef: true }] },
    });
    assert.deepEqual(await refresh(), result);
    await assert.rejects(refresh, /Invalid service refresh response/);
    const malformedRows = [
      ["invalid claim owner", { ...extendedClaimed, claim: { ...claim, session: 42 } }],
      ["invalid claim epoch", { ...extendedClaimed, claim: { ...claim, epoch: null } }],
      ["invalid nested claim generation", { ...extendedClaimed, claim: { ...claim, generation: "2" } }],
      ["invalid row claim generation", { ...extendedClaimed, claim_generation: -1 }],
      ["invalid issue type", { ...extendedClaimed, type: "" }],
      ["invalid parent", { ...extendedClaimed, parent: true }],
      ["invalid blocker IDs", { ...extendedClaimed, blocked_by: [42] }],
    ];
    for (const [label, malformed] of malformedRows) {
      replies.push({ ...extended, work: { ...extended.work, inProgress: [malformed] } });
      await assert.rejects(refresh, /Invalid service refresh response/, label);
    }
    await assert.rejects(() => refresh({ ...input, issueRefs: [{ ...issueRef, futureIssueRef: true }] }), /Invalid refresh input/);
    const post = { method: "POST", path: "/v1/refresh", body: { project, ...input } };
    assert.deepEqual(requests, [post, post, ...malformedRows.map(() => post)]);
  });
});
