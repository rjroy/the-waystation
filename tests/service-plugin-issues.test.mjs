import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import plugin from "../src/server.mjs";
import { workRpc } from "../src/work-rpc.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";
import { trustFixtureAuthorities } from "./opencode/tls.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const issueNames = [
  "claim", "create", "find", "get", "patch", "release", "takeover",
  "transfer_confirm", "transfer_preview",
].map((name) => `waystation_issue_${name}`);
const publicInputs = {
  claim: [["id"], ["id"]],
  create: [["type", "name"], ["type", "name", "project", "parent", "blocked_by", "priority", "status", "description", "notes"]],
  find: [[], ["query", "project"]],
  get: [["id"], ["id"]],
  patch: [["id", "revision", "changes"], ["id", "revision", "changes"]],
  release: [["id", "epoch", "generation"], ["id", "epoch", "generation"]],
  takeover: [["id", "previousSession", "epoch", "generation"], ["id", "previousSession", "epoch", "generation"]],
  transfer_confirm: [["id", "destination", "token"], ["id", "destination", "token"]],
  transfer_preview: [["id", "destination"], ["id", "destination"]],
};

test("service issue tools use host session and service authority", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-plugin-issues-");
  const repo = join(dir, "repo");
  const store = join(dir, "decoy");
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("WAYSTATION_") || key.startsWith("GIT_") || key === "NODE_TLS_REJECT_UNAUTHORIZED") delete process.env[key];
  }
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = join(dir, "no-gitconfig");
  const run = (executable, args, input) => {
    const result = spawnSync(executable, args, {
      cwd: dir, env: { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" },
      input: input && JSON.stringify(input), encoding: "utf8", timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  mkdirSync(repo);
  run("git", ["init", "-q", repo]);
  run("git", ["-C", repo, "remote", "add", "origin", "git@github.com:Acme/Alpha.git"]);
  const admin = join(root, "bin", "waystation.mjs");
  run(process.execPath, [admin, "init"]);
  run(process.execPath, [admin, "register", "alpha", repo]);
  const issue = JSON.parse(run(process.execPath, [join(root, "bin", "waystation-issue.mjs"), "create"],
    { project: "alpha", type: "task", name: "Decoy issue" }));
  const revision = issue.revision;
  assert.match(revision, /^[a-f0-9]{64}$/);
  const serviceIssue = { ...issue, notes: "service-only" };
  const claimedIssue = {
    ...serviceIssue, status: "in-progress", ready: false, claim_generation: 1,
    claim: { session: "host-session", generation: 1, epoch: "11111111-1111-4111-8111-111111111111" },
  };
  const legacyIssue = { ...claimedIssue, claim: { ...claimedIssue.claim, session: "runner:123" } };
  const legacyPatched = { ...legacyIssue, name: "Legacy edited", revision: "a".repeat(64) };
  const extendedIssue = (value) => ({
    ...value, futureIssueField: { revision: "unrecognized" }, claim: { ...value.claim, futureClaimField: true },
  });
  const issuePath = join(store, "issues", `${issue.id}.md`);
  const beforeIssueBytes = readFileSync(issuePath);
  const requests = [];
  const row = { id: issue.id, name: "HTTPS-only row", priority: null, blocked: false };
  const work = { project: "alpha", ready: [row], inProgress: [] };
  const workIssue = { ...row, status: "open", description: "HTTPS-only detail", notes: "" };
  let legacyResponse = false;
  let holdWork;
  const clippedFind = { project: "alpha", truncated: false, issues: [{
    id: issue.id, name: " ".repeat(512), type: " ".repeat(128),
    status: "open", priority: null, parent: null,
  }] };
  const endpoint = await startHttpsFixture(t, dir, { handler(req, res) {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ method: req.method, path: req.url, body });
      if (req.url === "/v1/work" && holdWork) {
        holdWork(res);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/v1/work") res.end(JSON.stringify({
        ...work, futureWorkField: true, ready: [{ ...row, futureRowField: true }],
      }));
      else if (req.url === "/v1/work/issue") res.end(JSON.stringify({ ...workIssue, futureDetailField: true }));
      else if (req.url === "/v1/issue/find") res.end(JSON.stringify(clippedFind));
      else if (legacyResponse && req.url === "/v1/issue/get") res.end(JSON.stringify(extendedIssue(legacyIssue)));
      else if (legacyResponse && req.url === "/v1/issue/patch") res.end(JSON.stringify(legacyPatched));
      else res.end(JSON.stringify(req.url === "/v1/issue/claim" ? claimedIssue :
        req.url === "/v1/issue/patch" ? { ...serviceIssue, name: "Edited" } : serviceIssue));
    });
  } });
  trustFixtureAuthorities(t, endpoint.ca);

  async function mount(options = {}) {
    const tools = new Map();
    const registrations = [];
    const ctx = {
      options, location: { directory: repo },
      rpc: { async register(contract, handlers) { registrations.push({ contract, handlers }); } },
      tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); } },
      session: {
        async get({ sessionID }) {
          if (sessionID === "unknown") return null;
          if (sessionID === "forged") return { id: "different-session", location: { directory: repo } };
          if (sessionID === "other-checkout") return { id: sessionID, location: { directory: dir } };
          return { id: sessionID, location: { directory: repo } };
        },
        async hook() {},
      },
    };
    await plugin.setup(ctx);
    return { tools, registrations };
  }

  process.env.WAYSTATION_STORE = store;
  process.env.WAYSTATION_MODE = "service";
  process.env.WAYSTATION_URL = endpoint.url;
  process.env.WAYSTATION_PROJECT = "alpha";
  const service = await mount();
  const context = { sessionID: "host-session" };
  const issueRequests = () => requests.filter((request) => request.path.startsWith("/v1/issue/"));

  await t.test("registers existing issue schemas and preserves the work RPC", () => {
    assert.deepEqual([...service.tools.keys()].filter((name) => name.startsWith("waystation_issue_")).sort(), issueNames);
    for (const [operation, [required, properties]] of Object.entries(publicInputs)) {
      const schema = service.tools.get(`waystation_issue_${operation}`).input;
      assert.equal(schema.type, "object", operation);
      assert.equal(schema.additionalProperties, false, operation);
      assert.deepEqual([...schema.required].sort(), required.sort(), operation);
      assert.deepEqual(Object.keys(schema.properties).sort(), properties.sort(), operation);
    }
    const changes = service.tools.get("waystation_issue_patch").input.properties.changes;
    assert.equal(changes.additionalProperties, false);
    assert.deepEqual(Object.keys(changes.properties).sort(),
      ["blocked_by", "description", "name", "notes", "parent", "priority", "status", "type"]);
    assert.deepEqual(service.tools.get("waystation_issue_release").input.properties.generation, { type: "integer", minimum: 1 });
    assert.deepEqual([...service.tools.keys()].filter((name) =>
      name.startsWith("waystation_knowledge_") && name !== "waystation_knowledge_get"), []);
    assert.equal(service.registrations.length, 1);
    assert.equal(service.registrations[0].contract, workRpc);
    assert.deepEqual(Object.keys(service.registrations[0].handlers).sort(), ["issue", "work"]);
  });

  await t.test("the TUI RPC reads work and issue detail over HTTPS using the host checkout", async () => {
    delete process.env.WAYSTATION_PROJECT;
    try {
      const { registrations } = await mount();
      const handlers = registrations[0].handlers;
      const rpcContext = {
        signal: new AbortController().signal,
        error: (type, message) => ({ type, message }),
      };
      const before = requests.length;
      for (const sessionID of ["unknown", "forged", "other-checkout"]) {
        const rejected = await handlers.work({ sessionID }, rpcContext);
        assert.match(rejected.type, /read_failed|session_unavailable|location_mismatch/);
      }
      assert.equal(requests.length, before);
      const input = { sessionID: "host-session" };
      assert.deepEqual(await handlers.work(input, rpcContext), work);
      assert.deepEqual(await handlers.issue({ ...input, id: issue.id, project: "alpha" }, rpcContext), workIssue);
      const rejected = await handlers.issue({ ...input, id: issue.id, project: "beta" }, rpcContext);
      assert.equal(rejected.type, "issue_unavailable");
      const repository = "github.com/acme/alpha";
      assert.deepEqual(requests.slice(before), [
        { method: "POST", path: "/v1/work", body: { repository } },
        { method: "POST", path: "/v1/work", body: { repository } },
        { method: "POST", path: "/v1/work/issue", body: { repository, expectedProject: "alpha", id: issue.id } },
        { method: "POST", path: "/v1/work", body: { repository } },
      ]);
      assert.deepEqual(readFileSync(issuePath), beforeIssueBytes);
    } finally {
      process.env.WAYSTATION_PROJECT = "alpha";
    }
  });

  await t.test("claim and revision patch send actual session and explicit scope", async () => {
    assert.ok(service.tools.has("waystation_issue_patch"), "service patch tool missing");
    const count = issueRequests().length;
    const claim = await service.tools.get("waystation_issue_claim").execute({ id: issue.id }, context);
    const patch = await service.tools.get("waystation_issue_patch").execute(
      { id: issue.id, revision, changes: { name: "Edited" } }, context);
    assert.deepEqual(issueRequests().slice(count), [
      { method: "POST", path: "/v1/issue/claim", body: { project: "alpha", session: "host-session", id: issue.id } },
      { method: "POST", path: "/v1/issue/patch", body: {
        project: "alpha", session: "host-session", id: issue.id, revision, changes: { name: "Edited" },
      } },
    ]);
    assert.match(claim.content, /service-only/);
    assert.match(patch.content, /service-only/);
  });

  await t.test("get omits additive fields while both get and patch preserve a legacy claim owner", async () => {
    legacyResponse = true;
    const count = issueRequests().length;
    try {
      const get = await service.tools.get("waystation_issue_get").execute({ id: issue.id }, context);
      const patch = await service.tools.get("waystation_issue_patch").execute({
        id: issue.id, revision, changes: { name: "Legacy edited" },
      }, context);
      assert.deepEqual(issueRequests().slice(count), [
        { method: "POST", path: "/v1/issue/get", body: { project: "alpha", session: "host-session", id: issue.id } },
        { method: "POST", path: "/v1/issue/patch", body: {
          project: "alpha", session: "host-session", id: issue.id, revision, changes: { name: "Legacy edited" },
        } },
      ]);
      assert.deepEqual(JSON.parse(get.content), legacyIssue, "get must expose the legacy claim and takeover token");
      assert.deepEqual(JSON.parse(patch.content), legacyPatched, "patch must expose the completed result, not an unknown outcome");
    } finally {
      legacyResponse = false;
    }
  });

  await t.test("find accepts whitespace-only clipped name and type previews", async () => {
    const count = issueRequests().length;
    const result = await service.tools.get("waystation_issue_find").execute({ query: "fixture" }, context);
    assert.deepEqual(issueRequests().slice(count), [{
      method: "POST", path: "/v1/issue/find", body: { project: "alpha", session: "host-session", query: "fixture" },
    }]);
    assert.deepEqual(JSON.parse(result.content), clippedFind);
  });

  await t.test("untrusted input and unknown host session cannot override authority", async () => {
    const count = issueRequests().length;
    const claim = service.tools.get("waystation_issue_claim");
    const result = await claim.execute({ id: issue.id, session: "forged", project: "beta", repository: "github.com/evil/repo" }, context);
    const sent = issueRequests().slice(count);
    if (sent.length) {
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].body, { project: "alpha", session: "host-session", id: issue.id });
    } else assert.match(result.content, /fail|error|invalid|reject/i);
    const prior = issueRequests().length;
    const unknown = await claim.execute({ id: issue.id }, { sessionID: "unknown" });
    assert.match(unknown.content, /fail|error|unavailable|unknown/i);
    assert.equal(issueRequests().length, prior);
  });

  await t.test("repository-scoped issue requests use the canonical calling repository", async () => {
    delete process.env.WAYSTATION_PROJECT;
    const repositoryService = await mount();
    const count = issueRequests().length;
    await repositoryService.tools.get("waystation_issue_claim").execute({ id: issue.id }, context);
    const sent = issueRequests().slice(count);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].method, "POST");
    assert.equal(sent[0].path, "/v1/issue/claim");
    assert.equal(sent[0].body.repository, "github.com/acme/alpha");
    assert.equal(sent[0].body.session, "host-session");
    assert.equal(sent[0].body.id, issue.id);
    assert.equal(sent[0].body.expectedProject, "alpha");
    assert.equal(Object.hasOwn(sent[0].body, "project"), false);
  });

  await t.test("aborting a pending repository lookup does not submit a claim", async () => {
    delete process.env.WAYSTATION_PROJECT;
    const repositoryService = await mount();
    const controller = new AbortController();
    const count = issueRequests().length;
    let receiveWork;
    const pendingWork = new Promise((resolve) => { receiveWork = resolve; });
    holdWork = receiveWork;
    try {
      const pending = repositoryService.tools.get("waystation_issue_claim")
        .execute({ id: issue.id }, { ...context, signal: controller.signal });
      const response = await Promise.race([pendingWork, pending.then(() => null)]);
      assert.ok(response, "claim must resolve scope through the HTTPS service");
      controller.abort();
      if (!response.destroyed) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ project: "alpha", ready: [], inProgress: [] }));
      }
      const outcome = await pending.catch((error) => ({ content: error.message }));
      assert.deepEqual(issueRequests().slice(count), [], "aborted preflight must not submit a mutation");
      assert.match(outcome.content, /abort|cancel|fail|error/i);
    } finally {
      holdWork = undefined;
    }
  });

  await t.test("outage fails without writing the local decoy", async () => {
    process.env.WAYSTATION_PROJECT = "alpha";
    await endpoint.close();
    const count = issueRequests().length;
    const result = await service.tools.get("waystation_issue_claim").execute({ id: issue.id }, context);
    assert.match(result.content, /fail|error|unavailable|cannot/i);
    assert.equal(issueRequests().length, count);
    assert.deepEqual(readFileSync(issuePath), beforeIssueBytes);
  });
});
