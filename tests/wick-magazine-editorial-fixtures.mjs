import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runIssueOperationLocked } from "../src/issue-store.mjs";
import { assignKnowledgeWorkerLocked, runKnowledgeOperationLocked } from "../src/knowledge-store.mjs";
import { withStoreLock } from "../src/store-init.mjs";
import { magazineScope, portfolio, privateSentinel } from "./herdr-wick-magazine-fixtures.mjs";

const admin = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));
export const inputCap = 32 * 1024;
export const approvedProvider = Object.freeze({
  endpoint: "https://inference.fixture.invalid/v1",
  model: "openai/gpt-6.2-sol#medium",
  revision: "fixture-provider-configuration-1",
});
export const knowledgeSecret = "FIXTURE-CREDENTIAL-73";
export const guide = "workshop/repair-sequence.md";
export const unreviewed = "workshop/unsafe-shortcut.md";
const omittedReviewed = "workshop/other-reviewed.md";
export const charge = Object.freeze({ cost: 0.125, tokens: { input: 20, output: 9 } });

export function editorialPortfolio(t, { includeOutside = true } = {}) {
  const dir = mkdtempSync("/tmp/opencode/ws-wick-editorial-");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false, "editorial fixture removed");
  });
  const store = join(dir, "store");
  const dashboardDirectory = join(dir, "neutral");
  mkdirSync(dashboardDirectory);
  const profile = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: dir,
    XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    WAYSTATION_MODE: "local", WAYSTATION_STORE: store,
  };
  const run = (program, ...args) => execFileSync(program, args, {
    cwd: dir, env: profile, encoding: "utf8", timeout: 10_000,
  }).trim();
  const manage = (...args) => run(process.execPath, admin, ...args);
  const checkout = (project) => join(dir, project);
  const git = (project, ...args) => run("git", "-C", checkout(project), ...args);
  function write(project, path, text) {
    const file = join(checkout(project), path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  manage("init");
  for (const project of [...magazineScope.projects, ...(includeOutside ? ["outside"] : [])]) {
    run("git", "init", "-q", checkout(project));
    git(project, "remote", "add", "origin", `https://github.com/fixture/${project}.git`);
    git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "-q", "--allow-empty", "-m", "Fixture baseline");
    manage("register", project, checkout(project));
  }
  write("alpha", portfolio.alpha.path, `${portfolio.alpha.excerpt}${"\n".repeat(110)}original tail\n`);
  write("beta", portfolio.beta.path, `${portfolio.beta.excerpt}\n`);
  if (includeOutside) write("outside", portfolio.alpha.path, `${privateSentinel}\n`);

  const knowledge = (operation, input, sessionID = "fixture") =>
    withStoreLock(store, () => runKnowledgeOperationLocked(store, operation, input, { sessionID }));
  const issue = (operation, input) => withStoreLock(store, () => runIssueOperationLocked(store, operation, input));
  const assign = (proposal, role, session) => withStoreLock(store,
    () => assignKnowledgeWorkerLocked(store, { proposal, role }, session));
  function review(project, path, content) {
    const curator = "host:fixture:ses_curator_fixture";
    const reviewer = "host:fixture:ses_reviewer_fixture";
    const { id } = knowledge("import", { project, data: `Source material for ${path}` });
    const draft = assign(id, "curator", curator);
    knowledge("proposal-edit", { proposal: id, generation: draft.generation, revision: draft.revision,
      changes: [{ operation: "add", scope: project, path, content }] }, curator);
    const verdict = assign(id, "reviewer", reviewer);
    knowledge("accept", { proposal: id, generation: verdict.generation, revision: verdict.revision }, reviewer);
    const item = knowledge("get", { scope: project, path });
    assert.match(item.reviewDigest, /^[a-f0-9]{64}$/);
    return item;
  }
  const repairContent = `${portfolio.dormant.excerpt}\napi_key: ${knowledgeSecret}`;
  const firstReview = review("dormant", guide, repairContent);
  review("dormant", omittedReviewed, privateSentinel);
  if (includeOutside) review("outside", guide, privateSentinel);
  knowledge("import", { project: "dormant", data: privateSentinel });
  knowledge("add", { scope: "dormant", path: unreviewed, content: privateSentinel });
  knowledge("add", { scope: "global", path: guide, content: privateSentinel });
  function revokeReview() {
    const item = knowledge("patch", { scope: "dormant", path: guide, revision: firstReview.revision,
      content: repairContent.replace(knowledgeSecret, "FIXTURE-REPLACEMENT-74") });
    assert.equal(item.reviewDigest, null);
  }
  function authorization(overrides = {}) {
    return {
      scope: structuredClone(magazineScope),
      provider: { ...approvedProvider },
      knowledge: [{ project: "dormant", path: guide }, { project: "dormant", path: unreviewed }],
      budget: { maxAssignments: 8, maxCost: 1, maxActiveMs: 40 * 60_000 },
      ...overrides,
    };
  }
  async function withProfile(action) {
    const keys = new Set([
      "HOME", "TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
      "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT", "WAYSTATION_STORE", "WAYSTATION_MODE",
      ...Object.keys(process.env).filter((key) => key.startsWith("GIT_") || key.startsWith("WAYSTATION_")),
    ]);
    const previous = [...keys].map((key) => [key, process.env[key]]);
    const apply = (key, value) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    try {
      for (const key of keys) apply(key, profile[key]);
      return await action();
    } finally {
      for (const [key, value] of previous) apply(key, value);
    }
  }
  return { dir, profile, store, dashboardDirectory, authorization, git, write, issue, review, revokeReview, omittedReviewed,
    withProfile, revokeProject: (project) => manage("rename-project", project, `${project}renamed`) };
}

export function recordingRunner(perform) {
  const turns = [];
  let active = false;
  const binding = randomUUID();
  const faults = [];
  return {
    turns, faults,
    async runner(turn) {
      if (active) {
        const error = new Error("assignments overlapped");
        faults.push(error);
        throw error;
      }
      active = true;
      turns.push(turn);
      try {
        await turn.onGuardBinding(binding);
        return { output: await perform(turn), usage: charge };
      } catch (error) {
        if (error instanceof assert.AssertionError) faults.push(error);
        throw error;
      } finally {
        active = false;
      }
    },
  };
}
