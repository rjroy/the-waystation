import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseDocument } from "yaml";
import { startService } from "../src/service-socket.mjs";
import { canonicalGitHubRepository, isCanonicalGitHubRepository, repositoryForLocation } from "../src/github-repository.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

// Match the frontmatter extraction and YAML validation used by work-query.
function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  assert.ok(match, "missing fixture registration frontmatter");
  const doc = parseDocument(match[1], { uniqueKeys: true });
  assert.deepEqual(doc.errors, []);
  return doc.toJS({ maxAliasCount: 0 });
}

function command(dir, env, executable, args) {
  const result = spawnSync(executable, args, { cwd: dir, env, encoding: "utf8", timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `fixture command failed: ${result.stderr}`);
  return result.stdout;
}

async function fixture(t) {
  const dir = mkdtempSync("/tmp/opencode/ws-repository-work-");
  const store = join(dir, "store");
  const socket = join(dir, "s");
  const env = { ...process.env, WAYSTATION_STORE: store, WAYSTATION_MODE: "local" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") || ["WAYSTATION_URL", "WAYSTATION_SOCKET", "WAYSTATION_INGRESS",
      "WAYSTATION_SELECTION", "WAYSTATION_TEST_PAUSE_AT"].includes(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(dir, "absent-gitconfig");
  let server;
  let closeHttps;
  t.after(async () => {
    try {
      await closeHttps?.();
    } finally {
      try {
        if (server) {
          server.stopWorkers();
          server.closeIdleConnections();
          await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  const run = (executable, args) => command(dir, env, executable, args);
  const waystation = (...args) => run(process.execPath, [join(root, "bin", "waystation.mjs"), ...args]);
  waystation("init");
  mkdirSync(join(store, "issues"), { recursive: true });
  const register = (slug, origin) => {
    const repo = join(dir, slug);
    run("git", ["init", "-q", repo]);
    run("git", ["-C", repo, "remote", "add", "origin", origin]);
    waystation("register", slug, repo);
    return repo;
  };
  const start = async () => { server = await startService({ store, socket }); };
  const startHttps = async () => {
    await start();
    return startHttpsFixture({ after: (close) => { closeHttps = close; } }, dir, { socket });
  };
  return { dir, env, store, socket, register, run, start, startHttps };
}

function post(socketPath, body, path = "/v1/work") {
  return new Promise((done, fail) => {
    const req = request({
      socketPath, path, method: "POST",
      headers: { "content-type": "application/json" },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => {
        try { done({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (error) { fail(error); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("service request timed out")));
    req.on("error", fail);
    req.end(JSON.stringify(body));
  });
}

test("registration persists canonical GitHub identities for common origin aliases", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  for (const [slug, origin, expected] of [
    ["alpha", "https://GitHub.com/Acme/Alpha.git", "github.com/acme/alpha"],
    ["beta", "git@github.com:Acme/Beta.git", "github.com/acme/beta"],
    ["gamma", "ssh://git@github.com/Acme/Gamma.git", "github.com/acme/gamma"],
  ]) {
    f.register(slug, origin);
    const record = frontmatter(readFileSync(join(f.store, "projects", `${slug}.md`), "utf8"));
    assert.equal(record.github_repo, expected, "registration must persist canonical identity, not a remote URL");
  }
});

test("relative registration from a repository records its GitHub identity", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const repo = join(f.dir, "relative");
  f.run("git", ["init", "-q", repo]);
  f.run("git", ["-C", repo, "remote", "add", "origin", "git@github.com:Acme/Relative.git"]);
  command(repo, f.env, process.execPath, [join(root, "bin", "waystation.mjs"), "register", "relative", "."]);
  const record = frontmatter(readFileSync(join(f.store, "projects", "relative.md"), "utf8"));
  assert.equal(record.github_repo, "github.com/acme/relative");
});

test("new registrations reject an already registered canonical GitHub identity", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  f.register("alpha", "https://github.com/Acme/Shared.git");
  const before = readFileSync(join(f.store, "projects", "alpha.md"));
  const repo = join(f.dir, "beta");
  f.run("git", ["init", "-q", repo]);
  f.run("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/shared.git"]);
  const result = spawnSync(process.execPath, [join(root, "bin", "waystation.mjs"), "register", "beta", repo],
    { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 10000 });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, "the duplicate identity must not be published");
  assert.match(result.stderr, /(?:duplicate|conflict|already|ambiguous)/i);
  assert.equal(existsSync(join(f.store, "projects", "beta.md")), false);
  assert.deepEqual(readFileSync(join(f.store, "projects", "alpha.md")), before);
});

test("multiple distinct origin URLs do not choose one GitHub identity", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const repo = f.register("alpha", "https://github.com/Acme/Alpha.git");
  f.run("git", ["-C", repo, "config", "--local", "--add", "remote.origin.url", "git@github.com:Acme/Other.git"]);
  assert.equal(repositoryForLocation(repo), null, "ambiguous local origin must not select either identity");
});

test("an included origin and an inline origin cannot be mistaken for one repository", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const repo = join(f.dir, "included");
  const include = join(f.dir, "origin-config");
  f.run("git", ["init", "-q", repo]);
  writeFileSync(include, '[remote "origin"]\n\turl = https://github.com/Acme/Beta.git\n');
  f.run("git", ["-C", repo, "config", "--local", "include.path", include]);
  f.run("git", ["-C", repo, "config", "--local", "--add", "remote.origin.url", "https://github.com/Acme/Alpha.git"]);
  const effective = f.run("git", ["-C", repo, "config", "--local", "--includes", "--get-all", "remote.origin.url"]);
  assert.deepEqual(effective.trim().split(/\r?\n/), [
    "https://github.com/Acme/Beta.git", "https://github.com/Acme/Alpha.git",
  ]);
  assert.equal(repositoryForLocation(repo), null, "multiple effective fetch URLs must fail closed");
});

test("origin URL rewriting cannot select the unrevised GitHub identity", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const repo = join(f.dir, "rewritten");
  f.run("git", ["init", "-q", repo]);
  f.run("git", ["-C", repo, "remote", "add", "origin", "https://github.com/Acme/Alpha.git"]);
  f.run("git", ["-C", repo, "config", "--local",
    "url.https://github.com/Acme/Beta.git.insteadOf", "https://github.com/Acme/Alpha.git"]);
  assert.equal(f.run("git", ["-C", repo, "remote", "get-url", "origin"]).trim(), "https://github.com/Acme/Beta.git");
  const identity = repositoryForLocation(repo);
  assert.ok(identity === null || identity === "github.com/acme/beta",
    "rewrite must resolve to the effective identity or fail closed");
});

test("a literal carriage return in the effective origin cannot select a repository", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const repo = join(f.dir, "carriage");
  const origin = "https://github.com/Acme/Alpha.git\r";
  f.run("git", ["init", "-q", repo]);
  f.run("git", ["-C", repo, "config", "--local", "remote.origin.url", origin]);
  assert.equal(f.run("git", ["-C", repo, "remote", "get-url", "--all", "origin"]), `${origin}\n`);
  assert.equal(repositoryForLocation(repo), null, "a malformed effective URL must fail closed");
});

test("canonicalization and registration cannot publish an identity their own validator rejects", { timeout: 30000 }, async (t) => {
  const origin = "https://github.com/Acme/invalid.git.git";
  const identity = canonicalGitHubRepository(origin);
  assert.ok(identity === null || isCanonicalGitHubRepository(identity),
    "a non-null canonicalization result must pass canonical validation");
  const f = await fixture(t);
  f.register("alpha", "https://github.com/Acme/Alpha.git");
  const repo = join(f.dir, "invalid");
  f.run("git", ["init", "-q", repo]);
  f.run("git", ["-C", repo, "remote", "add", "origin", origin]);
  const registration = spawnSync(process.execPath, [join(root, "bin", "waystation.mjs"), "register", "invalid", repo],
    { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 10000 });
  assert.ifError(registration.error);
  const path = join(f.store, "projects", "invalid.md");
  if (registration.status === 0) {
    const record = frontmatter(readFileSync(path, "utf8"));
    assert.ok(record.github_repo === undefined || isCanonicalGitHubRepository(record.github_repo));
  } else {
    assert.equal(existsSync(path), false, "a rejected registration must not leave a project record");
  }
  await f.start();
  const existing = await post(f.socket, { project: "alpha" });
  assert.equal(existing.status, 200, "a problematic registration must not poison unrelated store reads");
  assert.equal(existing.body.project, "alpha");
});

test("interrupted identity refresh publishes through the recoverable store journal", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const repo = f.register("alpha", "https://github.com/Acme/Alpha.git");
  f.run("git", ["-C", repo, "remote", "set-url", "origin", "git@github.com:Acme/Updated.git"]);
  // The existing journal's fault-injection point must pause after the first
  // durable publication, allowing a killed writer to be replayed by a reader.
  const marker = "repository-refresh-after-first-write";
  const interrupted = spawnSync(process.execPath, [join(root, "bin", "waystation.mjs"), "refresh-repository", "alpha"], {
    cwd: f.dir, env: { ...f.env, WAYSTATION_TEST_PAUSE_AT: marker },
    encoding: "utf8", timeout: 2000, killSignal: "SIGKILL",
  });
  assert.equal(interrupted.error?.code, "ETIMEDOUT", "refresh did not pause at the durable journal fault point");
  assert.match(interrupted.stderr, new RegExp(`WAYSTATION_TEST_PAUSED ${marker}`));
  const journal = join(f.dir, ".store.waystation-journal");
  assert.equal(existsSync(journal), true, "interrupted refresh must leave a replayable store journal");
  await f.start();
  const record = frontmatter(readFileSync(join(f.store, "projects", "alpha.md"), "utf8"));
  assert.equal(record.github_repo, "github.com/acme/updated");
  assert.equal(existsSync(journal), false, "service startup must complete journal recovery");
  const read = await post(f.socket, { repository: "github.com/acme/updated" });
  assert.equal(read.status, 200);
  assert.equal(read.body.project, "alpha");
});

test("repository work resolves persisted identity, switches without stale work, and rejects raw URLs", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const alpha = f.register("alpha", "https://github.com/Acme/Alpha.git");
  f.register("beta", "git@github.com:Acme/Beta.git");
  for (const [project, title] of [["alpha", "ALPHA FIXTURE ONLY"], ["beta", "BETA FIXTURE ONLY"]]) {
    writeFileSync(join(f.store, "issues", `${project}-one.md`),
      `---\nid: ${project}-one\nproject: ${project}\nstatus: open\nname: ${title}\n---\n`);
  }
  // A later change to a live Git config must not rewrite registration authority.
  f.run("git", ["-C", alpha, "remote", "set-url", "origin", "https://github.com/other/changed.git"]);
  const before = readFileSync(join(f.store, "projects", "alpha.md"));
  await f.start();

  const first = await post(f.socket, { repository: "github.com/acme/alpha" });
  assert.equal(first.status, 200);
  assert.equal(first.body.project, "alpha");
  assert.deepEqual(first.body.ready.map(({ name }) => name), ["ALPHA FIXTURE ONLY"]);

  const unlinked = await post(f.socket, { repository: "github.com/acme/unregistered" });
  assert.equal(unlinked.status, 200);
  assert.deepEqual(unlinked.body, { project: null, inProgress: [], ready: [] });

  const second = await post(f.socket, { repository: "github.com/acme/beta" });
  assert.equal(second.status, 200);
  assert.equal(second.body.project, "beta");
  assert.deepEqual(second.body.ready.map(({ name }) => name), ["BETA FIXTURE ONLY"]);

  const secret = "fixture-secret-never-echo";
  for (const repository of [
    `https://${secret}@github.com/Acme/Alpha.git`,
    "https://github.com/Acme/Alpha.git",
    "C:\\Projects\\alpha",
    "github.com.evil.invalid/acme/alpha",
  ]) {
    const rejected = await post(f.socket, { repository });
    assert.equal(rejected.status, 400);
    assert.doesNotMatch(JSON.stringify(rejected.body), /fixture-secret-never-echo|ALPHA FIXTURE ONLY|BETA FIXTURE ONLY/);
  }
  const legacy = await post(f.socket, { project: "alpha" });
  assert.equal(legacy.status, 200, "explicit project selection remains compatible");
  assert.deepEqual(readFileSync(join(f.store, "projects", "alpha.md")), before);
});

test("repository identity work read excludes persisted observations alongside ready work", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  f.register("alpha", "https://github.com/Acme/Alpha.git");
  writeFileSync(join(f.store, "issues", "alpha-one.md"),
    "---\nid: alpha-one\nproject: alpha\nstatus: open\nname: READY FIXTURE\n---\n");
  writeFileSync(join(f.store, "issues", "alpha-observed.md"),
    "---\nid: alpha-observed\nproject: alpha\nstatus: observation\nname: OBSERVATION FIXTURE\n---\n");
  await f.start();

  const response = await post(f.socket, { repository: "github.com/acme/alpha" });
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.body).sort(), ["inProgress", "project", "ready"]);
  assert.equal(response.body.project, "alpha");
  assert.deepEqual(response.body.ready.map(({ id }) => id), ["alpha-one"]);
  assert.deepEqual(response.body.inProgress, []);
  assert.doesNotMatch(JSON.stringify(response.body), /OBSERVATION FIXTURE|alpha-observed/);
});

test("duplicate canonical repository registrations cannot select either project's work", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  f.register("alpha", "https://github.com/Acme/Shared.git");
  f.register("beta", "git@github.com:acme/different.git");
  for (const project of ["alpha", "beta"]) {
    writeFileSync(join(f.store, "issues", `${project}-one.md`),
      `---\nid: ${project}-one\nproject: ${project}\nstatus: open\nname: ${project} fixture secret\n---\n`);
  }
  await f.start();
  // Force a persisted conflict after startup even if registration rejects duplicates.
  for (const project of ["alpha", "beta"]) {
    const path = join(f.store, "projects", `${project}.md`);
    const text = readFileSync(path, "utf8");
    const withoutIdentity = text.replace(/^github_repo:.*\n/m, "");
    const marker = "\n---\n";
    const end = withoutIdentity.indexOf(marker, 4);
    assert.notEqual(end, -1, "registration frontmatter must end");
    writeFileSync(path, `${withoutIdentity.slice(0, end)}\ngithub_repo: "github.com/acme/shared"${withoutIdentity.slice(end)}`);
  }
  const response = await post(f.socket, { repository: "github.com/acme/shared" });
  assert.ok(response.status === 409 ||
    (response.status === 200 && response.body.project === null &&
      response.body.ready?.length === 0 && response.body.inProgress?.length === 0));
  assert.doesNotMatch(JSON.stringify(response.body), /fixture secret/);
});

test("repository detail refuses a project reassignment after the list read even if the issue ID moves", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const alpha = f.register("alpha", "https://github.com/Acme/Shared.git");
  const beta = f.register("beta", "https://github.com/Acme/Other.git");
  const issuePath = join(f.store, "issues", "alpha-one.md");
  const image = (project, name) => `---\nid: alpha-one\nproject: ${project}\nstatus: open\nname: ${name}\n---\n\n${name} detail\n`;
  writeFileSync(issuePath, image("alpha", "ALPHA FIXTURE"));
  await f.start();
  const repository = "github.com/acme/shared";
  const initial = await post(f.socket, { repository });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.project, "alpha");
  assert.deepEqual(initial.body.ready.map(({ id }) => id), ["alpha-one"]);

  // Complete both administrative changes between the list and detail requests.
  const cli = join(root, "bin", "waystation.mjs");
  f.run("git", ["-C", alpha, "remote", "set-url", "origin", "https://github.com/Acme/Retired.git"]);
  f.run(process.execPath, [cli, "refresh-repository", "alpha"]);
  f.run("git", ["-C", beta, "remote", "set-url", "origin", "https://github.com/Acme/Shared.git"]);
  f.run(process.execPath, [cli, "refresh-repository", "beta"]);
  writeFileSync(issuePath, image("beta", "BETA FIXTURE"));

  const stale = await post(f.socket, { repository, expectedProject: initial.body.project, id: "alpha-one" }, "/v1/work/issue");
  assert.equal(stale.status, 404);
  assert.doesNotMatch(JSON.stringify(stale.body), /BETA FIXTURE/);
  const missing = await post(f.socket, { repository, id: "alpha-one" }, "/v1/work/issue");
  assert.equal(missing.status, 400);
  const current = await post(f.socket, { repository, expectedProject: "beta", id: "alpha-one" }, "/v1/work/issue");
  assert.equal(current.status, 200);
  assert.equal(current.body.description, "BETA FIXTURE detail");
  const legacy = await post(f.socket, { project: "beta", id: "alpha-one" }, "/v1/work/issue");
  assert.equal(legacy.status, 200, "explicit slug detail remains compatible");
  assert.deepEqual(legacy.body, current.body);
});

test("the same service-mode server plugin resolves each calling session without a global project", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const alpha = f.register("alpha", "https://github.com/Acme/Alpha.git");
  const unlinked = join(f.store, "..", "unlinked");
  f.run("git", ["init", "-q", unlinked]);
  f.run("git", ["-C", unlinked, "remote", "add", "origin", "git@github.com:Acme/Unregistered.git"]);
  writeFileSync(join(f.store, "issues", "alpha-one.md"),
    "---\nid: alpha-one\nproject: alpha\nstatus: open\nname: ALPHA FIXTURE ONLY\n---\n");
  const https = await f.startHttps();
  const script = `
    import plugin from ${JSON.stringify(pathToFileURL(join(root, "src", "server.mjs")).href)};
    import { workRpc } from ${JSON.stringify(pathToFileURL(join(root, "src", "work-rpc.mjs")).href)};
    const directories = { alpha: process.env.FIXTURE_ALPHA, unlinked: process.env.FIXTURE_UNLINKED };
    async function mount(directory) {
      const tools = new Map();
      let registered = 0;
      const ctx = {
        options: {}, location: { directory },
        rpc: { async register(contract, handlers) {
          if (contract !== workRpc || Object.keys(handlers).sort().join(",") !== "issue,work") {
            throw new Error("unexpected RPC registration");
          }
          registered++;
        } },
        tool: { async transform(fn) { fn({ add(tool) { tools.set(tool.name, tool); } }); } },
        session: {
          async hook() {},
          async get({ sessionID }) { return { id: sessionID, location: { directory: directories[sessionID] } }; },
        },
      };
      await plugin.setup(ctx);
      if (registered !== 1) throw new Error("work RPC not registered exactly once");
      const work = tools.get("waystation_work");
      if (!work) throw new Error("work tool not registered");
      return work;
    }
    try {
      const alphaWork = await mount(directories.alpha);
      const unlinkedWork = await mount(directories.unlinked);
      const first = await alphaWork.execute({}, { sessionID: "alpha" });
      const second = await unlinkedWork.execute({}, { sessionID: "unlinked" });
      const mismatch = await alphaWork.execute({}, { sessionID: "unlinked" });
      console.log(JSON.stringify({ first, second, mismatch }));
    } catch (error) { console.log(JSON.stringify({ error: error.message })); }
  `;
  const env = { ...f.env, FIXTURE_ALPHA: alpha, FIXTURE_UNLINKED: unlinked, NODE_EXTRA_CA_CERTS: https.caFile };
  for (const key of Object.keys(env)) {
    if (key.startsWith("WAYSTATION_")) delete env[key];
  }
  Object.assign(env, { WAYSTATION_MODE: "service", WAYSTATION_URL: https.url });
  const result = await new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 10000);
    child.once("error", fail);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return fail(new Error(`plugin subprocess failed: ${stderr}`));
      try { done(JSON.parse(stdout)); } catch (error) { fail(error); }
    });
  });
  assert.equal(result.error, undefined, "service plugin must not require a global project");
  assert.match(result.first.content, /ALPHA FIXTURE ONLY/);
  assert.doesNotMatch(result.second.content, /ALPHA FIXTURE ONLY/);
  assert.match(result.second.content, /(?:no|not).*(?:linked|registered|project|repository)/i);
  assert.match(result.mismatch.content, /cannot read work|failed|error/i);
  assert.doesNotMatch(result.mismatch.content, /ALPHA FIXTURE ONLY/);
});

test("options-only service exposes session-checked work RPC and re-resolves a changed origin for list and detail", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const alpha = f.register("alpha", "https://github.com/Acme/Alpha.git");
  f.register("beta", "git@github.com:Acme/Beta.git");
  for (const [project, title] of [["alpha", "ALPHA FIXTURE ONLY"], ["beta", "BETA FIXTURE ONLY"]]) {
    writeFileSync(join(f.store, "issues", `${project}-one.md`),
      `---\nid: ${project}-one\nproject: ${project}\nstatus: open\nname: ${title}\n---\n\n${title} DETAIL\n`);
  }
  const https = await f.startHttps();
  const script = `
    import { spawnSync } from "node:child_process";
    import plugin from ${JSON.stringify(pathToFileURL(join(root, "src", "server.mjs")).href)};
    const directory = process.env.FIXTURE_ALPHA;
    let handlers;
    const ctx = {
      options: { serviceUrl: process.env.FIXTURE_URL },
      location: { directory },
      tool: { async transform(fn) { fn({ add() {} }); } },
      rpc: { async register(_contract, implementation) { handlers = implementation; } },
      session: {
        async hook() {},
        async get({ sessionID }) {
          return { id: sessionID === "bad" ? "different" : sessionID, location: { directory } };
        },
      },
    };
    const context = { signal: AbortSignal.timeout(5000), error(type) { throw new Error(type); } };
    const safely = async (fn) => { try { return await fn(); } catch (error) { return { error: error.message }; } };
    const setOrigin = (url) => {
      const result = spawnSync("git", ["-C", directory, "remote", "set-url", "origin", url], { encoding: "utf8" });
      if (result.status !== 0) throw new Error("fixture git failed");
    };
    try {
      await plugin.setup(ctx);
      if (!handlers?.work || !handlers?.issue) throw new Error("service work RPC not registered");
      const first = await safely(() => handlers.work({ sessionID: "same" }, context));
      const firstDetail = await safely(() => handlers.issue({ sessionID: "same", id: "alpha-one" }, context));
      setOrigin("git@github.com:Acme/Beta.git");
      const second = await safely(() => handlers.work({ sessionID: "same" }, context));
      const staleDetail = await safely(() => handlers.issue({ sessionID: "same", id: "alpha-one" }, context));
      const secondDetail = await safely(() => handlers.issue({ sessionID: "same", id: "beta-one" }, context));
      setOrigin("https://github.com/Acme/Unregistered.git");
      const missing = await safely(() => handlers.work({ sessionID: "same" }, context));
      const invalidSession = await safely(() => handlers.work({ sessionID: "bad" }, context));
      console.log(JSON.stringify({ first, firstDetail, second, staleDetail, secondDetail, missing, invalidSession }));
    } catch (error) { console.log(JSON.stringify({ error: error.message })); }
  `;
  const env = { ...f.env, FIXTURE_ALPHA: alpha, FIXTURE_URL: https.url, NODE_EXTRA_CA_CERTS: https.caFile };
  for (const key of Object.keys(env)) {
    if (key.startsWith("WAYSTATION_")) delete env[key];
  }
  const result = await new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 10000);
    child.once("error", fail);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return fail(new Error(`plugin subprocess failed: ${stderr}`));
      try { done(JSON.parse(stdout)); } catch (error) { fail(error); }
    });
  });
  assert.equal(result.error, undefined, "configured service must register the ordinary work RPC");
  assert.equal(result.first.project, "alpha");
  assert.match(result.firstDetail.description, /ALPHA FIXTURE ONLY DETAIL/);
  assert.equal(result.second.project, "beta");
  assert.deepEqual(result.second.ready.map(({ id }) => id), ["beta-one"]);
  assert.ok(result.staleDetail.error, "detail from the prior repository must be refused");
  assert.doesNotMatch(JSON.stringify(result.staleDetail), /ALPHA FIXTURE ONLY/);
  assert.match(result.secondDetail.description, /BETA FIXTURE ONLY DETAIL/);
  assert.deepEqual(result.missing, { project: null, inProgress: [], ready: [] });
  assert.ok(result.invalidSession.error, "RPC must verify the calling session identity");
});
