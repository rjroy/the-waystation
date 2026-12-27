import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { archive, runEditor } from "../wick-daily/editor.mjs";
import { scratch } from "./fixtures/wick-daily/runtime.mjs";

const day = "2026-12-16";
const priorDay = "2026-12-15";
const assignment = "Fixture assignment: investigate, illustrate, and inspect one issue.";
const brief = "Fixture brief: editorial judgment comes before routine reporting.";
const evidence = "Fixture evidence: the sample project delivered a new reader.";
const issue = "<!doctype html><title>Fixture issue</title><p>Finished work.</p>";
const rawOutput = "PRIVATE_FIXTURE_SUBPROCESS_OUTPUT";

async function libraryFixture(t) {
  const { root } = await scratch(t);
  const library = join(root, "library");
  const archiveDir = join(library, "editions");
  const latest = join(library, "latest.html");
  const prior = join(archiveDir, `${priorDay}.html`);
  await mkdir(library, { mode: 0o700 });
  await mkdir(archiveDir, { mode: 0o700 });
  return { root, library, archiveDir, latest, prior };
}

test("an initialized empty archive has no prior edition and needs no seed", async (t) => {
  const { library, archiveDir } = await libraryFixture(t);
  assert.deepEqual(archive(library, day), { archiveDir, archiveFiles: [], latest: null });
  assert.deepEqual(await readdir(library), ["editions"]);
});

test("a private dated edition with a relative latest link is available for continuity", async (t) => {
  const { library, archiveDir, latest, prior } = await libraryFixture(t);
  await writeFile(prior, issue, { mode: 0o600 });
  await symlink(`editions/${priorDay}.html`, latest);
  assert.deepEqual(archive(library, day), { archiveDir, archiveFiles: [prior], latest: prior });
});

test("a valid same-day archive head is allowed only during check", async (t) => {
  const { library, archiveDir, latest, prior } = await libraryFixture(t);
  const today = join(archiveDir, `${day}.html`);
  await writeFile(prior, issue, { mode: 0o600 });
  await writeFile(today, issue, { mode: 0o600 });
  await symlink(`editions/${day}.html`, latest);

  assert.deepEqual(archive(library, day, { check: true }), {
    archiveDir, archiveFiles: [prior, today], latest: today,
  });
  assert.throws(() => archive(library, day), /edition date|already exists/i);
});

test("archive check still rejects a future head and a stale same-day latest link", async (t) => {
  const { library, archiveDir, latest } = await libraryFixture(t);
  await writeFile(join(archiveDir, `${day}.html`), issue, { mode: 0o600 });
  await symlink(`editions/${day}.html`, latest);
  assert.throws(() => archive(library, priorDay, { check: true }), /edition date|future/i);

  await writeFile(join(archiveDir, "2026-12-17.html"), issue, { mode: 0o600 });
  assert.throws(() => archive(library, day, { check: true }), /latest.*newest/i);
});

for (const [name, corrupt] of [
  ["a missing library", ({ root, library }) => rename(library, join(root, "missing"))],
  ["a missing editions directory", ({ root, archiveDir }) => rename(archiveDir, join(root, "missing"))],
  ["an editions directory symlink", async ({ root, archiveDir }) => {
    await rename(archiveDir, join(root, "outside"));
    await symlink("../outside", archiveDir);
  }],
  ["a dated edition without a latest link", ({ prior }) => writeFile(prior, issue, { mode: 0o600 })],
  ["a dangling latest link", ({ latest }) => symlink(`editions/${priorDay}.html`, latest)],
  ["a regular file at latest.html", ({ latest }) => writeFile(latest, issue, { mode: 0o600 })],
  ["a latest link that escapes editions", async ({ latest, root }) => {
    await writeFile(join(root, "outside.html"), issue, { mode: 0o600 });
    await symlink("../outside.html", latest);
  }],
  ["a latest link pointing to an edition symlink", async ({ latest, prior, root }) => {
    await writeFile(join(root, "outside.html"), issue, { mode: 0o600 });
    await symlink("../../outside.html", prior);
    await symlink(`editions/${priorDay}.html`, latest);
  }],
  ["an edition already published for today", async ({ latest, prior, archiveDir }) => {
    await writeFile(prior, issue, { mode: 0o600 });
    await writeFile(join(archiveDir, `${day}.html`), issue, { mode: 0o600 });
    await symlink(`editions/${priorDay}.html`, latest);
  }],
]) {
  test(`archive rejects ${name} instead of treating it as empty`, async (t) => {
    const f = await libraryFixture(t);
    await corrupt(f);
    assert.throws(() => archive(f.library, day));
  });
}

async function fixture(t) {
  const { root, env, library, archiveDir } = await libraryFixture(t);
  const stateDir = join(root, "state");
  const workspace = join(stateDir, "workspace", day);
  const reservation = join(stateDir, `${day}.attempt`);
  const candidate = join(workspace, "issue.html");
  const draft = join(workspace, "draft.html");
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(draft, "Saved draft");

  const calls = { gather: 0, agent: [], publish: [] };
  const options = {
    stateDir, day, library,
    // Default to a boot at the grace so unrelated tests never wait.
    getBootAgeMs: () => 600_000,
    async waitForBootGrace() {},
    async gatherInputs() {
      calls.gather += 1;
      return { assignment, brief, evidence, ...archive(library, day) };
    },
    async invokeAgent(request) {
      calls.agent.push(request);
      return { code: 0, signal: null, finalReport: "READY\n", stdout: rawOutput, stderr: "" };
    },
    async publish(request) {
      calls.publish.push(request);
    },
  };
  return { options, calls, root, env, archiveDir, workspace, reservation, candidate, draft };
}

test("a recent boot waits only the remaining grace before reserving or starting the agent", async (t) => {
  const f = await fixture(t);
  const waits = [];
  const options = {
    ...f.options,
    // 45 seconds after boot: only the remaining 555 seconds of the
    // 10-minute (600_000ms) boot-age grace may be waited, exactly once.
    getBootAgeMs: () => 45_000,
    async waitForBootGrace(remainingMs) {
      waits.push(remainingMs);
      // Neither the date nor the agent may start before the wait completes.
      await assert.rejects(lstat(f.reservation), { code: "ENOENT" });
      assert.deepEqual(f.calls.agent, []);
      assert.deepEqual(f.calls.publish, []);
    },
    async invokeAgent(request) {
      assert.deepEqual(waits, [555_000]);
      await readFile(f.reservation);
      await writeFile(f.candidate, issue);
      return f.options.invokeAgent(request);
    },
  };

  assert.equal((await runEditor(options)).status, "ready");
  assert.deepEqual(waits, [555_000]);
  assert.equal(f.calls.gather, 1);
  assert.equal(f.calls.agent.length, 1);
  assert.deepEqual(f.calls.publish, [{ candidate: f.candidate, library: f.options.library, day }]);

  // A started editorial attempt is never retried, and the retry guard
  // short-circuits before any further boot-grace wait.
  assert.equal((await runEditor(options)).status, "already_attempted");
  assert.deepEqual(waits, [555_000]);
  assert.equal(f.calls.agent.length, 1);
});

for (const bootAgeMs of [600_000, 3_600_000]) {
  test(`a boot at or older than the grace (${bootAgeMs}ms) proceeds without waiting`, async (t) => {
    const f = await fixture(t);
    const waits = [];
    const result = await runEditor({
      ...f.options,
      getBootAgeMs: () => bootAgeMs,
      async waitForBootGrace(remainingMs) { waits.push(remainingMs); },
      async invokeAgent(request) {
        await writeFile(f.candidate, issue);
        return f.options.invokeAgent(request);
      },
    });

    assert.equal(result.status, "ready");
    assert.deepEqual(waits, []);
    assert.equal(f.calls.agent.length, 1);
    assert.deepEqual(f.calls.publish, [{ candidate: f.candidate, library: f.options.library, day }]);
  });
}

test("check mode gathers preflight inputs without waiting for the boot grace or reserving a date", async (t) => {
  const f = await fixture(t);
  const waits = [];
  const result = await runEditor({
    ...f.options,
    check: true,
    // Even on a very recent boot, --check must not wait.
    getBootAgeMs: () => 1_000,
    async waitForBootGrace(remainingMs) { waits.push(remainingMs); },
  });

  assert.equal(result.status, "checked");
  assert.deepEqual(waits, []);
  assert.equal(f.calls.gather, 1);
  await assert.rejects(lstat(f.reservation), { code: "ENOENT" });
  assert.deepEqual(f.calls.agent, []);
  assert.deepEqual(f.calls.publish, []);
});

test("starts one bounded first-issue assignment and hands off issue.html after normal exit", async (t) => {
  const f = await fixture(t);
  let finalFileAtPublish;
  const result = await runEditor({
    ...f.options,
    async invokeAgent(request) {
      const exit = await f.options.invokeAgent(request);
      assert.equal(await readFile(f.draft, "utf8"), "Saved draft");
      await writeFile(f.candidate, issue);
      assert.deepEqual(f.calls.publish, []);
      return exit;
    },
    async publish(request) {
      await f.options.publish(request);
      finalFileAtPublish = await readFile(request.candidate, "utf8");
    },
  });

  assert.equal(result.status, "ready");
  assert.equal(result.workspace, f.workspace);
  assert.equal(result.candidatePath, f.candidate);
  await readFile(f.reservation);
  assert.equal(f.calls.gather, 1);
  assert.equal(f.calls.agent.length, 1);
  assert.deepEqual(f.calls.publish, [{ candidate: f.candidate, library: f.options.library, day }]);
  assert.equal(finalFileAtPublish, issue);

  const { prompt, workspace, timeoutMs, archiveFiles } = f.calls.agent[0];
  assert.equal(workspace, f.workspace);
  assert.deepEqual(archiveFiles, []);
  for (const part of [assignment, brief, evidence, f.archiveDir, day, "issue.html"]) {
    assert.ok(prompt.includes(part), `assignment is missing ${part}`);
  }
  assert.doesNotMatch(prompt, /Start with null|Start with undefined/i);
  assert.match(prompt, /ChatGPT/i);
  assert.match(prompt, /no (?:paid|API)|subscription only/i);
  assert.match(prompt, /(?:at most|maximum|up to|no more than|cap(?:ped)?(?: at)?)\s+(?:four|4)\b[^\n]*illustrat/i);
  const runScope = prompt.slice(0, prompt.indexOf(brief)).replace(/\s+/g, " ");
  assert.match(runScope, /(?:launcher|host|preflight).{0,100}verifi(?:ed|cation).{0,100}registry/i);
  assert.match(runScope, /approved.{0,60}checkout.{0,60}windows|approved.{0,60}windows.{0,60}checkout/i);
  assert.match(prompt, /final (?:response|report|message)\b[\s\S]{0,150}\bREADY\b|\bREADY\b[\s\S]{0,150}\bfinal (?:response|report|message)\b/);
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs < 70 * 60_000);
});

test("an existing day reservation prevents a new assignment or publication", async (t) => {
  const f = await fixture(t);
  await writeFile(f.reservation, "Existing reservation");
  await writeFile(f.candidate, issue);
  const waits = [];

  const result = await runEditor({
    ...f.options,
    // Even on a very recent boot, an already-reserved date must not wait.
    getBootAgeMs: () => 1_000,
    async waitForBootGrace(remainingMs) { waits.push(remainingMs); },
  });

  assert.equal(result.status, "already_attempted");
  assert.deepEqual(waits, []);
  assert.equal(f.calls.gather, 0);
  assert.deepEqual(f.calls.agent, []);
  assert.deepEqual(f.calls.publish, []);
  assert.equal(await readFile(f.reservation, "utf8"), "Existing reservation");
  assert.equal(await readFile(f.draft, "utf8"), "Saved draft");
  assert.equal(await readFile(f.candidate, "utf8"), issue);
});

function assertPreviewApprovals(codexArgs, workspace) {
  const configs = codexArgs.filter((_, index) => codexArgs[index - 1] === "-c");
  assert.ok(configs.some((config) => /^approval_policy\s*=\s*"never"$/.test(config)),
    "leave the noninteractive approval policy in place");
  const previewEntries = configs.filter((config) => /^mcp_servers\.preview\s*=/.test(config));
  assert.equal(previewEntries.length, 1, "launch Codex with the assembled preview MCP config");
  const [preview] = previewEntries;
  const previewCommand = JSON.parse(preview.match(/\bcommand\s*=\s*("(?:\\.|[^"\\])*")/)?.[1] ?? '""');
  assert.match(previewCommand, /(?:^|\/)bwrap$/, "wrap only the preview process, not Codex");
  const previewArgs = JSON.parse(preview.match(/\bargs\s*=\s*(\[[^\]]*\])/)?.[1] ?? "[]");
  assert.ok(!previewArgs.includes("--die-with-parent"),
    "the MCP transport must outlive the Codex worker thread that launched it");
  assert.ok(previewArgs.some((arg, index) => /\/playwright\/cli\.js$/.test(arg) && previewArgs[index + 1] === "mcp"),
    "run standard Playwright MCP inside the preview boundary");
  assert.equal(JSON.parse(preview.match(/\bcwd\s*=\s*("(?:\\.|[^"\\])*")/)?.[1] ?? "null"), workspace,
    "preview must run in this attempt's workspace");
  for (const config of configs.filter((config) => config !== preview)) {
    assert.doesNotMatch(config, /\b(?:default_tools_approval_mode|approval_mode)\b/,
      "do not grant MCP approval outside the allowlisted preview server");
  }

  const expected = [
    "browser_close", "browser_navigate", "browser_resize", "browser_snapshot", "browser_take_screenshot",
  ];
  const enabled = JSON.parse(preview.match(/\benabled_tools\s*=\s*(\[[^\]]*\])/)?.[1] ?? "[]");
  assert.deepEqual(enabled.sort(), expected, "preview must enable only the five inspection tools");

  const serverApproves = /\bdefault_tools_approval_mode\s*=\s*"approve"/.test(preview);
  const toolApprovals = preview.match(/\btools\s*=\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1];
  if (/\btools\s*=/.test(preview)) assert.notEqual(toolApprovals, undefined, "read the preview's inline tools table");
  const approved = toolApprovals?.trim() ? toolApprovals.split(",").map((entry) => {
    const tool = entry.match(/^\s*(\w+)\s*=\s*\{\s*approval_mode\s*=\s*"approve"\s*\}\s*$/)?.[1];
    assert.ok(expected.includes(tool), `only an allowlisted preview tool may be explicitly approved: ${entry}`);
    return tool;
  }) : [];
  if (!serverApproves) {
    assert.deepEqual(approved.sort(), expected, "enabled tools need explicit approval, not the CLI's Auto default");
  }
}

for (const { name, finalReport, launchError, reason } of [
  { name: "publishes from the saved READY message despite unrelated output", finalReport: "READY\n" },
  { name: "blocks when only subprocess output says READY", reason: /missing|ambiguous|final.*report/i },
  { name: "reports a missing CLI without leaking subprocess details", launchError: "ENOENT", reason: /launch.*codex|codex.*(?:not found|PATH)/i },
]) {
  test(`direct Codex exec ${name}`, async (t) => {
    const f = await fixture(t);
    const journal = [];
    const path = join(f.root, "empty-bin");
    await mkdir(path);
    const env = { ...f.env, PATH: path, OPENAI_API_KEY: "fake-test-key-not-a-credential" };
    const reportPath = join(f.workspace, "agent-report.txt");
    const output = `${JSON.stringify({
      type: "item.completed",
      item: {
        type: "mcp_tool_call", server: "preview", tool: "browser_navigate", status: "failed",
        error: { message: `Transport closed: ${rawOutput}` },
      },
    })}\nREADY\n`;
    const spawn = t.mock.method(childProcess, "spawnSync", (command, args = [], options = {}) => {
      // No subprocess can run. Only the expected direct command may create a handoff.
      if (command === "codex" && args[0] === "exec" && !launchError) {
        writeFileSync(f.candidate, issue, { mode: 0o600 });
        const reportArg = args.indexOf("--output-last-message");
        if (reportArg >= 0 && args[reportArg + 1] === reportPath && finalReport) {
          writeFileSync(reportPath, finalReport, { mode: 0o600 });
        }
      }
      const error = launchError && Object.assign(new Error(rawOutput), { code: launchError });
      return { status: launchError ? null : 0, signal: null, error, stdout: output, stderr: rawOutput };
    });
    syncBuiltinESMExports();
    let result;
    try {
      result = await runEditor({ ...f.options, invokeAgent: undefined, env, journal: (line) => journal.push(line) });
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }

    assert.equal(spawn.mock.callCount(), 1, "the default launcher must invoke Codex directly once");
    const [command, args, options] = spawn.mock.calls[0].arguments;
    assert.equal(command, "codex");
    assert.equal(args[0], "exec");
    assert.ok(args.includes("--sandbox"));
    assert.equal(args[args.indexOf("--sandbox") + 1], "workspace-write");
    assert.ok(args.some((arg, index) => args[index - 1] === "-c" && /^forced_login_method=["']?chatgpt["']?$/.test(arg)),
      "the launcher must force ChatGPT login");
    const providers = args.filter((arg, index) => args[index - 1] === "-c" && /^model_provider\s*=/.test(arg));
    assert.deepEqual(providers, ['model_provider="openai"'],
      "the launcher must override any custom provider selected in the user profile");
    assert.doesNotMatch(args.join("\n"), /^(?:--(?:model|version|json)(?:=|$)|-m$|model\s*=|cli_auth_credentials_store\s*=)/m);
    assert.ok(args.includes("--output-last-message"));
    assert.equal(args[args.indexOf("--output-last-message") + 1], reportPath);
    assert.equal(args.at(-1), "-", "send the prompt on stdin");
    assert.equal(options.cwd, f.workspace);
    if (finalReport) assertPreviewApprovals(args, f.workspace);
    assert.equal(options.env.PATH, path);
    for (const key of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) {
      assert.equal(options.env[key], env[key], `preserve the supplied ${key}`);
    }
    assert.equal(options.env.CODEX_HOME, undefined);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    const prompt = String(options.input);
    assert.match(prompt, /native[^\n]*(?:image generation|illustration)/i);
    assert.match(prompt, /\bcover\b/i);
    assert.match(prompt, /\bwide\b[\s\S]*?\bnarrow\b/i);
    assert.match(prompt, /inspect[\s\S]{0,100}screenshots?|screenshots?[\s\S]{0,100}inspect/i);
    assert.doesNotMatch(prompt, /file:\/\/\/issue\//i, "use the real workspace, not the legacy mount");

    if (reason) {
      assert.equal(result.status, "blocked");
      assert.match(result.reason, reason);
      assert.deepEqual(f.calls.publish, []);
      if (!launchError) assert.equal(await readFile(f.candidate, "utf8"), issue);
    } else {
      assert.equal(result.status, "ready");
      assert.deepEqual(f.calls.publish, [{ candidate: f.candidate, library: f.options.library, day }]);
    }
    assert.equal(await readFile(f.draft, "utf8"), "Saved draft");
    const log = await readFile(join(f.workspace, "editor.log"), "utf8");
    assert.doesNotMatch(`${log}\n${journal.join("\n")}\n${JSON.stringify(result)}`, new RegExp(rawOutput));
  });
}

for (const { name, exit = {}, finalReport, finalFile, reason, status = "blocked" } of [
  { name: "editorial hold", finalReport: "HOLD", finalFile: false, reason: /hold/i, status: "hold" },
  { name: "hold despite a leftover issue.html", finalReport: "HOLD", finalFile: true, reason: /hold/i, status: "hold" },
  { name: "blocked despite a leftover issue.html", finalReport: "BLOCKED", finalFile: true, reason: /blocked/i },
  { name: "READY followed by BLOCKED", finalReport: "READY\nBLOCKED", finalFile: true, reason: /report|outcome|handoff/i },
  { name: "READY followed by HOLD", finalReport: "READY\nHOLD", finalFile: true, reason: /report|outcome|handoff/i },
  { name: "ambiguous report", finalReport: `READY or HOLD? ${rawOutput}`, finalFile: true, reason: /report|outcome|handoff/i },
  { name: "ready report without issue.html", finalReport: "READY", finalFile: false, reason: /missing|no (?:candidate|issue)|issue\.html/i },
  { name: "nonzero exit even with a ready report and issue.html", exit: { code: 17 }, finalReport: "READY", finalFile: true, reason: /17/ },
  { name: "interruption", exit: { code: null, signal: "SIGTERM" }, finalReport: "READY", finalFile: true, reason: /SIGTERM|interrupt|signal/i },
]) {
  test(`${name} preserves the workspace without publishing or retrying`, async (t) => {
    const f = await fixture(t);
    const result = await runEditor({
      ...f.options,
      async invokeAgent(request) {
        const result = await f.options.invokeAgent(request);
        await writeFile(f.draft, "Updated draft");
        if (finalFile) await writeFile(f.candidate, issue);
        return { ...result, ...exit, finalReport, stdout: "READY\n", stderr: rawOutput };
      },
    });

    assert.equal(result.status, status);
    assert.equal(result.workspace, f.workspace);
    assert.equal(f.calls.agent.length, 1);
    assert.deepEqual(f.calls.publish, []);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(rawOutput));
    assert.equal(await readFile(f.draft, "utf8"), "Updated draft");
    if (finalFile) assert.equal(await readFile(f.candidate, "utf8"), issue);
    assert.match(await readFile(join(f.workspace, "editor.log"), "utf8"), reason);

    await readFile(f.reservation);
    await runEditor(f.options);
    assert.equal(f.calls.agent.length, 1);
    assert.deepEqual(f.calls.publish, []);
  });
}
