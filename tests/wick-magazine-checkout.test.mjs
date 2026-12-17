import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { investigateCheckout } from "../src/dashboard-investigation.mjs";

function fixture(t) {
  const scratch = mkdtempSync("/tmp/opencode/ws-magazine-checkout-");
  t.after(() => {
    rmSync(scratch, { recursive: true, force: true });
    assert.equal(existsSync(scratch), false);
  });
  const root = realpathSync(scratch);
  const profile = {
    HOME: root, TMPDIR: root, XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: root,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, ".gitconfig"), GIT_TERMINAL_PROMPT: "0",
  };
  function withProfile(action) {
    const keys = new Set([...Object.keys(profile), ...Object.keys(process.env).filter((key) => /^GIT_/i.test(key))]);
    const original = new Map([...keys].map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, profile);
    try { return action(); }
    finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
  const registrations = [];
  const store = join(root, "store");
  mkdirSync(store);
  function register(slug) {
    const directory = join(root, slug);
    mkdirSync(directory);
    const git = (...args) => withProfile(() => execFileSync("git", [
      "-C", directory, "-c", "core.hooksPath=/dev/null", ...args,
    ], { encoding: "utf8", timeout: 5_000 }));
    git("init", "-q");
    const github = `github.com/fixture/${slug}`;
    git("remote", "add", "origin", `https://${github}.git`);
    const checkout = { slug, github, common: join(directory, ".git") };
    registrations.push(checkout);
    return {
      directory, git,
      file: (path) => join(directory, path),
      commit(path) {
        git("add", "--", path);
        git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
          "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture baseline");
      },
      investigate(tool, params = {}, { privateStore = store, archiveRoots = [] } = {}) {
        return withProfile(() => investigateCheckout(privateStore, { checkout, archiveRoots, registrations }, {
          tool: `wick_dashboard_${tool}`, params: { project: slug, ...params },
        }));
      },
    };
  }
  return { root, register };
}

function excerpt(result) {
  assert.equal(typeof result.source?.excerpt, "string", JSON.stringify(result));
  return result.source.excerpt;
}

const incomplete = /\b(?:partial|incomplete|truncated|omitted)\b/i;

test("magazine checkout excludes ignored files and directories from discovery and direct reads", (t) => {
  const f = fixture(t).register("alpha");
  writeFileSync(f.file(".gitignore"), "draft.txt\nscratchpad/\n");
  mkdirSync(f.file("scratchpad"));
  writeFileSync(f.file("draft.txt"), "Matching fixture PRIVATE_DRAFT\n");
  writeFileSync(f.file("scratchpad/inside.txt"), "Matching fixture PRIVATE_INSIDE\n");
  writeFileSync(f.file("working.txt"), "Matching fixture eligible untracked content\n");
  assert.equal(f.git("check-ignore", "--", "draft.txt", "scratchpad/inside.txt"), "draft.txt\nscratchpad/inside.txt\n");

  const tree = excerpt(f.investigate("tree"));
  const search = excerpt(f.investigate("search", { query: "Matching fixture" }));
  assert.match(tree, /working\.txt/);
  assert.match(search, /working\.txt/);
  assert.doesNotMatch(`${tree}\n${search}`, /draft\.txt|scratchpad|inside\.txt|PRIVATE_/);
  assert.match(excerpt(f.investigate("read", { path: "working.txt" })), /eligible untracked content/);
  for (const path of ["draft.txt", "scratchpad/inside.txt"]) assert.deepEqual(f.investigate("read", { path }), {});
  assert.deepEqual(f.investigate("tree", { path: "scratchpad" }), {});
  assert.deepEqual(f.investigate("search", { path: "scratchpad", query: "Matching fixture" }), {});
});

for (const conditional of [false, true]) {
  test(`magazine checkout respects the account's ${conditional ? "checkout-specific" : "global"} Git excludes`, (t) => {
    const profile = fixture(t);
    const f = profile.register("alpha");
    const excluded = "account-draft.txt";
    const excludes = join(profile.root, "account-ignore");
    writeFileSync(excludes, `${excluded}\n`);
    if (conditional) {
      const include = join(profile.root, "checkout-gitconfig");
      f.git("config", "--file", include, "core.excludesFile", excludes);
      f.git("config", "--global", `includeIf.gitdir:${f.file(".git")}.path`, include);
      const other = profile.register("beta");
      writeFileSync(other.file(excluded), "Common query eligible in a different checkout\n");
      assert.match(excerpt(other.investigate("read", { path: excluded })), /eligible in a different checkout/);
    } else {
      f.git("config", "--global", "core.excludesFile", excludes);
    }
    writeFileSync(f.file(excluded), "Common query PRIVATE_ACCOUNT_DRAFT\n");
    writeFileSync(f.file("working.txt"), "Common query eligible local text\n");
    assert.equal(f.git("check-ignore", "--", excluded), `${excluded}\n`);

    const tree = excerpt(f.investigate("tree"));
    const search = excerpt(f.investigate("search", { query: "Common query" }));
    assert.match(tree, /working\.txt/);
    assert.match(search, /working\.txt/);
    assert.doesNotMatch(`${tree}\n${search}`, /account-draft\.txt|PRIVATE_ACCOUNT_DRAFT/);
    assert.match(excerpt(f.investigate("read", { path: "working.txt" })), /eligible local text/);
    assert.deepEqual(f.investigate("read", { path: excluded }), {});
  });
}

test("magazine checkout does not report an unresolved index conflict as a deletion", (t) => {
  const f = fixture(t).register("alpha");
  const path = "handoff.txt";
  writeFileSync(f.file(path), "Shared starting text\n");
  f.commit(path);
  const base = f.git("rev-parse", "HEAD").trim();
  const branch = f.git("symbolic-ref", "--short", "HEAD").trim();
  f.git("branch", "other-side");
  writeFileSync(f.file(path), "One side of the edit\n");
  f.commit(path);
  f.git("checkout", "-q", "other-side");
  writeFileSync(f.file(path), "Another side of the edit\n");
  f.commit(path);
  f.git("checkout", "-q", branch);
  // Populate conflicting stages without invoking a merge driver.
  f.git("read-tree", "-m", base, "HEAD", "other-side");
  const stages = f.git("ls-files", "--unmerged", "--", path).trim().split("\n");
  assert.deepEqual(stages.map((entry) => entry.match(/ ([123])\t/)?.[1]), ["1", "2", "3"]);
  assert.match(f.git("status", "--porcelain", "--", path), /^UU handoff\.txt$/m);
  assert.equal(readFileSync(f.file(path), "utf8"), "One side of the edit\n");

  for (const [tool, input] of [["git_status", {}], ["git_diff", { path }]]) {
    const preview = excerpt(f.investigate(tool, input));
    assert.doesNotMatch(preview, /\bD\s+handoff\.txt|\b(?:deletion|deleted)\b/i);
    assert.ok((preview.includes(path) && /\b(?:unmerged|conflict(?:ed)?|UU)\b/i.test(preview)) ||
      incomplete.test(preview), `${tool} did not identify the conflict or mark the preview incomplete: ${preview}`);
  }
});

test("magazine checkout distinguishes a sparse path from an ordinary deletion", (t) => {
  const f = fixture(t).register("alpha");
  const skipped = "excluded/skipped.txt";
  const removed = "visible/removed.txt";
  mkdirSync(f.file("excluded"));
  mkdirSync(f.file("visible"));
  writeFileSync(f.file(skipped), "Tracked but intentionally absent in the sparse checkout.\n");
  writeFileSync(f.file(removed), "Tracked file inside the sparse checkout.\n");
  f.commit(skipped);
  f.commit(removed);
  f.git("sparse-checkout", "set", "--cone", "visible");
  assert.equal(f.git("ls-files", "-t", "--", skipped, removed), `S ${skipped}\nH ${removed}\n`);
  assert.equal(existsSync(f.file(skipped)), false);
  assert.equal(f.git("status", "--porcelain"), "");

  const falseDeletion = /\b(?:D|deleted|deletion)\s+excluded\/skipped\.txt/i;
  for (const tool of ["git_status", "git_diff"]) assert.doesNotMatch(excerpt(f.investigate(tool)), falseDeletion);
  const selected = f.investigate("git_diff", { path: skipped });
  if (selected.source) assert.doesNotMatch(excerpt(selected), /\b(?:D|deleted|deletion)\b/i);
  else assert.deepEqual(selected, {});

  rmSync(f.file(removed), { force: true });
  assert.equal(f.git("diff", "--name-status"), `D\t${removed}\n`);
  for (const tool of ["git_status", "git_diff"]) {
    const preview = excerpt(f.investigate(tool));
    assert.doesNotMatch(preview, falseDeletion);
    assert.match(preview, /\b(?:D|deleted|deletion)\s+visible\/removed\.txt\b/i);
  }
});

test("magazine checkout reports an executable-bit change without a content edit", (t) => {
  const f = fixture(t).register("alpha");
  const path = "mode-only.txt";
  f.git("config", "core.filemode", "true");
  writeFileSync(f.file(path), "Unchanged text.\n", { mode: 0o644 });
  f.commit(path);
  chmodSync(f.file(path), 0o755);
  assert.match(f.git("diff", "--summary", "--", path), /mode change 100644 => 100755/);
  const status = excerpt(f.investigate("git_status"));
  const diff = excerpt(f.investigate("git_diff", { path }));
  assert.ok((status.includes(path) && /\b(?:M|modified|changed|executable)\b/.test(status)) ||
    incomplete.test(status), `status did not report the mode change: ${status}`);
  assert.ok(/100644.*100755|\b(?:executable|mode change|permissions? changed)\b/i.test(diff) ||
    incomplete.test(diff), `diff silently lost mode change: ${diff}`);
});

test("magazine checkout reports an edit beyond line 512 or marks the diff incomplete", (t) => {
  const f = fixture(t).register("alpha");
  const path = "long-report.txt";
  const prefix = "Unchanged report line\n".repeat(529);
  writeFileSync(f.file(path), `${prefix}Previous late-line value\n`);
  f.commit(path);
  writeFileSync(f.file(path), `${prefix}Updated late-line value\n`);
  assert.match(f.git("diff", "--", path), /^\+Updated late-line value$/m);
  const status = excerpt(f.investigate("git_status"));
  const diff = excerpt(f.investigate("git_diff", { path }));
  assert.ok((status.includes(path) && /\b(?:M|modified|changed)\b/.test(status)) ||
    incomplete.test(status), `status did not report the edit: ${status}`);
  assert.ok((diff.includes("Previous late-line value") && diff.includes("Updated late-line value")) ||
    incomplete.test(diff), `diff omitted the late edit without warning: ${diff}`);
});

test("magazine checkout rejects a root overlapping the private store or issue archive", (t) => {
  const profile = fixture(t);
  const allowed = profile.register("alpha");
  const overlapping = profile.register("beta");
  const privateRoot = overlapping.file("private");
  const path = "private/record.txt";
  mkdirSync(privateRoot);
  writeFileSync(overlapping.file(path), "Private record\n");
  overlapping.commit(path);
  writeFileSync(allowed.file("handoff.txt"), "Ordinary checkout handoff\n");
  allowed.commit("handoff.txt");

  for (const privateOptions of [{ privateStore: privateRoot }, { archiveRoots: [privateRoot] }]) {
    assert.match(excerpt(allowed.investigate("read", { path: "handoff.txt" }, privateOptions)), /Ordinary checkout handoff/);
    assert.match(excerpt(allowed.investigate("git_log", {}, privateOptions)), /Fixture baseline/);
    assert.deepEqual(overlapping.investigate("read", { path }, privateOptions), {});
    assert.deepEqual(overlapping.investigate("tree", { path: "private" }, privateOptions), {});
    assert.deepEqual(overlapping.investigate("search", { path: "private", query: "Private" }, privateOptions), {});
    assert.deepEqual(overlapping.investigate("git_log", {}, privateOptions), {});
  }
});
