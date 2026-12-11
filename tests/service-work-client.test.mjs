import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import * as client from "../src/service-client.mjs";

const issue = {
  id: "alpha-123", name: "Authority work", priority: "P1", blocked: false,
  status: "open", description: "# Description\n\nDetails.\n", notes: "Notes.\n",
};

async function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-work-client-");
  const socket = join(dir, "s");
  const store = join(dir, "decoy");
  mkdirSync(store);
  const marker = join(store, "marker");
  writeFileSync(marker, "local decoy must remain untouched");
  const requests = [];
  const connections = new Set();
  let status = 200;
  let response = issue;
  let onHeldRequest;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method, path: req.url,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      if (onHeldRequest) {
        const closed = new Promise((done) => res.once("close", () => done(res.headersSent)));
        const notify = onHeldRequest;
        onHeldRequest = undefined;
        notify(closed);
        return;
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof response === "string" ? response : JSON.stringify(response));
    });
  });
  server.on("connection", (connection) => {
    connections.add(connection);
    connection.on("close", () => connections.delete(connection));
  });
  t.after(async () => {
    try {
      for (const connection of connections) connection.destroy();
      if (server.listening) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(socket, done);
  });
  return {
    dir, marker, requests,
    env: { WAYSTATION_MODE: "service", WAYSTATION_SOCKET: socket, WAYSTATION_PROJECT: "alpha", WAYSTATION_STORE: store },
    reply(body, code = 200) { response = body; status = code; },
    holdNext() {
      return new Promise((done) => {
        onHeldRequest = (closed) => done({ closed });
      });
    },
  };
}

async function bounded(promise, description) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${description}`)), 1500); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("work issue detail posts only the configured project and id and returns valid details", async (t) => {
  const f = await fixture(t);
  assert.equal(typeof client.serviceWorkIssue, "function");
  for (const detail of [
    issue,
    { ...issue, status: "in-progress", priority: null, blocked: false, description: "", notes: "" },
    ...["P2", "P3", "P4"].map((priority) => ({ ...issue, priority, blocked: true })),
  ]) {
    f.reply(detail);
    assert.deepEqual(await client.serviceWorkIssue(issue.id, f.env), detail);
    assert.deepEqual(f.requests.shift(), {
      method: "POST", path: "/v1/work/issue", body: { project: "alpha", id: issue.id },
    });
  }
});

test("repository-scoped detail carries the expected list project", async (t) => {
  const f = await fixture(t);
  const env = { ...f.env };
  delete env.WAYSTATION_PROJECT;
  const repository = "github.com/acme/project";
  await assert.rejects(() => client.serviceWorkIssue(issue.id, env, undefined, repository), /expected project/i);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(await client.serviceWorkIssue(issue.id, env, undefined, repository, "alpha"), issue);
  assert.deepEqual(f.requests.shift(), {
    method: "POST", path: "/v1/work/issue", body: { repository, expectedProject: "alpha", id: issue.id },
  });
});

test("work issue detail rejects invalid, wrong-issue, and failed service responses without local fallback", async (t) => {
  const f = await fixture(t);
  assert.equal(typeof client.serviceWorkIssue, "function");
  for (const invalid of [
    null, {}, { ...issue, id: "alpha-other" }, { ...issue, name: 1 },
    { ...issue, status: "closed" }, { ...issue, priority: "P0" },
    { ...issue, blocked: "false" }, { ...issue, description: null },
    { ...issue, notes: [] }, "not json",
  ]) {
    f.reply(invalid);
    await assert.rejects(() => client.serviceWorkIssue(issue.id, f.env), undefined, JSON.stringify(invalid));
  }
  f.reply({ error: "not_found" }, 404);
  await assert.rejects(() => client.serviceWorkIssue(issue.id, f.env));
  f.reply({ error: "unavailable" }, 503);
  await assert.rejects(() => client.serviceWorkIssue(issue.id, f.env));
  await assert.rejects(() => client.serviceWorkIssue(issue.id, { ...f.env, WAYSTATION_SOCKET: join(f.dir, "missing") }));
  assert.equal(readFileSync(f.marker, "utf8"), "local decoy must remain untouched");
});

test("aborting work reads closes an outstanding service request before a response", async (t) => {
  const f = await fixture(t);
  for (const [path, body, read] of [
    ["/v1/work", { project: "alpha" }, (signal) => client.serviceWork(f.env, signal)],
    ["/v1/work/issue", { project: "alpha", id: issue.id }, (signal) => client.serviceWorkIssue(issue.id, f.env, signal)],
  ]) {
    const held = f.holdNext();
    const controller = new AbortController();
    const pending = read(controller.signal);
    // Attach immediately so a premature rejection cannot become unhandled.
    const rejected = assert.rejects(pending);
    const { closed } = await bounded(held, `request ${path}`);
    assert.deepEqual(f.requests.shift(), { method: "POST", path, body });
    controller.abort();
    await bounded(rejected, `abort ${path}`);
    assert.equal(await bounded(closed, `close ${path}`), false, "server must close before sending a response");
  }
});
