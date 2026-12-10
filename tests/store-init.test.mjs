import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "waystation.mjs");
const cliExists = existsSync(cli);
const requiredMetadata = ["epoch", "issued-ids.md", "workers.md"];

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "waystation-init-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, "store");
  const repo = join(directory, "project");
  mkdirSync(join(directory, "cwd"));
  mkdirSync(repo);
  const git = spawnSync("git", ["init", "-q", repo], { cwd: directory, env: environment(store), encoding: "utf8" });
  assert.equal(git.status, 0, `fixture git init failed: ${git.error ?? git.stderr}`);
  return { store, repo };
}

function invoke(store, ...args) {
  return invokeWithEnv(store, {}, ...args);
}

function environment(store, overrides = {}) {
  const env = { ...process.env, WAYSTATION_STORE: store, ...overrides };
  if (!Object.hasOwn(overrides, "GIT_DIR")) delete env.GIT_DIR;
  if (!Object.hasOwn(overrides, "GIT_WORK_TREE")) delete env.GIT_WORK_TREE;
  if (!Object.hasOwn(overrides, "WAYSTATION_MODE")) delete env.WAYSTATION_MODE;
  if (!Object.hasOwn(overrides, "WAYSTATION_SOCKET")) delete env.WAYSTATION_SOCKET;
  if (!Object.hasOwn(overrides, "WAYSTATION_URL")) delete env.WAYSTATION_URL;
  return env;
}

function invokeWithEnv(store, overrides, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: join(dirname(store), "cwd"),
    env: environment(store, overrides),
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `CLI terminated by ${result.signal}`);
  assert.doesNotMatch(
    result.stderr,
    /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError/,
    `CLI failed before handling the command:\n${result.stderr}`,
  );
  return result;
}

function completed(child) {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  return new Promise((resolvePromise, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => resolvePromise({ status, signal, stdout, stderr }));
  });
}

async function bounded(promise, message) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(4000, undefined, { signal: controller.signal }).then(() => { throw new Error(message); }),
    ]);
  } finally {
    controller.abort();
  }
}

function snapshot(path) {
  if (!existsSync(path)) return null;
  return Object.fromEntries(readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const child = join(path, entry.name);
      assert.ok(entry.isFile() || entry.isDirectory(), `unexpected entry: ${child}`);
      return [entry.name, entry.isDirectory() ? snapshot(child) : readFileSync(child, "utf8")];
    }));
}

function success(result) {
  assert.equal(result.status, 0, `command failed:\n${result.stdout}\n${result.stderr}`);
}

function refused(result, reason) {
  assert.notEqual(result.status, 0, "unsafe command unexpectedly succeeded");
  assert.match(`${result.stdout}\n${result.stderr}`, reason, "expected actionable refusal");
}

test("explicit init creates the required control records in the configured store", (t) => {
  const { store } = fixture(t);
  assert.equal(existsSync(store), false);
  if (cliExists) success(invoke(store, "init"));
  assert.ok(existsSync(store), "init must create the configured store (CLI entry is absent or init did not create it)");
  for (const name of requiredMetadata) {
    assert.ok(existsSync(join(store, name)), `init must create ${name}`);
  }
  assert.ok(readFileSync(join(store, "epoch"), "utf8").trim(), "epoch must not be empty");
});

test("registration requires init, then records the first project", { skip: !cliExists && "CLI entry not implemented" }, (t) => {
  const { store, repo } = fixture(t);
  refused(invoke(store, "register", "alpha", repo), /init|initializ/i);
  assert.equal(existsSync(store), false, "registration must not implicitly initialize");
  success(invoke(store, "init"));
  success(invoke(store, "register", "alpha", repo));
  const registration = join(store, "projects", "alpha.md");
  assert.ok(existsSync(registration), "registration must persist a project record");
  assert.ok(readFileSync(registration, "utf8").includes(join(repo, ".git")), "registration must identify the Git common directory");
  for (const name of requiredMetadata) assert.ok(existsSync(join(store, name)));
});

test("service-mode registration refuses to mutate a writable local store", { skip: !cliExists && "CLI entry not implemented" }, (t) => {
  const control = fixture(t);
  const localEnv = { WAYSTATION_MODE: "local", WAYSTATION_SOCKET: undefined, TMPDIR: dirname(control.store) };
  success(invokeWithEnv(control.store, localEnv, "init"));
  success(invokeWithEnv(control.store, localEnv, "register", "alpha", control.repo));
  assert.ok(existsSync(join(control.store, "projects", "alpha.md")), "local control must persist a registration");

  const { store, repo } = fixture(t);
  const tmp = dirname(store);
  success(invokeWithEnv(store, { WAYSTATION_MODE: "local", WAYSTATION_SOCKET: undefined, TMPDIR: tmp }, "init"));
  const before = snapshot(store);
  const socket = join(tmp, "nonexistent.sock");
  assert.equal(existsSync(socket), false);
  const result = invokeWithEnv(store, {
    WAYSTATION_MODE: "service",
    WAYSTATION_SOCKET: socket,
    TMPDIR: tmp,
  }, "register", "alpha", repo);
  refused(result, /service[\s-]*mode/i);
  assert.deepEqual(snapshot(store), before, "service-mode registration must not mutate the local store");
  assert.equal(existsSync(join(store, "projects", "alpha.md")), false, "service-mode registration must not write a project record");
});

test("registration rejects hyphenated slugs and canonicalizes alphanumeric slugs", { skip: !cliExists && "CLI entry not implemented" }, (t) => {
  const { store, repo } = fixture(t);
  success(invoke(store, "init"));
  const before = snapshot(store);
  refused(invoke(store, "register", "Alpha-One", repo), /slug|invalid|alphanumeric/i);
  assert.deepEqual(snapshot(store), before, "invalid slug must not change the store");
  success(invoke(store, "register", "Game2", repo));
  const registration = join(store, "projects", "game2.md");
  assert.ok(existsSync(registration), "registration must use the lowercase slug");
  assert.ok(readFileSync(registration, "utf8").includes(join(repo, ".git")), "registration must identify the Git common directory");
  assert.equal(existsSync(join(store, "projects", "Game2.md")), false, "registration must not retain uppercase in the slug");
});

test("registration preserves a trailing space in a bare Git common directory", { skip: !cliExists && "CLI entry not implemented" }, (t) => {
  const { store } = fixture(t);
  const parent = dirname(store);
  // Both paths exist so trimming the Git output would silently bind the wrong repo.
  for (const name of ["repo", "repo "]) {
    const path = join(parent, name);
    const git = spawnSync("git", ["init", "--bare", "-q", path], {
      cwd: join(parent, "cwd"), env: environment(store), encoding: "utf8",
    });
    assert.equal(git.status, 0, `fixture bare git init failed: ${git.error ?? git.stderr}`);
  }
  success(invoke(store, "init"));
  success(invoke(store, "register", "alpha", join(parent, "repo ")));
  const record = readFileSync(join(store, "projects", "alpha.md"), "utf8");
  const common = /^common_dir: (.+)$/m.exec(record);
  assert.ok(common, "registration must contain the Git common directory");
  assert.equal(JSON.parse(common[1]), join(parent, "repo "), "registration must preserve the exact Git path");
});

test("registration holds the canonical sibling flock before mutating", { skip: !cliExists && "CLI entry not implemented", timeout: 10000 }, async (t) => {
  const { store, repo } = fixture(t);
  success(invoke(store, "init"));
  const cwd = join(dirname(store), "cwd");
  const lockPath = join(dirname(store), ".store.waystation.lock");
  const holder = spawn("flock", ["-x", lockPath, process.execPath, "-e",
    'process.stdout.write("locked\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'],
  { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const holderDone = completed(holder);
  let registration;
  try {
    await bounded(Promise.race([
      new Promise((resolvePromise) => holder.stdout.once("data", resolvePromise)),
      holderDone.then((result) => { throw new Error(`fixture lock holder exited early: ${result.stderr}`); }),
    ]), "fixture lock holder did not acquire the lock");
    const before = snapshot(store);
    registration = spawn(process.execPath, [cli, "register", "alpha", repo], {
      cwd, env: environment(store), stdio: ["ignore", "pipe", "pipe"],
    });
    let finished = false;
    const registrationDone = completed(registration).then((result) => { finished = true; return result; });
    await delay(400);
    assert.equal(finished, false, "registration must wait for the held store lock");
    assert.deepEqual(snapshot(store), before, "registration must not mutate while the lock is held");
    assert.equal(existsSync(join(cwd, "3")), false, "flock must not create a file named 3 in the working directory");
    holder.stdin.end();
    const holderResult = await bounded(holderDone, "fixture lock holder did not exit");
    assert.equal(holderResult.status, 0, holderResult.stderr);
    const result = await bounded(registrationDone, "registration did not finish after lock release");
    success(result);
    assert.ok(existsSync(join(store, "projects", "alpha.md")));
    assert.equal(existsSync(join(cwd, "3")), false, "registration must not leave a file named 3");
  } finally {
    holder.stdin.destroy();
    holder.kill();
    if (registration) registration.kill();
  }
});

test("registration rejects empty and environment-hijacked repository paths without mutation", { skip: !cliExists && "CLI entry not implemented" }, (t) => {
  const { store, repo } = fixture(t);
  const cwd = join(dirname(store), "cwd");
  const git = spawnSync("git", ["init", "-q", cwd], { cwd, env: environment(store), encoding: "utf8" });
  assert.equal(git.status, 0, `fixture git init failed: ${git.error ?? git.stderr}`);
  success(invoke(store, "init"));
  const before = snapshot(store);
  refused(invoke(store, "register", "alpha", ""), /repository|path|git|usage/i);
  assert.deepEqual(snapshot(store), before, "empty path must not register the working directory");
  const nonRepo = join(dirname(store), "not-a-repo");
  mkdirSync(nonRepo);
  refused(invokeWithEnv(store, { GIT_DIR: join(repo, ".git"), GIT_WORK_TREE: repo }, "register", "alpha", nonRepo), /repository|path|git/i);
  assert.deepEqual(snapshot(store), before, "Git environment must not redirect an explicit non-repository path");
});

test("re-init refuses to replace an existing store", { skip: !cliExists && "CLI entry not implemented" }, (t) => {
  const { store, repo } = fixture(t);
  success(invoke(store, "init"));
  success(invoke(store, "register", "alpha", repo));
  const before = snapshot(store);
  refused(invoke(store, "init"), /exist|already|initializ/i);
  assert.deepEqual(snapshot(store), before, "re-init must preserve all existing bytes");
});

for (const missing of requiredMetadata) {
  test(`missing ${missing} blocks registration without repairing the store`, { skip: !cliExists && "CLI entry not implemented" }, (t) => {
    const { store, repo } = fixture(t);
    success(invoke(store, "init"));
    success(invoke(store, "register", "alpha", repo));
    const secondRepo = `${repo}-second`;
    mkdirSync(secondRepo);
    const git = spawnSync("git", ["init", "-q", secondRepo], { cwd: dirname(store), env: environment(store), encoding: "utf8" });
    assert.equal(git.status, 0, `fixture git init failed: ${git.error ?? git.stderr}`);
    rmSync(join(store, missing));
    const before = snapshot(store);
    refused(invoke(store, "register", "beta", secondRepo), /missing|invalid|damag|corrupt|metadata/i);
    assert.deepEqual(snapshot(store), before, "a damaged store must remain unchanged");
  });
}
