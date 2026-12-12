import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gitSpec } from "../git-spec.mjs";
import { parseHostVersion, resolveHostBin } from "../host-bin.mjs";
import { hostClientEnv, startHostAuthority } from "./authority.mjs";
import { installPackedHostPlugin } from "./offline-package.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const host = resolveHostBin();
const extensions = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".json", ".md"]);
const call = (name, input) => `return await tools.${name}(${JSON.stringify(input)})`;

function stageFile(source, destination) {
  const stat = lstatSync(source);
  assert.ok(!stat.isSymbolicLink(), `symlink in public package: ${source}`);
  if (stat.isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const entry of readdirSync(source)) {
      assert.ok(!entry.startsWith(".") && entry !== "node_modules", `unsafe package entry: ${entry}`);
      stageFile(join(source, entry), join(destination, entry));
    }
  } else {
    assert.ok(stat.isFile() && extensions.has(extname(source)), `unsafe package file: ${source}`);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
}

function stagePackage(stage) {
  const path = join(root, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(manifest.name && Array.isArray(manifest.files) && manifest.files.length);
  for (const entry of manifest.files) {
    const parts = entry.split("/");
    assert.ok(!isAbsolute(entry) && ["src", "bin", "dist"].includes(parts[0]) &&
      parts.every((part) => part && !part.startsWith(".") && !/[*?{}[\]!]/.test(part)), `unsafe package entry: ${entry}`);
    let source = root;
    for (const part of parts) {
      source = join(source, part);
      assert.ok(!lstatSync(source).isSymbolicLink(), `symlink in package path: ${source}`);
    }
    stageFile(source, join(stage, entry));
  }
  copyFileSync(path, join(stage, "package.json"));
  return manifest;
}

function command(executable, args, cwd, env, input) {
  const result = spawnSync(executable, args, { cwd, env: { ...env, PWD: cwd }, input, encoding: "utf8", timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function runSession(session, cwd, env) {
  return new Promise((ok, fail) => {
    const child = spawn(host, ["run", "--standalone", "--session", session, "-m", "host-test/mock", "Execute the requested test action."], {
      cwd, env: { ...env, PWD: cwd }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.once("error", fail);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) fail(new Error(`host run failed (${code ?? signal}):\n${output}`));
      else ok();
    });
  });
}

export async function runIssueLifecycle(t, options = {}) {
  const { target = "installed", source = "pack", tag } = options;
  const dir = mkdtempSync("/tmp/opencode/waystation-issue-host-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["project", "other", "stage", "home", "config", "cache", "data", "state"]) mkdirSync(join(dir, name));
  const project = join(dir, "project");
  const other = join(dir, "other");
  const stage = join(dir, "stage");
  const env = {
    HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, WAYSTATION_STORE: join(dir, "store"),
    npm_config_userconfig: join(dir, "empty-npmrc"), npm_config_globalconfig: join(dir, "empty-global-npmrc"),
    npm_config_cache: join(dir, "npm-cache"), npm_config_ignore_scripts: "true",
    HOST_TEST_TOOLS: join(dir, "tools.json"), HOST_TEST_CONTEXT: join(dir, "contexts.jsonl"),
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
  };
  const manifest = stagePackage(stage);
  let installedName = manifest.name;
  if (source === "git") {
    const npmEnv = { ...env, HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "" };
    const hostVersion = parseHostVersion(command(host, ["--version"], project, env));
    const spec = gitSpec(tag);
    assert.ok(spec, `git tag ${tag ?? "(default)"} is not present in the checkout`);
    installedName = spec.name;
    writeFileSync(join(project, "package.json"), JSON.stringify({
      private: true, type: "module", overrides: { "@opencode/plugin": hostVersion },
    }));
    command("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", spec.spec], project, npmEnv);
  } else {
    writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
    installPackedHostPlugin({ directory: dir, project, stage, name: manifest.name, env });
  }
  command("git", ["init", "-q", project], project, env);
  command("git", ["init", "-q", other], other, env);
  command("git", ["remote", "add", "origin", "https://github.com/fixture/alpha.git"], project, env);
  command("git", ["remote", "add", "origin", "https://github.com/fixture/beta.git"], other, env);
  const admin = join(project, "node_modules", installedName, "bin", "waystation.mjs");
  command(process.execPath, [admin, "init"], project, env);
  command(process.execPath, [admin, "register", "alpha", project], project, env);
  command(process.execPath, [admin, "register", "beta", other], project, env);
  const authority = await startHostAuthority(t, { store: env.WAYSTATION_STORE, applicationWrite: true });

  // This separate copy is only a setup and inspection oracle, not a host call.
  const fixture = join(project, "fixture");
  mkdirSync(fixture);
  stagePackage(fixture);
  stageFile(join(root, "bin", "waystation-issue.mjs"), join(fixture, "bin", "waystation-issue.mjs"));
  const issueCli = join(fixture, "bin", "waystation-issue.mjs");
  const issue = (operation, input) => JSON.parse(command(process.execPath, [issueCli, operation], project, env, JSON.stringify(input)));

  mkdirSync(join(project, "observer"));
  copyFileSync(join(root, "tests", "host", "observer.js"), join(project, "observer", "index.js"));
  const pluginTarget = target === "checkout" ? root : join(project, "node_modules", installedName);
  const config = JSON.stringify({ plugins: [pluginTarget, join(project, "observer")] });
  for (const repo of [project, other]) writeFileSync(join(repo, "opencode.json"), config);
  let action;
  let sequence = 0;
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const loop = body.tools?.some((tool) => tool.function?.name === "execute");
      const returned = body.messages?.some((message) => message.role === "tool" && message.tool_call_id === action?.id);
      if (loop && action && !action.sent && !returned) {
        action.sent = true;
        const chunk = { id: "test", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{
          index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: action.id, type: "function", function: {
            name: "execute", arguments: JSON.stringify({ code: action.code }),
          } }] }, finish_reason: null,
        }] };
        const end = { id: "test", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`);
      } else {
        response.end('data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\ndata: {"id":"test","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      }
    });
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  t.after(() => new Promise((ok) => server.close(ok)));
  env.HOST_TEST_MODEL_URL = `http://127.0.0.1:${server.address().port}/v1`;
  const clientEnv = hostClientEnv(env, authority);
  const api = (operation, ...args) => JSON.parse(command(host, ["api", "--standalone", operation, ...args], project, clientEnv));
  const createSession = (title) => api("session.create", "--data", JSON.stringify({ title, location: { directory: project } })).data;
  const a = createSession("issue fixture A");
  const b = createSession("issue fixture B");
  const betaSession = api("session.create", "--data", JSON.stringify({
    title: "issue fixture beta", location: { directory: other },
  })).data;
  assert.ok(a.id && b.id && a.id !== b.id);
  assert.ok(betaSession.id && betaSession.id !== a.id && betaSession.id !== b.id);
  assert.equal(a.location.directory, project);
  assert.equal(b.location.directory, project);
  assert.equal(betaSession.location.directory, other);

  async function act(session, name, input) {
    action = { id: `call_issue_${++sequence}`, code: call(name, input), sent: false };
    await runSession(session.id, project, clientEnv);
    assert.ok(action.sent, "host did not send its agent loop to the loopback model");
    const message = requests.flatMap((request) => request.messages ?? []).find((item) => item.role === "tool" && item.tool_call_id === action.id);
    assert.ok(message, `model never received host result for ${action.id}`);
    return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  }

  // The execute tool may serialize the native tool's content more than once.
  function result(text) {
    let value = text;
    for (let depth = 0; depth < 5; depth++) {
      if (typeof value === "string") {
        try { value = JSON.parse(value); continue; } catch { break; }
      }
      if (value && typeof value === "object" && typeof value.content === "string") {
        value = value.content;
        continue;
      }
      break;
    }
    assert.ok(value && typeof value === "object" && !Array.isArray(value), `expected structured native tool result: ${text}`);
    return value;
  }

  const blocker = issue("create", { project: "alpha", type: "task", name: "Fixture blocker" });
  const blocked = issue("create", { project: "alpha", type: "task", name: "Needle blocked work", blocked_by: [blocker.id] });
  const closedOpen = issue("create", { project: "alpha", type: "task", name: "Needle closed work" });
  const closed = issue("patch", { id: closedOpen.id, revision: closedOpen.revision, changes: { status: "closed" } });
  const foreign = issue("create", { project: "beta", type: "task", name: "Needle other project" });

  const help = await act(a, "waystation_help", {});
  for (const topic of ["issues", "knowledge", "review", "admin"]) {
    assert.match(help, new RegExp(`\\b${topic}\\b`, "i"), `help must advertise the ${topic} topic`);
  }
  const fallback = await act(a, "waystation_help", { topic: "constructor" });
  let fallbackText = fallback;
  for (let depth = 0; depth < 5; depth++) {
    if (typeof fallbackText === "string") {
      try { fallbackText = JSON.parse(fallbackText); continue; } catch { break; }
    }
    if (fallbackText && typeof fallbackText === "object" && "content" in fallbackText) {
      assert.equal(typeof fallbackText.content, "string", "unknown help content must be textual");
      fallbackText = fallbackText.content;
      continue;
    }
    break;
  }
  assert.equal(typeof fallbackText, "string", "unknown help must return a textual fallback");
  assert.doesNotMatch(fallbackText, /\[object (?:Object|Function)\]/i);
  for (const topic of ["issues", "knowledge", "review", "admin"]) {
    assert.match(fallbackText, new RegExp(`\\b${topic}\\b`, "i"), `unknown help must list ${topic}`);
  }

  const betaCreated = result(await act(betaSession, "waystation_issue_create", { type: "task", name: "Host beta issue" }));
  assert.equal(betaCreated.project, "beta", "create uses host session location, not the alpha launch directory");
  assert.equal(issue("get", { id: betaCreated.id }).project, "beta");
  const created = result(await act(a, "waystation_issue_create", { type: "task", name: "Lifecycle parent", project: "aLpHa" }));
  assert.equal(created.project, "alpha");
  assert.equal(created.name, "Lifecycle parent");
  assert.equal(issue("get", { id: created.id }).revision, created.revision);
  const child = result(await act(a, "waystation_issue_create", { type: "task", name: "Lifecycle child", parent: created.id }));
  assert.equal(child.parent, created.id);
  assert.equal(child.project, "alpha");

  const tools = JSON.parse(readFileSync(env.HOST_TEST_TOOLS, "utf8"));
  for (const name of ["create", "find", "claim", "release", "takeover", "transfer_preview", "transfer_confirm"]) {
    const entry = tools.find((tool) => tool.id === `waystation_issue_${name}`);
    assert.ok(entry?.hasInput && entry.description?.trim(), `waystation_issue_${name} must be a described typed native tool`);
  }

  const work = await act(a, "waystation_work", {});
  assert.ok(!work.includes(blocked.id) && !work.includes(closed.id), "blocked and closed records are absent from the work list");
  const all = result(await act(a, "waystation_issue_find", {}));
  assert.ok(Array.isArray(all.issues), "find without a query returns an issues array");
  for (const id of [blocker.id, blocked.id, closed.id]) {
    assert.ok(all.issues.some((item) => item.id === id), `unfiltered find must include active project issue ${id}`);
  }
  assert.ok(!all.issues.some((item) => item.id === foreign.id), "unfiltered find must not leak another project's issues");
  assert.ok(!all.issues.some((item) => item.id === betaCreated.id), "alpha find must exclude the issue created in the beta host session");
  const found = result(await act(a, "waystation_issue_find", { query: "nEeDlE" }));
  assert.ok(Array.isArray(found.issues), "find returns an issues array");
  assert.ok(found.issues.some((item) => item.id === blocked.id));
  assert.ok(found.issues.some((item) => item.id === closed.id));
  assert.ok(!found.issues.some((item) => item.id === foreign.id), "default find stays in the active project");
  const explicit = result(await act(a, "waystation_issue_find", { query: foreign.id.toUpperCase(), project: "BeTa" }));
  assert.ok(explicit.issues.some((item) => item.id === foreign.id), "explicit registered-project ID search includes foreign records");

  const snapshot = () => ({
    ledger: readFileSync(join(env.WAYSTATION_STORE, "issued-ids.md"), "utf8"),
    issues: Object.fromEntries(readdirSync(join(env.WAYSTATION_STORE, "issues")).sort().map((name) =>
      [name, readFileSync(join(env.WAYSTATION_STORE, "issues", name), "utf8")])),
  });
  const beforeSpoof = snapshot();
  const spoof = await act(a, "waystation_issue_create", { type: "task", name: "Spoofed project", project: "beta" });
  assert.match(spoof, /invalid|additional|unexpected|not allowed|unknown|error|fail/i);
  assert.deepEqual(snapshot(), beforeSpoof, "a rejected project spoof must not allocate or write an issue");
  const outsideClaim = await act(a, "waystation_issue_claim", { id: foreign.id });
  assert.match(outsideClaim, /scope|project|outside|error|fail/i);
  assert.deepEqual(snapshot(), beforeSpoof, "a cross-project claim must not mutate either project");

  const claimed = result(await act(a, "waystation_issue_claim", { id: created.id }));
  assert.equal(claimed.claim?.session, a.id, "claim owner must be the actual host session");
  assert.ok(claimed.claim.epoch && Number.isSafeInteger(claimed.claim.generation));
  assert.equal(issue("get", { id: created.id }).claim.session, a.id);
  const token = { epoch: claimed.claim.epoch, generation: claimed.claim.generation };
  const beforeImpersonation = snapshot();
  const impersonation = await act(b, "waystation_issue_release", { id: created.id, ...token, session: a.id });
  assert.match(impersonation, /invalid|additional|unexpected|not allowed|unknown|error|fail/i);
  assert.deepEqual(snapshot(), beforeImpersonation, "supplying another session must not release its claim");
  const unauthorized = await act(b, "waystation_issue_release", { id: created.id, ...token });
  assert.match(unauthorized, /claim|owner|session|conflict|denied|error|fail/i);
  assert.deepEqual(snapshot(), beforeImpersonation, "another session cannot release the claim with its token");
  const taken = result(await act(b, "waystation_issue_takeover", { id: created.id, previousSession: a.id, ...token }));
  assert.equal(taken.claim?.session, b.id, "takeover must attribute the new claim to session B");
  assert.ok(taken.claim.generation > claimed.claim.generation);
  const beforeStale = snapshot();
  const stale = await act(a, "waystation_issue_release", { id: created.id, ...token });
  assert.match(stale, /claim|session|stale|conflict|generation|error|fail/i);
  assert.deepEqual(snapshot(), beforeStale, "stale claim tokens cannot partially mutate the issue");
  const released = result(await act(b, "waystation_issue_release", {
    id: created.id, epoch: taken.claim.epoch, generation: taken.claim.generation,
  }));
  assert.equal(released.claim, null);
  assert.equal(issue("get", { id: created.id }).claim, null);

  const secondParent = result(await act(a, "waystation_issue_create", { type: "task", name: "Reparent target" }));
  const moved = result(await act(a, "waystation_issue_patch", {
    id: child.id, revision: child.revision, changes: { parent: secondParent.id },
  }));
  assert.equal(moved.parent, secondParent.id);
  assert.equal(issue("get", { id: child.id }).parent, secondParent.id);

  const beforePreview = snapshot();
  const preview = result(await act(a, "waystation_issue_transfer_preview", { id: secondParent.id, destination: "BeTa" }));
  assert.equal(preview.source, "alpha");
  assert.equal(preview.destination, "beta");
  assert.ok(preview.ids.includes(secondParent.id) && preview.ids.includes(child.id));
  assert.ok(typeof preview.token === "string" && preview.token);
  assert.deepEqual(snapshot(), beforePreview, "preview must not mutate any issue");
  const badConfirm = await act(a, "waystation_issue_transfer_confirm", {
    id: secondParent.id, destination: "BeTa", token: `${preview.token}-invalid`,
  });
  assert.match(badConfirm, /token|preview|invalid|stale|conflict|error|fail/i);
  assert.deepEqual(snapshot(), beforePreview, "failed confirmation must not partially transfer the subtree");
  const transferred = result(await act(a, "waystation_issue_transfer_confirm", {
    id: secondParent.id, destination: "BeTa", token: preview.token,
  }));
  assert.equal(transferred.source, "alpha");
  assert.equal(transferred.destination, "beta");
  assert.ok(transferred.ids.includes(secondParent.id) && transferred.ids.includes(child.id));
  assert.equal(issue("get", { id: secondParent.id }).project, "beta");
  const transferredChild = issue("get", { id: child.id });
  assert.equal(transferredChild.project, "beta");
  assert.equal(transferredChild.parent, secondParent.id);
  const scoped = await act(a, "waystation_issue_get", { id: child.id });
  assert.match(scoped, /scope|project|outside|error|fail/i, "transferred issue no longer belongs to the active project");
  assert.equal(api("session.get", "--param", `sessionID=${a.id}`).data.id, a.id);
  assert.equal(api("session.get", "--param", `sessionID=${b.id}`).data.id, b.id);
}
