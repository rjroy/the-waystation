import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, request as httpsRequest } from "node:https";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { runIssueOperationLocked } from "../src/issue-store.mjs";
import { startService } from "../src/service-socket.mjs";
import { withStoreLock } from "../src/store-init.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const admin = join(root, "bin", "waystation.mjs");
const issueCli = join(root, "bin", "waystation-issue.mjs");
const service = join(root, "bin", "waystation-service.mjs");

function command(executable, args, env, cwd, input) {
  const result = spawnSync(executable, args, { env, cwd, input, encoding: "utf8", timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable}: ${result.stderr}`);
  return result.stdout;
}

function snapshot(path) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [entry.name, entry.isDirectory()
      ? snapshot(join(path, entry.name)) : readFileSync(join(path, entry.name), "utf8")]));
}

function post(options, path, body, onBytes) {
  return new Promise((resolveResponse, reject) => {
    const request = (options.socketPath ? httpRequest : httpsRequest)(
      { ...options, path, method: "POST", headers: { "content-type": "application/json", ...options.headers } },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          try {
            const bytes = Buffer.concat(chunks);
            onBytes?.(bytes.length);
            resolveResponse({ status: response.statusCode, body: JSON.parse(bytes.toString()) });
          } catch (error) { reject(error); }
        });
      },
    );
    request.setTimeout(10000, () => request.destroy(new Error("request timed out")));
    request.on("error", reject);
    request.end(JSON.stringify(body));
  });
}

function runCli(args, env, cwd) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [admin, "observation", ...args], {
      cwd, env, stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    let stderr = "";
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    child.once("error", (error) => { clearTimeout(timer); fail(error); });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      done({ status, signal, stderr, stdout: Buffer.concat(chunks).toString() });
    });
  });
}

test("observation operations reach one daemon over Unix and verified HTTPS", { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-observation-service-");
  let daemon;
  let proxy;
  t.after(async () => {
    try {
      if (proxy?.listening) await new Promise((done, fail) => proxy.close((error) => error ? fail(error) : done()));
      if (daemon?.listening) {
        daemon.stopWorkers();
        await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const store = join(dir, "store");
  const socket = join(dir, "service.sock");
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const name of Object.keys(env)) {
    if ((name.startsWith("WAYSTATION_") && !["WAYSTATION_STORE", "WAYSTATION_MODE"].includes(name)) ||
        ["GIT_DIR", "GIT_WORK_TREE"].includes(name)) delete env[name];
  }
  for (const project of ["alpha", "beta"]) {
    const repo = join(dir, project);
    mkdirSync(repo);
    command("git", ["init", "-q", repo], env, dir);
  }
  command(process.execPath, [admin, "init"], env, dir);
  for (const project of ["alpha", "beta"]) {
    command(process.execPath, [admin, "register", project, join(dir, project)], env, dir);
  }
  const seeded = JSON.parse(command(process.execPath, [issueCli, "create"], env, dir, JSON.stringify({
    project: "alpha", type: "task", status: "observation", name: "Metadata observation",
    description: "Description must not appear in collection rows", notes: "Private notes must not appear",
  })));

  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  command("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", key, "-out", cert], env, dir);
  const hostToken = "synthetic-loopback-host-token";
  const knowledgeHosts = { "fixture-host": createHash("sha256").update(hostToken).digest("hex") };
  daemon = await startService({ store, socket, observationWrite: true, applicationWrite: true, knowledgeHosts });

  proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (incoming, outgoing) => {
    const upstream = httpRequest({
      socketPath: socket, path: incoming.url, method: incoming.method, headers: incoming.headers,
    }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", (error) => outgoing.destroy(error));
    incoming.pipe(upstream);
  });
  await new Promise((done, fail) => {
    proxy.once("error", fail);
    proxy.listen(0, "127.0.0.1", done);
  });
  const transports = [
    ["Unix", { socketPath: socket }],
    ["HTTPS", { hostname: "127.0.0.1", port: proxy.address().port, ca: readFileSync(cert), rejectUnauthorized: true }],
  ];
  for (const [name, transport] of transports) {
    await t.test(name, async () => {
      const health = await post(transport, "/v1/work", { project: "alpha" });
      assert.equal(health.status, 200, JSON.stringify(health));
      assert.equal(health.body.project, "alpha");

      const text = `Observation through ${name}`;
      const created = await post(transport, "/v1/observation/create", { project: "alpha", text });
      assert.equal(created.status, 200, `observation create must be supported: ${JSON.stringify(created)}`);
      assert.equal(created.body.project, "alpha");
      assert.equal(created.body.name, text);
      assert.equal(created.body.status, "observation");
      assert.ok(created.body.id);
      assert.ok(created.body.revision);

      const get = (project) => post(transport, "/v1/observation/get", { project, id: created.body.id });
      assert.deepEqual(await get("alpha"), { status: 200, body: created.body });
      const foreignRead = await get("beta");
      assert.equal(foreignRead.status, 404);
      assert.notEqual(foreignRead.body.error, "not_found", "route must exist");
      const foreignWrite = await post(transport, "/v1/observation/patch", {
        project: "beta", id: created.body.id, revision: created.body.revision, text: "Wrong project",
      });
      assert.equal(foreignWrite.status, 404);
      assert.notEqual(foreignWrite.body.error, "not_found", "route must exist");
      assert.deepEqual(await get("alpha"), { status: 200, body: created.body });
    });
  }
  const unix = { socketPath: socket };
  await t.test("issue claim and release share authority across Unix and verified HTTPS", async () => {
    const https = transports[1][1];
    const session = "trusted_fixture_session";
    const created = await post(unix, "/v1/issue/create", {
      project: "alpha", session, type: "task", name: "Cross-transport issue",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.id;
    const claimed = await post(https, "/v1/issue/claim", { project: "alpha", session, id });
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    assert.equal(claimed.body.claim.session, session);
    const read = await post(unix, "/v1/issue/get", { project: "alpha", id });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.claim, claimed.body.claim);
    const canonical = withStoreLock(store, () => runIssueOperationLocked(store, "get", { id }));
    assert.deepEqual(canonical.claim, claimed.body.claim);
    const { epoch, generation } = claimed.body.claim;
    const released = await post(https, "/v1/issue/release", { project: "alpha", session, id, epoch, generation });
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.equal(released.body.claim, null);
    assert.equal(released.body.status, "open");
  });
  await t.test("protected knowledge requires host authority across both transports", async () => {
    const https = transports[1][1];
    const authorization = `Waystation-Host fixture-host.${hostToken}`;
    const caller = { session: "trusted_fixture_session", scope: { project: "alpha" } };
    const address = { scope: "alpha", path: "transport-guide.md" };
    const added = await post({ ...unix, headers: { authorization } }, "/v1/knowledge/host/add", {
      caller, input: { ...address, content: "Original guide" },
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.ok(added.body.revision);
    const patch = { caller, input: { ...address, revision: added.body.revision, content: "Updated guide" } };
    for (const transport of [unix, https]) {
      const denied = await post(transport, "/v1/knowledge/host/patch", patch);
      assert.deepEqual(denied, { status: 401, body: { error: "unauthorized" } });
    }
    const unchanged = await post(unix, "/v1/knowledge/get", address);
    assert.deepEqual(unchanged, { status: 200, body: added.body });
    const updated = await post({ ...https, headers: { authorization } }, "/v1/knowledge/host/patch", patch);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.content, "Updated guide");
    assert.notEqual(updated.body.revision, added.body.revision);
    assert.deepEqual(await post(unix, "/v1/knowledge/get", address), { status: 200, body: updated.body });
  });
  await t.test("same-project patch succeeds and stale revision does not overwrite it", async () => {
    const created = await post(unix, "/v1/observation/create", { project: "alpha", text: "Before edit" });
    assert.equal(created.status, 200, JSON.stringify(created));
    const patch = (revision, text) => post(unix, "/v1/observation/patch", {
      project: "alpha", id: created.body.id, revision, text,
    });
    const edited = await patch(created.body.revision, "First edit");
    assert.equal(edited.status, 200, JSON.stringify(edited));
    assert.equal(edited.body.id, created.body.id);
    assert.equal(edited.body.name, "First edit");
    assert.notEqual(edited.body.revision, created.body.revision);
    const stale = await patch(created.body.revision, "Stale overwrite");
    assert.equal(stale.status, 409, JSON.stringify(stale));
    assert.deepEqual(await post(unix, "/v1/observation/get", { project: "alpha", id: created.body.id }),
      { status: 200, body: edited.body });
  });
  await t.test("malformed observation IDs are rejected as invalid requests", async () => {
    for (const id of ["alpha-a", "alpha-abc.0", "alpha-abc.01"]) {
      for (const [operation, body] of [
        ["get", { project: "alpha", id }],
        ["patch", { project: "alpha", id, revision: "a".repeat(64), text: "Invalid" }],
      ]) {
        const result = await post(unix, `/v1/observation/${operation}`, body);
        assert.equal(result.status, 400, `${operation} ${id}: ${JSON.stringify(result)}`);
      }
    }
  });
  for (const operation of ["list", "overview"]) {
    await t.test(`${operation} returns compact observation rows`, async () => {
      const detail = await post(unix, "/v1/observation/get", { project: "alpha", id: seeded.id });
      assert.equal(detail.status, 200, JSON.stringify(detail));
      assert.equal(detail.body.description, "Description must not appear in collection rows");
      assert.equal(detail.body.notes, "Private notes must not appear");
      const result = await post(unix, `/v1/observation/${operation}`, { project: "alpha" });
      assert.equal(result.status, 200, JSON.stringify(result));
      const row = result.body.observations.find((item) => item.id === seeded.id);
      assert.ok(row, `${operation} must include seeded observation`);
      assert.deepEqual(Object.keys(row).sort(), ["id", "name", "project", "revision", "status"]);
      assert.deepEqual(row, {
        id: seeded.id, name: seeded.name, project: "alpha", revision: seeded.revision, status: "observation",
      });
    });
  }
  await t.test("a transferred observation ID remains a valid cursor in its current project", async () => {
    const { moved, foreign, expected } = withStoreLock(store, () => {
      const create = (project, name) => runIssueOperationLocked(store, "create", {
        project, type: "task", status: "observation", name,
      });
      const transfer = (issue, destination) => {
        const request = { id: issue.id, destination };
        const preview = runIssueOperationLocked(store, "transfer-preview", request);
        runIssueOperationLocked(store, "transfer-confirm", { ...request, token: preview.token });
        return runIssueOperationLocked(store, "get", { id: issue.id });
      };
      const moved = transfer(create("alpha", "Transferred into beta"), "beta");
      const foreign = transfer(create("beta", "Transferred out of beta"), "alpha");
      const expected = [create("beta", "Beta first"), create("beta", "Beta second")]
        .map(({ id, project, name, status, revision }) => ({ id, project, name, status, revision }))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      return { moved, foreign, expected };
    });
    assert.ok(moved.id.startsWith("alpha-"));
    assert.equal(moved.project, "beta");
    assert.ok(foreign.id > moved.id);
    assert.equal(foreign.project, "alpha");
    assert.deepEqual(await post(unix, "/v1/observation/get", { project: "beta", id: moved.id }),
      { status: 200, body: moved });
    const denied = await post(unix, "/v1/observation/get", { project: "alpha", id: moved.id });
    assert.equal(denied.status, 404);
    assert.notEqual(denied.body.error, "not_found");
    const list = await post(unix, "/v1/observation/list", { project: "beta", after: moved.id });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body, { observations: expected });
  });
  await t.test("oversized legacy detail is rejected without committing a patch", async (detailTest) => {
    const original = withStoreLock(store, () => runIssueOperationLocked(store, "create", {
      project: "alpha", type: "task", status: "observation", name: "Large legacy observation",
      notes: "x".repeat(1024 * 1024 + 1),
    }));
    assert.ok(Buffer.byteLength(JSON.stringify(original)) > 1024 * 1024);
    const issuePath = join(store, "issues", `${original.id}.md`);
    const before = readFileSync(issuePath);
    const scope = { project: "alpha", id: original.id };

    await detailTest.test("get returns a definitive size error", async () => {
      const result = await post(unix, "/v1/observation/get", scope);
      assert.equal(result.status, 413);
      assert.deepEqual(result.body, { error: "observation_detail_too_large" });
    });
    const patched = await post(unix, "/v1/observation/patch", {
      ...scope, revision: original.revision, text: "Must not be committed",
    });
    await detailTest.test("patch returns a definitive size error", () => {
      assert.equal(patched.status, 413);
      assert.deepEqual(patched.body, { error: "observation_detail_too_large" });
    });
    await detailTest.test("rejected patch leaves the canonical record unchanged", () => {
      const current = withStoreLock(store, () => runIssueOperationLocked(store, "get", { id: original.id }));
      assert.equal(current.name, original.name);
      assert.equal(current.revision, original.revision);
      assert.ok(readFileSync(issuePath).equals(before), "issue bytes changed");
    });
    await detailTest.test("CLI reports a definitive size error without writing", async () => {
      const clientEnv = { ...env, WAYSTATION_MODE: "service", WAYSTATION_SOCKET: socket, WAYSTATION_PROJECT: "alpha" };
      const result = await runCli(["patch", "--project", "alpha", "--id", original.id,
        "--revision", original.revision, "--text", "CLI must not commit"], clientEnv, dir);
      assert.ok(readFileSync(issuePath).equals(before), "CLI patch changed the issue");
      assert.equal(result.signal, null);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /too large|size limit|exceeds.*(?:size|limit)/i);
      assert.doesNotMatch(result.stderr, /outcome.{0,20}unknown/i);
    });
  });
});

test("service launcher denies observation writes by default", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-observation-readonly-");
  const store = join(dir, "store");
  const socket = join(dir, "service.sock");
  const repo = join(dir, "repo");
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("WAYSTATION_") || ["GIT_DIR", "GIT_WORK_TREE"].includes(name)) delete env[name];
  }
  Object.assign(env, { WAYSTATION_STORE: store, WAYSTATION_MODE: "local" });
  let child;
  let exited;
  t.after(async () => {
    try {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
        try { await exited; } finally { clearTimeout(timer); }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  mkdirSync(repo);
  command("git", ["init", "-q", repo], env, dir);
  command(process.execPath, [admin, "init"], env, dir);
  command(process.execPath, [admin, "register", "alpha", repo], env, dir);
  const original = JSON.parse(command(process.execPath, [admin, "observation", "create",
    "--project", "alpha", "--text", "Existing observation"], env, dir));
  child = spawn(process.execPath, [service], {
    cwd: dir, env: { ...env, WAYSTATION_SOCKET: socket, WAYSTATION_INGRESS: "local" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  exited = new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", (code, signal) => done({ code, signal }));
  });
  const deadline = Date.now() + 10000;
  let health;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`launcher exited: ${stderr}`);
    try {
      health = await post({ socketPath: socket }, "/v1/work", { project: "alpha" });
      break;
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      await delay(50);
    }
  }
  assert.equal(health?.status, 200, `launcher not ready: ${stderr}`);
  const before = snapshot(store);
  for (const [operation, body] of [
    ["create", { project: "alpha", text: "Denied create" }],
    ["patch", { project: "alpha", id: original.id, revision: original.revision, text: "Denied edit" }],
  ]) {
    const result = await post({ socketPath: socket }, `/v1/observation/${operation}`, body);
    assert.deepEqual(result, { status: 403, body: { error: "write_disabled" } });
  }
  assert.deepEqual(snapshot(store), before);
  assert.deepEqual(await post({ socketPath: socket }, "/v1/observation/get", {
    project: "alpha", id: original.id,
  }), { status: 200, body: original });
});

test("large observation lists remain bounded and complete", { timeout: 90000 }, async (t) => {
  const dir = mkdtempSync("/tmp/opencode/ws-observation-pages-");
  const store = join(dir, "store");
  const socket = join(dir, "service.sock");
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("WAYSTATION_") || ["GIT_DIR", "GIT_WORK_TREE"].includes(name)) delete env[name];
  }
  Object.assign(env, { WAYSTATION_STORE: store, WAYSTATION_MODE: "local" });
  let daemon;
  t.after(async () => {
    try {
      if (daemon?.listening) {
        daemon.stopWorkers();
        await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const project of ["alpha", "beta"]) {
    const repo = join(dir, project);
    mkdirSync(repo);
    command("git", ["init", "-q", repo], env, dir);
  }
  command(process.execPath, [admin, "init"], env, dir);
  for (const project of ["alpha", "beta"]) {
    command(process.execPath, [admin, "register", project, join(dir, project)], env, dir);
  }
  const expected = withStoreLock(store, () => {
    const rows = [];
    for (let index = 0; index < 70; index++) {
      const issue = runIssueOperationLocked(store, "create", {
        project: "alpha", type: "task", status: "observation",
        name: `${String(index).padStart(2, "0")} ${"x".repeat(15 * 1024)}`,
      });
      const { id, project, name, status, revision } = issue;
      rows.push({ id, project, name, status, revision });
    }
    runIssueOperationLocked(store, "create", {
      project: "beta", type: "task", status: "observation", name: "Other project",
    });
    return rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  assert.ok(Buffer.byteLength(JSON.stringify({ observations: expected })) > 1024 * 1024);
  daemon = await startService({ store, socket });

  await t.test("RPC pages are ordered, scoped, bounded and exhaustive", async () => {
    const rows = [];
    const cursors = new Set();
    let after;
    let pages = 0;
    do {
      let bytes;
      const result = await post({ socketPath: socket }, "/v1/observation/list",
        { project: "alpha", ...(after === undefined ? {} : { after }) }, (size) => { bytes = size; });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.ok(bytes < 1024 * 1024, `page exceeds client response allowance: ${bytes} bytes`);
      assert.ok(Array.isArray(result.body.observations));
      const page = result.body.observations;
      rows.push(...page);
      pages++;
      after = result.body.next;
      if (after !== undefined) {
        assert.ok(page.length, "a continuation must follow a nonempty page");
        assert.equal(after, page.at(-1).id);
        assert.ok(!cursors.has(after), "cursor must advance");
        cursors.add(after);
      }
      assert.ok(pages <= expected.length, "pagination must terminate");
    } while (after !== undefined);
    assert.ok(pages > 1, "fixture must require multiple pages");
    assert.deepEqual(rows, expected);
  });

  await t.test("service CLI list collects all pages", async () => {
    const clientEnv = { ...env, WAYSTATION_MODE: "service", WAYSTATION_SOCKET: socket, WAYSTATION_PROJECT: "alpha" };
    const result = await runCli(["list", "--project", "alpha"], clientEnv, dir);
    assert.equal(result.status, 0, `CLI failed (${result.signal ?? result.status}): ${result.stderr}`);
    const rows = JSON.parse(result.stdout).observations;
    assert.deepEqual(rows, expected);
  });
});
