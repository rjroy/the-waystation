import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "yaml";
import { runIssueOperationLocked } from "../src/issue-store.mjs";
import { startService } from "../src/service-socket.mjs";
import { withStoreLock } from "../src/store-init.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "waystation.mjs");
const backup = join(root, "bin", "waystation-backup.mjs");
const plugin = new URL("../src/server.mjs", import.meta.url).href;
const exec = promisify(execFile);

function stdout(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function fixture(t, { checkpointed = false } = {}) {
  const directory = mkdtempSync("/tmp/opencode/ws-issue-cli-");
  let daemon;
  let closeHttps;
  t.after(async () => {
    try {
      try {
        await closeHttps?.();
      } finally {
        if (daemon?.listening) {
          daemon.stopWorkers();
          await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const checkout = join(directory, "authority");
  const store = checkpointed ? join(checkout, "data") : join(directory, "store");
  const env = {
    PATH: process.env.PATH, HOME: directory, WAYSTATION_MODE: "local", WAYSTATION_STORE: store,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  function run(executable, args, cwd = directory) {
    const result = spawnSync(executable, args, { cwd, env, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }

  const admin = (args, cwd) => run(process.execPath, [cli, ...args], cwd);
  function interruptRename(...options) {
    const marker = "project-rename-after-first-write";
    const result = spawnSync(process.execPath, [cli, "rename-project", "alpha", "ap", ...options], {
      cwd: directory, env: { ...env, WAYSTATION_TEST_PAUSE_AT: marker }, encoding: "utf8",
      timeout: 2000, killSignal: "SIGKILL",
    });
    assert.equal(result.error?.code, "ETIMEDOUT", result.stderr);
    assert.match(result.stderr, new RegExp(`WAYSTATION_TEST_PAUSED ${marker}\\b`));
  }
  const checkoutGit = (...args) => stdout(run("git", ["-C", checkout, ...args]));
  if (checkpointed) {
    mkdirSync(checkout);
    checkoutGit("init", "-q");
    checkoutGit("config", "user.name", "Waystation Rename Test");
    checkoutGit("config", "user.email", "rename-test@example.invalid");
  }
  function checkpoint() {
    stdout(run(process.execPath, [backup, "checkpoint"], checkout));
    return checkoutGit("show", "HEAD:data/issued-ids.md");
  }
  function makeRepo(project) {
    const repo = join(directory, project);
    stdout(run("git", ["init", "-q", repo]));
    stdout(run("git", ["-C", repo, "remote", "add", "origin", `git@github.com:fixture/${project}.git`]));
    return repo;
  }
  stdout(admin(["init"]));
  stdout(admin(["register", "alpha", makeRepo("alpha")]));
  stdout(admin(["register", "beta", makeRepo("beta")]));
  const alpha = join(directory, "alpha", "src", "nested");
  mkdirSync(alpha, { recursive: true });
  const issue = (operation, request) => withStoreLock(store, () => runIssueOperationLocked(store, operation, request));
  const create = (name, fields) => issue("create", { project: "alpha", type: "task", name, ...fields });
  async function serve(options = {}) {
    const socket = join(directory, "service.sock");
    daemon = await startService({ store, socket, ...options });
    const https = await startHttpsFixture(t, directory, { socket });
    closeHttps = https.close;
    return https;
  }
  return { directory, store, env, alpha, admin, makeRepo, checkpoint, interruptRename, issue, create, serve };
}

async function endpoint(authority, client, options) {
  const { url, ca, caFile, close } = await authority.serve(options);
  const { WAYSTATION_MODE: _local, ...env } = client.env;
  const list = (flags, cwd = client.alpha) => exec(process.execPath, [cli, "issue", "list", ...flags], {
    cwd, env: { ...env, WAYSTATION_URL: url, NODE_EXTRA_CA_CERTS: caFile }, timeout: 10000,
  });
  async function work(project) {
    const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", `
      import plugin from ${JSON.stringify(plugin)};
      let work;
      await plugin.setup({
        options: { project: process.argv[1] },
        rpc: { async register() {} },
        session: { async hook() {} },
        tool: { async transform(register) {
          register({ add(tool) { if (tool.name === "waystation_work") work = tool; } });
        } },
      });
      const { content } = await work.execute({}, {});
      process.stdout.write(content);
    `, "--", project], {
      cwd: client.directory, env: { ...env, WAYSTATION_URL: url, NODE_EXTRA_CA_CERTS: caFile }, timeout: 10000,
    });
    return stdout;
  }
  return { list, work, close, url, ca };
}

function postIssue({ url, ca }, operation, body) {
  return new Promise((done, fail) => {
    const req = httpsRequest(`${url}/v1/issue/${operation}`, {
      method: "POST", ca, headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(5000),
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => {
        try { done({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (error) { fail(error); }
      });
    });
    req.on("error", fail);
    req.end(JSON.stringify(body));
  });
}

function frontmatter(path) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(readFileSync(path, "utf8"));
  assert.ok(match, `Missing frontmatter in ${path}`);
  return parse(match[1]);
}

function storeImage(path, except) {
  return Object.fromEntries(readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    return child === except ? [] : [[entry.name, entry.isDirectory() ? storeImage(child, except) : readFileSync(child)]];
  }));
}

function fields({ id, priority, status, name }) {
  return { id, priority, status, name };
}

function byId(a, b) {
  return a.id.localeCompare(b.id);
}

test("HTTPS issue list resolves checkout origin and applies the same filters in text and JSON", { timeout: 60000 }, async (t) => {
  const f = fixture(t);
  const client = fixture(t);
  const decoy = client.create("Local decoy that must never be returned", { priority: "P2" });
  const open = Array.from({ length: 21 }, (_, index) => f.create(`Ready to review ${index + 1}`, { priority: "P1" }));
  const blocked = f.create("Waiting on review", { priority: "P2", blocked_by: [open[0].id] });
  const claimed = f.create("Currently reviewing", { priority: "P2" });
  const inProgress = f.issue("claim-if-ready", { id: claimed.id, session: "reviewer" });
  const done = f.create("Review completed", { priority: "P2" });
  const closed = f.issue("patch", { id: done.id, revision: done.revision, changes: { status: "closed" } });
  const candidate = f.create("Moved to another project", { priority: "P2" });
  const { token } = f.issue("transfer-preview", { id: candidate.id, destination: "beta" });
  f.issue("transfer-confirm", { id: candidate.id, destination: "beta", token });
  const moved = f.issue("get", { id: candidate.id });
  const observation = f.create("Untriaged review idea", { status: "observation" });
  const { list, close } = await endpoint(f, client);

  const allRows = [...open, blocked, inProgress, closed, moved, observation];
  for (const [flags, expected] of [
    [[], [...open, blocked, inProgress]],
    [["--status", "in-progress"], [inProgress]],
    [["--status", "closed"], [closed]],
    [["--priority", "P2"], [blocked, inProgress]],
    [["--status", "open", "--priority", "P2"], [blocked]],
    [["--all"], [...open, blocked, inProgress, closed]],
    [["--all", "--status", "closed", "--priority", "P2"], [closed]],
    [["--project", "beta", "--priority", "P2"], [moved]],
  ]) {
    const text = (await list(flags)).stdout;
    assert.ok(!text.includes(decoy.name));
    const lines = text.split("\n");
    for (const row of expected) {
      assert.ok(lines.includes(`${row.id}\t${row.priority}\t${row.status}\t${row.name}`),
        `missing ${row.id} and its columns in ${text}`);
    }
    for (const row of allRows.filter((row) => !expected.includes(row))) {
      assert.ok(!lines.some((line) => line.startsWith(`${row.id}\t`)), `unexpected ${row.id} in ${text}`);
    }

    const json = JSON.parse((await list([...flags, "--json"])).stdout);
    assert.equal(json.project, flags.includes("beta") ? "beta" : "alpha");
    assert.deepEqual(json.issues.map(fields).sort(byId), expected.map(fields).sort(byId), flags.join(" "));
  }

  await close();
  await assert.rejects(list([]), (error) => error.code === 1 && error.stdout === "");
});

test("HTTPS issue list requires explicit project selection when origin detection fails or is ambiguous", async (t) => {
  const f = fixture(t);
  const row = f.create("Only list after explicit selection", { priority: "P2" });
  const { list } = await endpoint(f, f);
  const refusesDiscovery = (diagnostic) => (error) => {
    assert.equal(error.code, 1, error.stderr);
    assert.equal(error.stdout, "");
    assert.match(error.stderr, diagnostic);
    assert.match(error.stderr, /--project\b/);
    return true;
  };
  await assert.rejects(list(["--json"], f.directory), refusesDiscovery(/cannot detect/i));
  // Registration prevents duplicate origins. Simulate authority records with distinct checkouts but the same origin.
  const beta = join(f.store, "projects", "beta.md");
  writeFileSync(beta, readFileSync(beta, "utf8").replace(/^github_repo: .*$/m,
    readFileSync(join(f.store, "projects", "alpha.md"), "utf8").match(/^github_repo: .*$/m)[0]));
  await assert.rejects(list(["--json"]), refusesDiscovery(/ambiguous/i));
  const explicit = JSON.parse((await list(["--project", "alpha", "--json"])).stdout);
  assert.deepEqual(explicit.issues.map(fields), [fields(row)]);
});

test("project ID rename workflow lets registration choose a short ID and a separate display name", (t) => {
  const f = fixture(t);
  const name = "Alpha: Platform Team";
  stdout(f.admin(["register", "ap", f.makeRepo("named"), "--name", name]));
  const registered = frontmatter(join(f.store, "projects", "ap.md"));
  assert.equal(registered.slug, "ap");
  assert.equal(registered.name, name);
});

test("project ID rename preserves an implicit display name, migrates references, and keeps old links reserved", { timeout: 30000 }, async (t) => {
  const f = fixture(t, { checkpointed: true });
  const projects = join(f.store, "projects");
  const issues = join(f.store, "issues");
  const ledger = join(f.store, "issued-ids.md");
  const before = frontmatter(join(projects, "alpha.md"));
  assert.equal(before.slug, "alpha");
  assert.equal(before.name ?? before.slug, "alpha");

  // Seed one valid root so this test always exercises a nonnumeric base-36 suffix.
  const oldRoot = "alpha-a1b";
  const newRoot = "ap-a1b";
  const description = "Existing description.\n";
  const notes = "Existing notes.\n";
  const divider = "\n<!-- waystation:notes:00000000-0000-4000-8000-000000000001 -->\n";
  const seed = {
    id: oldRoot, project: "alpha", type: "task", name: "Original root", status: "open",
    priority: "P2", parent: null, blocked_by: [], claim: null, claim_generation: 0, body_divider: divider,
    description_bytes: Buffer.byteLength(description), notes_bytes: Buffer.byteLength(notes),
  };
  mkdirSync(issues);
  writeFileSync(join(issues, `${oldRoot}.md`), `---\n${JSON.stringify(seed)}\n---\n${description}${divider}${notes}`);
  writeFileSync(ledger, `# Issued IDs\n- ${oldRoot}\n`);

  const api = await endpoint(f, f, { applicationWrite: true });
  async function issue(operation, payload) {
    const response = await postIssue(api, operation, payload);
    assert.equal(response.status, 200, `${operation} ${JSON.stringify(payload)}: ${JSON.stringify(response.body)}`);
    return response.body;
  }
  const create = (project, input) => issue("create", {
    project, session: "ses_fixture_project_rename", type: "task", ...input,
  });
  const child = await create("alpha", { name: "Original child", parent: oldRoot, blocked_by: [oldRoot] });
  assert.equal(child.id, `${oldRoot}.1`);
  const dependent = await create("beta", { name: "External dependent", blocked_by: [child.id] });
  assert.equal(f.checkpoint(), readFileSync(ledger, "utf8"), "the pre-rename ledger must be in Git history");

  function rejectsCollision(args, id) {
    const result = f.admin(args);
    assert.equal(result.status, 1, `Unexpected result from ${args.join(" ")}:\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, new RegExp(`\\b${id}\\b`));
    assert.match(result.stderr, /already|reserved|unavailable|conflict|in use|taken/i);
  }
  rejectsCollision(["rename-project", "alpha", "beta"], "beta");
  assert.equal((await issue("get", { project: "alpha", id: child.id })).id, child.id);
  stdout(f.admin(["rename-project", "alpha", "ap"]));
  rejectsCollision(["register", "alpha", f.makeRepo("replacement")], "alpha");
  rejectsCollision(["rename-project", "beta", "alpha"], "alpha");

  assert.deepEqual(readdirSync(projects).sort(), ["ap.md", "beta.md"]);
  const after = frontmatter(join(projects, "ap.md"));
  assert.equal(after.slug, "ap");
  assert.equal(after.name, "alpha");
  assert.deepEqual(after.aliases, ["alpha"]);
  assert.equal(after.common_dir, before.common_dir);
  assert.equal(after.github_repo, before.github_repo);

  const newChild = `${newRoot}.1`;
  const ids = [newRoot, newChild, dependent.id].sort();
  assert.deepEqual(readdirSync(issues).sort(), ids.map((id) => `${id}.md`).sort());
  assert.deepEqual(readFileSync(ledger, "utf8").split("\n").filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2)).sort(), ids);
  const storedChild = frontmatter(join(issues, `${newChild}.md`));
  assert.equal(storedChild.project, "ap");
  assert.equal(storedChild.parent, newRoot);
  assert.deepEqual(storedChild.blocked_by, [newRoot]);
  assert.deepEqual(frontmatter(join(issues, `${dependent.id}.md`)).blocked_by, [newChild]);

  const canonical = await issue("get", { project: "ap", id: newRoot });
  assert.equal(canonical.id, newRoot);
  assert.equal(canonical.project, "ap");
  assert.equal(canonical.name, seed.name);
  assert.equal(canonical.description, description);
  assert.equal(canonical.notes, notes);
  assert.deepEqual(await issue("get", { project: "alpha", id: oldRoot }), canonical);
  const fromOldChildLink = await issue("get", { project: "ap", id: child.id });
  assert.equal(fromOldChildLink.id, newChild);
  assert.equal(fromOldChildLink.parent, newRoot);
  assert.equal((await postIssue(api, "get", { project: "beta", id: child.id })).status, 404);

  const canonicalList = JSON.parse((await api.list(["--project", "ap", "--json"])).stdout);
  assert.equal(canonicalList.project, "ap");
  assert.deepEqual(canonicalList.issues.map(({ id }) => id), [newRoot, newChild]);
  assert.deepEqual(JSON.parse((await api.list(["--project", "alpha", "--json"])).stdout), canonicalList);
  assert.deepEqual(JSON.parse((await api.list(["--json"])).stdout), canonicalList);
  const nextChild = await create("ap", { name: "Child created after rename", parent: newRoot });
  assert.equal(nextChild.id, `${newRoot}.2`);
});

test("430-R3 project ID rename recovery retains the incomplete journal and leaves records untouched", (t) => {
  const f = fixture(t);
  const source = f.create("Renamed blocker");
  const dependent = f.issue("create", {
    project: "beta", type: "task", name: "Dependent in another project", blocked_by: [source.id],
  });
  const dependentPath = `issues/${dependent.id}.md`;
  f.interruptRename();

  const journalPath = join(f.directory, ".store.waystation-journal");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const rewrite = journal.entries.find(({ path }) => path === dependentPath);
  assert.ok(rewrite?.before && rewrite?.after, "the valid journal contains an in-place dependent rewrite");
  journal.entries = journal.entries.filter(({ path }) => path !== dependentPath);
  const evidence = JSON.stringify(journal);
  writeFileSync(journalPath, evidence);
  const snapshot = () => {
    const paths = ["issued-ids.md", ...["issues", "projects"].flatMap((dir) =>
      readdirSync(join(f.store, dir)).sort().map((name) => `${dir}/${name}`))];
    return Object.fromEntries(paths.map((path) => [path, readFileSync(join(f.store, path))]));
  };
  const before = snapshot();

  // Administrative commands recover first, even if no repository update is needed.
  const result = f.admin(["refresh-repository", "ap"]);
  assert.equal(existsSync(journalPath), true, "failed recovery must not discard the operator's journal evidence");
  assert.equal(readFileSync(journalPath, "utf8"), evidence);
  assert.deepEqual(snapshot(), before, "an incomplete journal must not publish any further records");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /journal|rename|recovery|reference|blocker/i);
});

test("set-project-name changes only the project display name through either the ID or an alias", { timeout: 30000 }, async (t) => {
  const f = fixture(t);
  const issue = f.create("Keep this issue unchanged");
  stdout(f.admin(["rename-project", "alpha", "ap"]));
  const projectFile = join(f.store, "projects", "ap.md");
  const before = frontmatter(projectFile);
  assert.deepEqual(before.aliases, ["alpha"]);
  const otherRecords = storeImage(f.store, projectFile);
  const api = await endpoint(f, f);

  for (const [id, name] of [["ap", "Platform: Core"], ["alpha", 'Équipe "Core"']]) {
    stdout(f.admin(["set-project-name", id, name]));
    assert.deepEqual(frontmatter(projectFile), { ...before, name });
    assert.deepEqual(storeImage(f.store, projectFile), otherRecords, "all other files must remain byte-for-byte unchanged");
    const work = await api.work(id);
    assert.equal(work.split("\n")[0], `Project: ${name} (ap)`);
    assert.ok(work.includes(`ap${issue.id.slice("alpha".length)} ${issue.name}`), work);
  }
});

for (const recover of [false, true]) {
  test(`rename-project commits the project display name with the new ID${recover ? " after recovery" : ""}`, { timeout: 30000 }, async (t) => {
    const f = fixture(t);
    const name = "Platform: New Name";
    const original = f.create("Renamed blocker");
    const dependent = f.issue("create", {
      project: "beta", type: "task", name: "Depends on the renamed issue", blocked_by: [original.id],
    });
    const prior = frontmatter(join(f.store, "projects", "alpha.md"));
    const journal = join(f.directory, ".store.waystation-journal");
    if (recover) {
      f.interruptRename("--name", name);
      assert.equal(existsSync(journal), true, "the interrupted command must leave a recoverable transaction");
    } else {
      const before = storeImage(f.store);
      const collision = f.admin(["rename-project", "alpha", "beta", "--name", name]);
      assert.equal(collision.status, 1, "a name cannot be committed when the target ID is already registered");
      assert.deepEqual(storeImage(f.store), before);
      assert.equal(existsSync(journal), false);
      stdout(f.admin(["rename-project", "alpha", "ap", "--name", name]));
    }

    // Starting a reader takes the store lock and replays the interrupted transaction.
    const api = await endpoint(f, f);
    const work = await api.work("alpha");
    const renamed = `ap${original.id.slice("alpha".length)}`;
    assert.equal(work.split("\n")[0], `Project: ${name} (ap)`);
    assert.ok(work.includes(`${renamed} ${original.name}`), work);
    assert.equal(existsSync(journal), false, "the committed transaction must leave no journal");
    assert.deepEqual(readdirSync(join(f.store, "projects")).sort(), ["ap.md", "beta.md"]);
    assert.deepEqual(frontmatter(join(f.store, "projects", "ap.md")), { ...prior, slug: "ap", name, aliases: ["alpha"] });
    assert.deepEqual(readdirSync(join(f.store, "issues")).sort(), [`${renamed}.md`, `${dependent.id}.md`].sort());
    assert.deepEqual(frontmatter(join(f.store, "issues", `${dependent.id}.md`)).blocked_by, [renamed]);
    assert.deepEqual(readFileSync(join(f.store, "issued-ids.md"), "utf8").split("\n").filter((line) => line.startsWith("- ")).sort(),
      [`- ${renamed}`, `- ${dependent.id}`].sort());
  });
}

test("invalid project display names do not publish a name change or a partial rename", (t) => {
  const f = fixture(t);
  f.create("Keep the allocator ledger intact");
  stdout(f.admin(["rename-project", "alpha", "ap"]));
  const before = storeImage(f.store);
  const journal = join(f.directory, ".store.waystation-journal");
  for (const name of ["", "   ", "Two\nLines", "é".repeat(129)]) {
    for (const args of [["set-project-name", "alpha", name], ["rename-project", "ap", "new", "--name", name]]) {
      const result = f.admin(args);
      assert.equal(result.status, 1, `${args[0]} accepted invalid display name ${JSON.stringify(name)}`);
      assert.match(result.stderr, /display name/i);
      assert.deepEqual(storeImage(f.store), before, `${args[0]} changed the dataset after rejecting a name`);
      assert.equal(existsSync(journal), false, `${args[0]} left a journal after rejecting invalid input`);
    }
  }
});
