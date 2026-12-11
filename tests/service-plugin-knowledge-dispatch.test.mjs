import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import plugin from "../src/server.mjs";

test("service import dispatches only verified native workers", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-plugin-dispatch-");
  const repo = join(dir, "repo");
  const socket = join(dir, "daemon.sock");
  const hostFile = join(dir, "host.json");
  const hostId = "synthetic-dispatch-host";
  const token = "synthetic-dispatch-secret";
  const saved = { ...process.env };
  const connections = new Set();
  const events = [];
  const timeline = [];
  const proposals = [];
  const reservations = new Map();
  const revision = "a".repeat(64);
  const epoch = randomUUID();
  let duplicate = false;
  let promptFailure = false;
  let holdProposal;
  let modernProposal = false;
  let server;
  t.after(async () => {
    try {
      for (const connection of connections) connection.destroy();
      if (server?.listening) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("WAYSTATION_") || key.startsWith("GIT_")) delete process.env[key];
  }
  mkdirSync(repo);
  writeFileSync(hostFile, JSON.stringify({ hostId, token, serviceSocket: socket }), { mode: 0o600 });
  process.env.WAYSTATION_MODE = "service";
  process.env.WAYSTATION_SOCKET = socket;
  process.env.WAYSTATION_PROJECT = "alpha";
  const legacyId = randomUUID();
  const legacyOriginal = "confidential legacy original";
  const legacyCandidates = [{ author: "ses_legacy_curator", at: "2025-01-01T00:00:00.000Z",
    changes: [{ operation: "add", scope: "alpha", path: "legacy.md", content: "confidential legacy candidate", before: null }] }];
  const legacy = { format: "projman-proposal-v1", id: legacyId, project: "alpha",
    createdAt: "2025-01-01T00:00:00.000Z", status: "pending", generation: 0,
    assignments: { curator: null, reviewer: null }, candidates: legacyCandidates, reviews: [], original: legacyOriginal,
    revision: createHash("sha256").update(JSON.stringify([legacyId, "alpha", legacyOriginal, legacyCandidates])).digest("hex") };

  server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const operation = req.url.replace("/v1/knowledge/host/", "");
      events.push({ type: operation, method: req.method,
        authorized: req.headers.authorization === `Waystation-Host ${hostId}.${token}`, body });
      let response;
      if (operation === "import") {
        response = { id: randomUUID(), status: "pending", revision };
        proposals.push({ ...response, source: body.input.data });
      } else if (operation === "dispatch-prepare") {
        const reservation = randomBytes(32).toString("base64url");
        reservations.set(reservation, body.input);
        response = { reservation };
      } else if (operation === "dispatch-bind") {
        const prepared = reservations.get(body.input.reservation);
        response = { proposal: prepared.proposal, role: prepared.role, session: `host:${hostId}:${prepared.workerSession}`,
          generation: reservations.size, revision, epoch };
      } else if (operation === "dispatch-check") {
        timeline.push("dispatch-check");
        response = { current: true };
      } else if (operation === "proposal-get") {
        response = modernProposal ? { ...legacy, format: "waystation-proposal-v1" } : legacy;
      } else {
        res.writeHead(404).end();
        return;
      }
      const send = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(response));
      };
      if (operation === "proposal-get" && holdProposal) holdProposal(send);
      else send();
    });
  });
  server.on("connection", (connection) => {
    connections.add(connection);
    connection.on("close", () => connections.delete(connection));
  });
  await new Promise((done, fail) => { server.once("error", fail); server.listen(socket, done); });

  const tools = new Map();
  await plugin.setup({
    options: { knowledgeHostFile: hostFile }, location: { directory: repo },
    rpc: { async register() {} },
    tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); } },
    session: {
      async get({ sessionID }) {
        timeline.push("get");
        return { id: sessionID, location: { directory: repo } };
      },
      async create(args) {
        events.push({ type: "create", args });
        const id = args.id ?? args.sessionID;
        return { id, title: duplicate ? "preexisting unrelated session" : args.title, location: args.location };
      },
      async prompt(args) {
        timeline.push("prompt");
        events.push({ type: "prompt", args });
        if (promptFailure) throw new Error("synthetic prompt failure");
      },
      async remove(args) { events.push({ type: "remove", args }); },
      async hook() {},
    },
  });
  const context = { sessionID: "actual-caller" };
  const caller = { session: "actual-caller", scope: { project: "alpha" } };
  const eventTypes = (start) => events.slice(start).map(({ type }) => type);
  function checkDispatch(start, proposal, role) {
    const [prepare, create, bind, check, prompt] = events.slice(start);
    assert.deepEqual(eventTypes(start), ["dispatch-prepare", "create", "dispatch-bind", "dispatch-check", "prompt"]);
    for (const event of [prepare, bind, check]) {
      assert.equal(event.method, "POST");
      assert.equal(event.authorized, true);
      assert.deepEqual(event.body.caller, caller);
    }
    const worker = prepare.body.input.workerSession;
    assert.equal(typeof worker, "string");
    assert.ok(worker && worker !== context.sessionID);
    assert.deepEqual(prepare.body.input, { proposal, role, workerSession: worker });
    assert.equal(create.args.id ?? create.args.sessionID, worker);
    assert.equal(create.args.location.directory, repo);
    assert.equal(typeof create.args.title, "string");
    assert.ok(create.args.title.includes(proposal) && create.args.title.includes(role));
    assert.deepEqual(bind.body.input, { reservation: [...reservations.keys()].at(-1) });
    assert.deepEqual(check.body.input, { proposal, role, workerSession: worker,
      generation: reservations.size, revision });
    assert.equal(prompt.args.sessionID, worker);
    assert.equal(JSON.stringify(create.args).includes(token), false);
    assert.equal(JSON.stringify(prompt.args).includes(token), false);
    return worker;
  }

  await t.test("import persists once before dispatching a curator", async () => {
    assert.ok(tools.has("waystation_knowledge_import"));
    const result = await tools.get("waystation_knowledge_import").execute({ project: "alpha", data: "original source" }, context);
    assert.equal(result.content.includes(token), false);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].source, "original source");
    assert.equal(events[0].type, "import");
    assert.equal(events[0].authorized, true);
    assert.deepEqual(events[0].body, { caller, input: { project: "alpha", data: "original source" } });
    assert.ok(result.content.includes(proposals[0].id));
    checkDispatch(1, proposals[0].id, "curator");
  });

  await t.test("reviewer dispatch only follows a separate explicit request", async () => {
    const start = events.length;
    assert.ok(tools.has("waystation_knowledge_redispatch"));
    const result = await tools.get("waystation_knowledge_redispatch").execute({ proposal: proposals[0].id, role: "reviewer" }, context);
    assert.equal(result.content.includes(token), false);
    const worker = checkDispatch(start, proposals[0].id, "reviewer");
    const curator = events.find((event) => event.type === "dispatch-prepare").body.input.workerSession;
    assert.notEqual(worker, curator);
    assert.equal(proposals.length, 1);
  });

  await t.test("duplicate create never binds, prompts, or deletes a preexisting session", async () => {
    duplicate = true;
    const start = events.length;
    try {
      const result = await tools.get("waystation_knowledge_import").execute({ project: "alpha", data: "duplicate source" }, context);
      assert.deepEqual(eventTypes(start), ["import", "dispatch-prepare", "create"]);
      assert.equal(proposals.length, 2);
      assert.equal(proposals[1].source, "duplicate source");
      assert.ok(result.content.includes(proposals[1].id));
      assert.match(result.content, /redispatch/i);
      assert.equal(result.content.includes(token), false);
    } finally {
      duplicate = false;
    }
  });

  await t.test("prompt failure preserves the imported proposal and retry guidance", async () => {
    promptFailure = true;
    const start = events.length;
    try {
      const result = await tools.get("waystation_knowledge_import").execute({ project: "alpha", data: "retry source" }, context);
      assert.equal(events[start].type, "import");
      checkDispatch(start + 1, proposals[2].id, "curator");
      assert.equal(proposals.length, 3);
      assert.equal(proposals[2].source, "retry source");
      assert.ok(result.content.includes(proposals[2].id));
      assert.match(result.content, /redispatch/i);
      assert.equal(result.content.includes(token), false);
    } finally {
      promptFailure = false;
    }
  });

  await t.test("reads a canonical legacy-format proposal without rewriting it", async () => {
    const tool = tools.get("waystation_knowledge_proposal_get");
    assert.ok(tool);
    const result = await tool.execute({ proposal: legacyId }, context);
    assert.deepEqual(JSON.parse(result.content), legacy);
    assert.deepEqual(events.at(-1).body, { caller, input: { proposal: legacyId } });
    assert.equal(events.at(-1).authorized, true);
  });

  await t.test("final caller lookup precedes the final grant check and prompt", async () => {
    const start = timeline.length;
    const result = await tools.get("waystation_knowledge_redispatch").execute(
      { proposal: proposals[0].id, role: "curator" }, context);
    assert.doesNotMatch(result.content, /failed|error/i);
    const sequence = timeline.slice(start);
    assert.ok(sequence.includes("get"));
    assert.ok(sequence.includes("dispatch-check"));
    assert.ok(sequence.includes("prompt"));
    assert.ok(sequence.lastIndexOf("get") < sequence.lastIndexOf("dispatch-check"),
      "an asynchronous caller lookup after the grant check permits supersession before prompt");
    assert.ok(sequence.lastIndexOf("dispatch-check") < sequence.lastIndexOf("prompt"));
  });

  await t.test("a delayed proposal read does not leak after project scope changes", async () => {
    modernProposal = true;
    let release;
    try {
      const tool = tools.get("waystation_knowledge_proposal_get");
      const control = await tool.execute({ proposal: legacyId }, context);
      assert.deepEqual(JSON.parse(control.content), { ...legacy, format: "waystation-proposal-v1" });
      const arrived = new Promise((resolve) => {
        holdProposal = (send) => { release = send; resolve(); };
      });
      const pending = tool.execute({ proposal: legacyId }, context);
      const state = await Promise.race([arrived.then(() => "arrived"), pending.then(() => "completed")]);
      assert.equal(state, "arrived", "proposal read must reach the daemon before scope changes");
      process.env.WAYSTATION_PROJECT = "beta";
      release();
      release = undefined;
      const result = await pending;
      assert.match(result.content, /fail|error|changed|scope/i);
      assert.equal(result.content.includes(legacyOriginal), false);
      assert.equal(result.content.includes("confidential legacy candidate"), false);
    } finally {
      holdProposal = undefined;
      modernProposal = false;
      process.env.WAYSTATION_PROJECT = "alpha";
      if (release) release();
    }
  });
});
