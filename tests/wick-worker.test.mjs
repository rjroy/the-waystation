import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startService } from "../src/service-socket.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const intervalMs = 40;
const hourMs = 60 * 60 * 1000;
const latestRoute = "/v1/wick/latest";
const otherModel = "openai/gpt-6.2-sol#high";

function post(socketPath, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path, method: "POST", headers: { "content-type": "application/json", ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (error) { reject(error); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error(`request to ${path} timed out`)));
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function eventually(read, matches, message) {
  const deadline = performance.now() + 6000;
  let value;
  do {
    value = await read();
    if (matches(value)) return value;
    await delay(intervalMs);
  } while (performance.now() < deadline);
  assert.fail(`${message}; last observed ${JSON.stringify(value)}`);
}

function gate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function observeReconcileFailure(t) {
  let failed = false;
  const logError = console.error.bind(console);
  t.mock.method(console, "error", (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("waystation-wick ")) {
      const { event, project } = JSON.parse(args[0].slice("waystation-wick ".length));
      if (event === "reconcile_failed" && project === "alpha") failed = true;
    }
    logError(...args);
  });
  return () => failed;
}

function controlWickTime(t, dir) {
  let now = Date.parse("2025-07-01T12:45:00Z");
  const clock = join(dir, "clock");
  const preload = join(dir, "clock.mjs");
  function updateChildClock() {
    const next = `${clock}.next`;
    writeFileSync(next, String(now));
    renameSync(next, clock);
  }
  updateChildClock();
  // The service forks a fresh process per locked operation. Mock Date only for
  // background Wick reconciliation there, leaving all scheduling timers real.
  writeFileSync(preload, `
    import { readFileSync } from "node:fs";
    if (process.argv[2] === "--service-worker") {
      process.once("message", ({ operation }) => {
        if (!["wick-scan", "wick-begin", "wick-finish"].includes(operation)) return;
        const now = Number(readFileSync(${JSON.stringify(clock)}, "utf8"));
        globalThis.Date = class extends Date {
          constructor(...args) { super(...(args.length ? args : [now])); }
          static now() { return now; }
        };
      });
    }
  `);
  t.mock.timers.enable({ apis: ["Date"], now });
  const nodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [nodeOptions, `--import=${pathToFileURL(preload)}`].filter(Boolean).join(" ");
  return {
    advance(ms = hourMs) {
      now += ms;
      updateChildClock();
      t.mock.timers.setTime(now);
    },
    restore() {
      if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = nodeOptions;
    },
  };
}

function fixture(t, projects = ["alpha"]) {
  const dir = mkdtempSync("/tmp/opencode/ws-wick-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(WAYSTATION|GIT)_/.test(key)) delete env[key];
  }
  Object.assign(env, {
    WAYSTATION_MODE: "local", WAYSTATION_STORE: store,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "absent-gitconfig"),
  });
  let clock;
  let server;
  async function stop() {
    if (!server) return;
    const current = server;
    server = undefined;
    current.stopWorkers();
    current.closeIdleConnections();
    await new Promise((resolve, reject) => current.close((error) => error ? reject(error) : resolve()));
  }
  t.after(async () => {
    try { await stop(); }
    finally {
      clock?.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  function run(executable, args, input) {
    const result = spawnSync(executable, args, {
      cwd: dir, env, encoding: "utf8", timeout: 10000,
      input: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
    return result.stdout;
  }
  const admin = (...args) => run(process.execPath, [join(root, "bin", "waystation.mjs"), ...args]);
  function issue(operation, input, now) {
    // Control the write clock in this fixture's CLI process, not in the daemon or test runner.
    const clock = now === undefined ? [] : ["--import", `data:text/javascript,${encodeURIComponent(`
      const fixed = Date.parse(${JSON.stringify(now)});
      globalThis.Date = class extends Date {
        constructor(...args) { super(...(args.length ? args : [fixed])); }
        static now() { return fixed; }
      };
    `)}`];
    return JSON.parse(run(process.execPath, [...clock, join(root, "bin", "waystation-issue.mjs"), operation], input));
  }
  const checkout = (project) => join(dir, project);
  admin("init");
  for (const project of projects) {
    const repo = checkout(project);
    mkdirSync(repo);
    run("git", ["init", "-q", repo]);
    run("git", ["-C", repo, "remote", "add", "origin", `https://github.com/fixture/${project}.git`]);
    admin("register", project, repo);
  }
  const create = (fields, now) => issue("create", { project: "alpha", type: "task", ...fields }, now);
  const patch = ({ id, revision }, changes, now) => issue("patch", { id, revision, changes }, now);
  function transfer({ id }, destination) {
    const { token } = issue("transfer-preview", { id, destination });
    issue("transfer-confirm", { id, destination, token });
    return issue("get", { id });
  }
  const read = (path, body) => post(socket, path, body);
  async function latest(scope = { project: "alpha" }) {
    const { status, body } = await post(socket, latestRoute, scope, { "Waystation-Wick-Fields": "latestIssueCreatedAt" });
    assert.equal(status, 200, `latest for ${JSON.stringify(scope)}: ${JSON.stringify(body)}`);
    return body;
  }
  const waitForAnswer = (text, scope) => eventually(() => latest(scope),
    (body) => body.answer?.text === text, `Wick did not publish ${JSON.stringify(text)}`);
  const issueFile = ({ id }) => join(store, "issues", `${id}.md`);
  return {
    checkout, create, issueFile, patch, read, latest, stop, transfer, waitForAnswer,
    controlTime: () => {
      clock = controlWickTime(t, dir);
      return clock.advance;
    },
    holdStoreLock() {
      const fd = openSync(join(dir, ".store.waystation.lock"), "r+");
      try {
        const result = spawnSync("flock", ["-x", "-w", "3", "3"], {
          cwd: dir, env, stdio: ["ignore", "ignore", "pipe", fd], encoding: "utf8", timeout: 5000,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, `fixture failed to hold the canonical store lock: ${result.stderr}`);
      } catch (error) {
        closeSync(fd);
        throw error;
      }
      // The retained descriptor shares the open-file description acquired by flock.
      return () => closeSync(fd);
    },
    git: (...args) => run("git", args),
    registration: (project) => join(store, "projects", `${project}.md`),
    wickState: (project) => join(dir, ".store.wick", `${project}.json`),
    bytes: (issue) => readFileSync(issueFile(issue)),
    async start(run, options = {}) {
      server = await startService({
        store, socket,
        ...(run ? { wick: { run, intervalMs, resolveCheckout: ({ project }) => checkout(project), ...options } } : {}),
      });
    },
  };
}

test("Wick runs on startup and meaningful project work edits, not reads, raw observations, files or model changes",
  { timeout: 30000 }, async (t) => {
    const f = fixture(t, ["alpha", "beta"]);
    const advanceTime = f.controlTime();
    const alpha = f.create({ name: "Alpha task", description: "Original detail" });
    f.create({ project: "beta", name: "Beta task" });
    const observation = f.create({ name: "Raw observation", status: "observation" });
    const calls = [];
    const run = (input) => {
      calls.push(input);
      return input.project === "alpha"
        ? `Recommendation: ${input.snapshot.issues.find(({ id }) => id === alpha.id)?.description}`
        : "Beta recommendation.";
    };
    await f.start(run);
    const alphaScope = { project: "alpha" };
    const betaScope = { project: "beta" };
    const initial = await f.waitForAnswer("Recommendation: Original detail");
    await f.waitForAnswer("Beta recommendation.", betaScope);
    assert.deepEqual(initial.answer.issueIds, [], "prose without IDs is a recommendation");
    const alphaRun = calls.find(({ project }) => project === "alpha");
    assert.equal(alphaRun.checkout, f.checkout("alpha"));
    assert.equal(alphaRun.snapshot.issues.find(({ id }) => id === alpha.id)?.status, "open");
    assert.ok(!alphaRun.snapshot.issues.some(({ id }) => id === observation.id), "raw observations are not Wick context");

    advanceTime();
    f.patch(observation, { name: "Edited raw observation" });
    writeFileSync(join(f.checkout("alpha"), "untracked.txt"), "Not tracked by Waystation");
    assert.equal((await f.read("/v1/work", alphaScope)).status, 200);
    for (let index = 0; index < 3; index++) {
      assert.equal((await f.latest()).answer.text, initial.answer.text);
      await delay(intervalMs * 4);
    }
    assert.deepEqual(calls.map(({ project }) => project).sort(), ["alpha", "beta"]);

    await f.stop();
    await f.start(run, { model: otherModel });
    assert.equal((await f.latest()).answer.text, initial.answer.text);
    assert.equal((await f.latest(betaScope)).answer.text, "Beta recommendation.");
    await delay(intervalMs * 10);
    assert.equal(calls.length, 2, "restart and model change must not rerun processed snapshots");

    f.patch(alpha, { description: "Updated detail" });
    await f.waitForAnswer("Recommendation: Updated detail");
    assert.deepEqual(calls.slice(2).map(({ project, model }) => [project, model]), [["alpha", otherModel]]);
  });

test("Wick waits a rolling hour per project before checkout or generation, including across restart",
  { timeout: 30000 }, async (t) => {
    const f = fixture(t, ["alpha", "beta", "witness"]);
    const advanceTime = f.controlTime();
    const alpha = f.create({ name: "Initial alpha task" });
    const beta = f.create({ project: "beta", name: "Initial beta task" });
    const betaScope = { project: "beta" };
    const initialAlpha = gate();
    const runs = [];
    const checkouts = [];
    let betaAvailable = false;
    let polls = 0;
    const options = {
      resolveCheckout: ({ project }) => {
        // The unavailable witness stays eligible. Two visits guarantee that
        // a whole reconciliation completed even if a scan was already active.
        if (project === "witness") { polls++; return null; }
        checkouts.push(project);
        return project === "beta" && !betaAvailable ? null : f.checkout(project);
      },
    };
    const run = async ({ snapshot }) => {
      const [{ name }] = snapshot.issues;
      runs.push(name);
      if (name === alpha.name) await initialAlpha.promise;
      return `Recommendation for ${name}.`;
    };
    async function waitForPoll() {
      const target = polls + 2;
      await eventually(() => polls, (value) => value >= target, "Wick did not finish a reconciliation");
    }

    try {
      await f.start(run, options);
      await eventually(() => runs.includes(alpha.name), Boolean, "initial alpha run did not start");
      advanceTime(hourMs / 4);
      initialAlpha.release();
      const firstAlpha = await f.waitForAnswer("Recommendation for Initial alpha task.");
      const edit = f.patch(alpha, { name: "Intermediate alpha task" });
      f.patch(edit, { name: "Current alpha task" });

      advanceTime(hourMs / 4);
      // The issue header is readable, but removing the body divider would
      // fail a Wick snapshot. Beta must run without building alpha's snapshot.
      const alphaBytes = f.bytes(alpha);
      const headerEnd = alphaBytes.indexOf("\n---\n", 4);
      assert.ok(headerEnd >= 0);
      let firstBeta;
      try {
        writeFileSync(f.issueFile(alpha), alphaBytes.subarray(0, headerEnd + 5));
        betaAvailable = true;
        firstBeta = await f.waitForAnswer("Recommendation for Initial beta task.", betaScope);
      } finally {
        writeFileSync(f.issueFile(alpha), alphaBytes);
      }
      f.patch(beta, { name: "Current beta task" });
      assert.deepEqual(runs, [alpha.name, beta.name], "beta can run while alpha is cooling down");
      assert.equal(checkouts.filter((project) => project === "alpha").length, 1);
      assert.deepEqual((await f.latest()).answer, firstAlpha.answer);

      await f.stop();
      const priorCheckouts = checkouts.length;
      advanceTime(3 * hourMs / 4 - 1);
      await f.start(run, options);
      await waitForPoll();
      assert.equal(checkouts.length, priorCheckouts, "neither project is eligible one millisecond before alpha's hour");
      assert.deepEqual((await f.latest()).answer, firstAlpha.answer);
      assert.deepEqual((await f.latest(betaScope)).answer, firstBeta.answer);

      advanceTime(1);
      await f.waitForAnswer("Recommendation for Current alpha task.");
      assert.deepEqual(checkouts.slice(priorCheckouts), ["alpha"], "beta still has its own cooldown");
      assert.deepEqual((await f.latest(betaScope)).answer, firstBeta.answer);
      advanceTime(hourMs / 4);
      await f.waitForAnswer("Recommendation for Current beta task.", betaScope);

      const completedCheckouts = checkouts.length;
      advanceTime();
      await waitForPoll();
      assert.equal(checkouts.length, completedCheckouts, "unchanged snapshots do not reach checkout after the hour");
      assert.deepEqual(runs, [alpha.name, beta.name, "Current alpha task", "Current beta task"]);
    } finally {
      initialAlpha.release();
    }
  });

test("Wick defers an unavailable checkout and sees a cross-project blocker close", { timeout: 30000 }, async (t) => {
  const f = fixture(t, ["alpha", "beta"]);
  const advanceTime = f.controlTime();
  const blocker = f.create({ project: "beta", name: "External blocker" });
  const blocked = f.create({ name: "Blocked alpha task", blocked_by: [blocker.id] });
  let alphaAvailable = false;
  const calls = [];
  await f.start((input) => {
    calls.push(input.project);
    if (input.project === "beta") return "Beta recommendation.";
    const row = input.snapshot.issues.find(({ id }) => id === blocked.id);
    return row?.blocked === true ? "Wait for the blocker." :
      row?.blocked === false ? "The task can proceed." : "The task was missing.";
  }, {
    resolveCheckout: ({ project }) => project === "alpha" && !alphaAvailable ? null : f.checkout(project),
  });
  await f.waitForAnswer("Beta recommendation.", { project: "beta" });
  assert.equal((await f.latest()).answer, null);
  assert.deepEqual(calls, ["beta"], "do not fall back to the service's own checkout");
  alphaAvailable = true;
  await f.waitForAnswer("Wait for the blocker.");
  assert.deepEqual(calls, ["beta", "alpha"]);
  advanceTime();
  f.patch(blocker, { status: "closed" });
  await f.waitForAnswer("The task can proceed.");
  assert.equal(calls.filter((project) => project === "alpha").length, 2);
});

test("Wick coalesces edits in flight and never publishes a superseded reply", { timeout: 30000 }, async (t) => {
  const f = fixture(t);
  const advanceTime = f.controlTime();
  let task = f.create({ name: "Initial task" });
  const superseded = gate();
  const newest = gate();
  const names = [];
  try {
    await f.start(async ({ snapshot }) => {
      const name = snapshot.issues.find(({ id }) => id === task.id)?.name;
      names.push(name);
      if (name === "Superseded task") await superseded.promise;
      if (name === "Newest task") await newest.promise;
      return `Recommendation for ${name}.`;
    });
    await f.waitForAnswer("Recommendation for Initial task.");
    advanceTime();
    task = f.patch(task, { name: "Superseded task" });
    await eventually(() => names.includes("Superseded task"), Boolean, "superseded run did not start");
    task = f.patch(task, { name: "Intermediate task" });
    task = f.patch(task, { name: "Newest task" });
    // Read across multiple reconciliation intervals while the first edit is still in flight.
    for (let index = 0; index < 3; index++) {
      assert.equal((await f.latest()).answer.text, "Recommendation for Initial task.");
      await delay(intervalMs * 4);
    }
    assert.deepEqual(names, ["Initial task", "Superseded task"]);
    superseded.release();
    await eventually(() => f.latest(), ({ status }) => status === "ready" || names.includes("Newest task"),
      "superseded run did not finish");
    advanceTime(hourMs - 1);
    await delay(intervalMs * 10);
    assert.deepEqual(names, ["Initial task", "Superseded task"], "a discarded run still spent a model evaluation");
    advanceTime(1);
    await eventually(() => names.includes("Newest task"), Boolean, "newest run did not start");
    assert.equal((await f.latest()).answer.text, "Recommendation for Initial task.");
    newest.release();
    await f.waitForAnswer("Recommendation for Newest task.");
    assert.deepEqual(names, ["Initial task", "Superseded task", "Newest task"]);
  } finally {
    superseded.release();
    newest.release();
  }
});

test("Wick retains the last answer on failure, suppresses unchanged retries, and throttles changed input",
  { timeout: 30000 }, async (t) => {
    const f = fixture(t);
    const advanceTime = f.controlTime();
    let task = f.create({ name: "Working task" });
    const names = [];
    const run = ({ snapshot }) => {
      const name = snapshot.issues.find(({ id }) => id === task.id)?.name;
      names.push(name);
      if (name.startsWith("Failed")) throw new Error("Private runner diagnostics");
      return `Recommendation for ${name}.`;
    };
    await f.start(run);
    const approved = await f.waitForAnswer("Recommendation for Working task.");
    advanceTime();
    task = f.patch(task, { name: "Failed task" });
    const failed = await eventually(() => f.latest(), ({ status }) => status === "failed", "Wick did not report failure");
    assert.deepEqual(failed.answer, approved.answer);
    assert.doesNotMatch(JSON.stringify(failed), /Private runner diagnostics/);
    await delay(intervalMs * 10);
    assert.deepEqual(names, ["Working task", "Failed task"]);

    await f.stop();
    await f.start(run);
    const restarted = await f.latest();
    assert.equal(restarted.status, "failed");
    assert.deepEqual(restarted.answer, approved.answer);
    await delay(intervalMs * 10);
    assert.deepEqual(names, ["Working task", "Failed task"]);

    advanceTime();
    await delay(intervalMs * 10);
    assert.deepEqual(names, ["Working task", "Failed task"], "the same failed snapshot is not retried after the hour");

    task = f.patch(task, { name: "Failed again" });
    await eventually(() => names.includes("Failed again"), Boolean, "changed input did not run after the hour");
    await eventually(() => f.latest(), ({ status }) => status === "failed", "Wick did not report the second failure");
    f.patch(task, { name: "Repaired task" });
    advanceTime(hourMs - 1);
    await delay(intervalMs * 10);
    assert.deepEqual(names, ["Working task", "Failed task", "Failed again"], "a failed run still spent a model evaluation");
    assert.deepEqual((await f.latest()).answer, approved.answer);
    advanceTime(1);
    await f.waitForAnswer("Recommendation for Repaired task.");
    assert.deepEqual(names, ["Working task", "Failed task", "Failed again", "Repaired task"]);
  });

test("Wick latest preserves prose and links only IDs in the selected project without editing work",
  { timeout: 30000 }, async (t) => {
    const f = fixture(t, ["alpha", "beta"]);
    const row = f.create({ name: "Alpha task" });
    const other = f.create({ project: "beta", name: "Beta private task" });
    const prose = `Start with ${row.id}.\n\nRevisit ${row.id}, not ${other.id} or alpha-notregistered.`;
    const before = [f.bytes(row), f.bytes(other)];
    await f.start(({ project }) => project === "alpha" ? prose : "Beta private recommendation.");
    const byProject = await f.waitForAnswer(prose);
    assert.equal(byProject.project, "alpha");
    assert.deepEqual(byProject.answer.issueIds, [row.id]);
    const byRepo = await f.latest({ repository: "github.com/fixture/alpha" });
    assert.equal(byRepo.project, "alpha");
    assert.deepEqual(byRepo.answer, byProject.answer);
    const beta = await f.waitForAnswer("Beta private recommendation.", { project: "beta" });
    assert.deepEqual(beta.answer.issueIds, []);
    for (const badScope of [{ project: "unknown" }, { project: "../alpha" },
      { project: "alpha", repository: "github.com/fixture/beta" },
      { project: "alpha", regenerate: true }]) {
      const response = await f.read(latestRoute, badScope);
      assert.ok(response.status >= 400 && response.status < 500, JSON.stringify(response));
      assert.doesNotMatch(JSON.stringify(response.body), /Start with|Beta private/);
    }
    assert.deepEqual([f.bytes(row), f.bytes(other)], before);
  });

test("Wick latest reports the newest issue creation time, including closed issues and observations",
  { timeout: 30000 }, async (t) => {
    const f = fixture(t, ["alpha", "beta", "empty"]);
    const advanceTime = f.controlTime();
    const alphaCreated = "2025-02-01T00:00:00.000Z";
    const betaCreated = "2025-03-01T00:00:00.000Z";
    f.create({ name: "Older open task" }, "2025-01-01T00:00:00.000Z");
    let newest = f.create({ name: "Inspect the grafts" }, alphaCreated);
    f.create({ project: "beta", name: "Other project task" }, betaCreated);
    await f.start(({ project, snapshot }) => {
      if (project !== "alpha") return "Review the project.";
      const { name, status } = snapshot.issues.find(({ id }) => id === newest.id);
      return `${name} (${status}).`;
    });
    assert.equal((await f.waitForAnswer("Inspect the grafts (open).")).latestIssueCreatedAt, alphaCreated);
    assert.equal((await f.latest({ project: "beta" })).latestIssueCreatedAt, betaCreated);
    assert.equal((await f.latest({ project: "empty" })).latestIssueCreatedAt, null);

    advanceTime();
    newest = f.patch(newest, { name: "Check the grafts" }, "2025-04-01T00:00:00.000Z");
    assert.equal((await f.waitForAnswer("Check the grafts (open).")).latestIssueCreatedAt, alphaCreated,
      "editing the issue and replacing the saved answer do not change the sort key");
    advanceTime();
    f.patch(newest, { status: "closed" }, "2025-05-01T00:00:00.000Z");
    const closed = await f.waitForAnswer("Check the grafts (closed).");
    assert.equal(closed.latestIssueCreatedAt, alphaCreated, "the closed issue still outranks the older open issue");

    assert.equal((await f.latest()).latestIssueCreatedAt, alphaCreated, "warm the index with the saved answer");
    const observationCreated = "2025-06-01T00:00:00.000Z";
    f.create({ name: "A fallen branch", status: "observation" }, observationCreated);
    const observed = await f.latest();
    assert.deepEqual(observed.answer, closed.answer, "the saved answer stays unchanged");
    assert.equal(observed.latestIssueCreatedAt, observationCreated, "the same daemon sees the new issue immediately");
    assert.equal((await f.latest({ project: "beta" })).latestIssueCreatedAt, betaCreated,
      "the observation does not change the sort key of another project");
  });

test("Wick issue detail requires a current project record referenced in the saved answer",
  { timeout: 30000 }, async (t) => {
    const f = fixture(t, ["alpha", "beta"]);
    const unreferenced = f.create({ name: "Unreferenced prerequisite" });
    const blocked = f.create({
      name: "Referenced blocked work", blocked_by: [unreferenced.id], priority: "P2",
      description: "Blocked work detail.", notes: "Wait for the prerequisite.",
    });
    const closed = f.patch(f.create({
      name: "Referenced closed work", description: "Closed work detail.", notes: "Keep for context.",
    }), { status: "closed" });
    const foreign = f.create({ project: "beta", name: "Other project task", description: "Other project detail." });
    const prose = `Review ${closed.id} and ${blocked.id}; ${foreign.id} is not ours.`;
    await f.start(({ project }) => project === "alpha" ? prose : "Start by reviewing the backlog.");
    assert.deepEqual((await f.waitForAnswer(prose)).answer.issueIds, [closed.id, blocked.id]);

    const wickIssue = (body) => f.read("/v1/wick/issue", body);
    const workIssue = (id) => f.read("/v1/work/issue", { project: "alpha", id });
    const denied = { status: 404, body: { error: "issue_unavailable" } };
    assert.deepEqual(await wickIssue({ project: "alpha", id: closed.id }), {
      status: 200, body: {
        id: closed.id, name: closed.name, priority: null, blocked: false, status: "closed",
        description: "Closed work detail.", notes: "Keep for context.",
      },
    });
    const repoScope = { repository: "github.com/fixture/alpha", expectedProject: "alpha", id: blocked.id };
    assert.deepEqual(await wickIssue(repoScope), {
      status: 200, body: {
        id: blocked.id, name: blocked.name, priority: "P2", blocked: true, status: "open",
        description: "Blocked work detail.", notes: "Wait for the prerequisite.",
      },
    });
    assert.deepEqual(await wickIssue({ ...repoScope, expectedProject: "beta" }), denied);
    assert.deepEqual(await wickIssue({ project: "alpha", id: foreign.id }), denied);
    assert.deepEqual(await wickIssue({ project: "alpha", id: unreferenced.id }), denied);
    assert.equal((await workIssue(unreferenced.id)).status, 200, "ordinary reads do not require a Wick reference");
    assert.deepEqual(await workIssue(closed.id), denied);
    assert.deepEqual(await workIssue(blocked.id), denied);

    // Keep the saved alpha prose unchanged while moving the record. The old
    // link must disappear without waiting for a replacement recommendation.
    await f.stop();
    assert.equal(f.transfer(closed, "beta").project, "beta");
    await f.start();
    assert.deepEqual((await f.latest()).answer, { text: prose, issueIds: [blocked.id] });
    assert.deepEqual(await wickIssue({ project: "alpha", id: closed.id }), denied);
    assert.deepEqual(await wickIssue({ project: "beta", id: closed.id }), denied);
  });

test("Wick does not run a registered checkout with a conflicting legacy origin", { timeout: 30000 }, async (t) => {
  const f = fixture(t, ["alpha", "beta"]);
  f.create({ project: "beta", name: "Work in the legacy checkout" });
  const record = f.registration("beta");
  const pinned = readFileSync(record, "utf8");
  assert.match(pinned, /^github_repo: .+\n/m);
  writeFileSync(record, pinned.replace(/^github_repo: .+\n/m, ""));
  f.git("-C", f.checkout("beta"), "remote", "set-url", "origin", "https://github.com/fixture/alpha.git");

  const called = [];
  await f.start(({ project }) => {
    called.push(project);
    return "This run should not have occurred.";
  }, { resolveCheckout: undefined });
  const beta = await eventually(() => f.latest({ project: "beta" }),
    ({ status, answer }) => status === "deferred" || answer !== null, "legacy checkout was never resolved");
  assert.equal(beta.status, "deferred");
  assert.equal(beta.answer, null);
  assert.ok(!called.includes("beta"), "the ambiguous checkout must not invoke the runner");
});

test("Wick recovers an abandoned attempt on restart without a work edit", { timeout: 30000 }, async (t) => {
  const f = fixture(t);
  const row = f.create({ name: "Unchanged task" });
  const before = f.bytes(row);
  await f.start(({ signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve("Aborted answer must not publish."), { once: true });
  }));
  await eventually(() => f.latest(), ({ status }) => status === "running", "first attempt did not start");
  const stateFile = f.wickState("alpha");
  const abandoned = readFileSync(stateFile);
  assert.equal(JSON.parse(abandoned).attempt.status, "running");
  await f.stop();
  // Restore the bytes a process death would leave, not any graceful-stop cleanup.
  writeFileSync(stateFile, abandoned, { mode: 0o600 });

  let calls = 0;
  await f.start(() => {
    calls++;
    return "Recovered recommendation.";
  });
  await f.waitForAnswer("Recovered recommendation.");
  assert.equal(calls, 1);
  assert.deepEqual(f.bytes(row), before);
});

test("Wick retries a deferred runner on a later check of the unchanged snapshot", { timeout: 30000 }, async (t) => {
  const f = fixture(t);
  const row = f.create({ name: "Pending recommendation" });
  const before = f.bytes(row);
  const retryInterval = 300;
  let available = false;
  const calls = [];
  await f.start(() => {
    calls.push(performance.now());
    if (!available) throw Object.assign(new Error("Shared host unavailable"), { code: "WICK_DEFERRED" });
    return "Recommendation after the host became available.";
  }, { intervalMs: retryInterval });

  const pending = await eventually(() => f.latest(), ({ status }) => status === "failed" || calls.length >= 2,
    "temporarily unavailable runner was not retried");
  assert.notEqual(pending.status, "failed");
  assert.equal(pending.answer, null);
  assert.ok(calls[1] - calls[0] >= retryInterval - 20, "a deferral should wait for the next check");
  available = true;
  await f.waitForAnswer("Recommendation after the host became available.");
  assert.deepEqual(f.bytes(row), before);
});

for (const { recovery, restart } of [
  { recovery: "on the next poll", restart: false },
  { recovery: "after restarting before the next poll", restart: true },
]) {
  test(`Wick retries a failed finish ${recovery} without another model call`, { timeout: 30000 }, async (t) => {
    const f = fixture(t);
    const row = f.create({ name: "Unchanged task after persistence failure" });
    const before = f.bytes(row);
    const finish = gate();
    const answer = "Answer whose finish could not persist.";
    const state = f.wickState("alpha");
    let calls = 0;
    const finishFailed = observeReconcileFailure(t);
    const run = async () => {
      calls++;
      await finish.promise;
      return answer;
    };

    try {
      await f.start(run, restart ? { intervalMs: 60_000 } : {});
      await eventually(() => f.latest(), ({ status }) => status === "running", "first attempt did not start");
      // The state store refuses these permissions even when the tests run as root.
      chmodSync(state, 0o644);
      try {
        finish.release();
        await eventually(finishFailed, Boolean, "finish did not encounter the controlled state failure");
        assert.equal(JSON.parse(readFileSync(state, "utf8")).attempt.status, "running");
        if (restart) await f.stop(); // Keep the failure in place until the first producer has stopped.
      } finally {
        chmodSync(state, 0o600);
      }
      if (restart) await f.start(run);
      await f.waitForAnswer(answer);
      assert.equal(calls, 1, "only persistence should retry after a completed model call");
      assert.deepEqual(f.bytes(row), before);
    } finally {
      finish.release();
    }
  });
}

test("Wick retries a finish that timed out on the canonical store lock after restart without another model call",
  { timeout: 30000 }, async (t) => {
    const f = fixture(t);
    const row = f.create({ name: "Unchanged task after lock contention" });
    const before = f.bytes(row);
    const finish = gate();
    const finishFailed = observeReconcileFailure(t);
    const answer = "Original recommendation before the finish timed out.";
    let calls = 0;
    const run = async () => {
      calls++;
      await finish.promise;
      return answer;
    };

    try {
      // Restart before the first producer's next poll can retry persistence.
      await f.start(run, { intervalMs: 60_000 });
      await eventually(() => f.latest(), ({ status }) => status === "running", "first attempt did not start");
      const releaseStoreLock = f.holdStoreLock();
      try {
        finish.release();
        await eventually(finishFailed, Boolean, "finish did not time out while the canonical store lock was held");
        assert.equal(JSON.parse(readFileSync(f.wickState("alpha"), "utf8")).attempt.status, "running");
      } finally {
        releaseStoreLock();
      }
      await f.stop();
      await f.start(run);
      await f.waitForAnswer(answer);
      assert.equal(calls, 1, "recover the completed result without calling the model again");
      assert.deepEqual(f.bytes(row), before);
    } finally {
      finish.release();
    }
  });
