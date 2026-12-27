import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { browserSkip, pack, provisionBrowser, scratch } from "./fixtures/wick-daily/runtime.mjs";

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const fixture = `<!doctype html>
<meta charset="utf-8"><title>Synthetic preview test</title>
<h1 id="title">Synthetic issue</h1>
<img alt="Ink dot" width="32" height="32" src="data:image/png;base64,${pixel}">
<script>document.getElementById("title").textContent = "Unexpected script execution";</script>
`;

async function within(promise, label, ms = 15_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not complete within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function assertPng(png, width, height) {
  assert.ok(png.length > 24, "PNG contains image data after its header");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.toString("ascii", 12, 16), "IHDR");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height]);
}

async function inspectPreview(command, args, { env, cwd, draftUrl, sibling }) {
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("close", (...status) => resolve(status)));
  // The write callback and the response/exit checks report pipe failures.
  child.stdin.on("error", () => {});
  let stderr = "";
  child.on("error", (error) => { stderr += `${error.message}\n`; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const responses = lines[Symbol.asyncIterator]();
  let id = 0;
  async function send(method, params, { notification = false, label = method, denied = false } = {}) {
    const requestId = notification ? undefined : ++id;
    const message = JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params });
    await new Promise((resolve, reject) => {
      child.stdin.write(`${message}\n`, (error) => error ? reject(error) : resolve());
    });
    if (notification) return;
    return within((async () => {
      for (let line = await responses.next(); !line.done; line = await responses.next()) {
        const response = JSON.parse(line.value);
        if (response.id !== requestId) continue;
        const failed = Boolean(response.error || response.result?.isError);
        assert.equal(failed, denied, failed ? `${label}: ${JSON.stringify(response)}` : `${label} succeeded`);
        return response.result;
      }
      throw new Error(`MCP transport closed during ${label}`);
    })(), label);
  }
  function tool(name, args = {}, options = {}) {
    return send("tools/call", { name, arguments: args }, { label: name, ...options });
  }
  try {
    await send("initialize", {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "wick-preview-test", version: "1" },
    });
    await send("notifications/initialized", {}, { notification: true });
    const { tools } = await send("tools/list", {});
    assert.ok(tools.some(({ name }) => name === "browser_resize"));
    for (const [index, [width, height]] of [[1200, 800], [390, 720]].entries()) {
      await tool("browser_resize", { width, height }, { label: `resize to ${width}×${height}` });
      if (index === 0) await tool("browser_navigate", { url: draftUrl });
      const screenshot = await tool("browser_take_screenshot", { type: "png", scale: "css" });
      const image = screenshot.content.find((item) => item.type === "image" && item.mimeType === "image/png");
      assert.ok(image, `expected an inline PNG for ${width}×${height}`);
      assertPng(Buffer.from(image.data, "base64"), width, height);
    }
    const { content } = await tool("browser_snapshot");
    const snapshot = content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
    assert.match(snapshot, /heading "Synthetic issue"/);
    assert.match(snapshot, /img "Ink dot"/);
    assert.doesNotMatch(snapshot, /Unexpected script execution/);
    await tool("browser_take_screenshot", { filename: "inside.png", type: "png", scale: "css" });
    assertPng(await readFile(join(cwd, "inside.png")), 390, 720);
    await tool("browser_snapshot", { filename: "inside.yml" });
    assert.match(await readFile(join(cwd, "inside.yml"), "utf8"), /heading "Synthetic issue"/);
    for (const [name, filename] of [["browser_take_screenshot", "outside.png"], ["browser_snapshot", "outside.yml"]]) {
      const target = join(sibling, filename);
      const sentinel = `Must not overwrite ${filename}`;
      await writeFile(target, sentinel, { mode: 0o600 });
      await tool(name, { filename: target }, { denied: true, label: `${name} outside the workspace` });
      assert.equal(await readFile(target, "utf8"), sentinel);
    }
    await tool("browser_close");
    child.stdin.end();
    assert.deepEqual(await within(exited, "preview process exit after stdin EOF"), [0, null]);
  } catch (error) {
    throw new Error(stderr.trim() ? `${error.message}\npreview stderr:\n${stderr.trim()}` : error.message, { cause: error });
  } finally {
    child.stdin.end();
    try {
      await within(exited, "preview cleanup", 2000);
    } catch (error) {
      if (!child.pid) throw error;
      child.kill("SIGKILL");
      await within(exited, "forced preview cleanup", 2000);
    } finally {
      lines.close();
    }
  }
}

test("production preview renders wide and narrow without writing outside the workspace", { skip: browserSkip }, async (t) => {
  const f = await scratch(t);
  const { node } = await provisionBrowser(f.home);
  const editor = join(await pack(f), "wick-daily/editor.mjs");
  const day = "2026-12-16";
  const stateDir = join(f.root, "state");
  const cwd = join(stateDir, "workspace", day);
  const sibling = join(dirname(cwd), "sibling");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await mkdir(sibling, { mode: 0o700 });
  const draft = join(cwd, "draft.html");
  await writeFile(draft, fixture, { mode: 0o600 });

  // Capture what Codex would launch; never start Codex or use a real profile.
  const capture = t.mock.method(childProcess, "spawnSync", () => ({ status: 0, signal: null }));
  syncBuiltinESMExports();
  try {
    const { runEditor } = await import(pathToFileURL(editor).href);
    await runEditor({
      stateDir, day, env: f.env, getBootAgeMs: () => 600_000,
      gatherInputs: async () => ({ assignment: "Fixture assignment", brief: "Fixture brief", evidence: "Fixture evidence" }),
      publish: () => assert.fail("a preview-only smoke must not publish"),
    });
  } finally {
    capture.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(capture.mock.callCount(), 1);
  const [codex, codexArgs] = capture.mock.calls[0].arguments;
  assert.equal(codex, "codex");
  assert.equal(codexArgs[0], "exec");
  const config = codexArgs.find((arg, index) => codexArgs[index - 1] === "-c" && arg.startsWith("mcp_servers.preview="));
  assert.ok(config, "Codex must receive the production MCP launch config");
  const value = (name, pattern) => {
    const raw = config.match(pattern)?.[1];
    assert.ok(raw, `preview config must include ${name}`);
    return JSON.parse(raw);
  };
  const command = value("command", /\bcommand\s*=\s*("(?:\\.|[^"\\])*")/);
  const args = value("args", /\bargs\s*=\s*(\[[^\]]*\])/);
  assert.equal(value("cwd", /\bcwd\s*=\s*("(?:\\.|[^"\\])*")/), cwd);
  // Permit the current stock launch so it fails on sibling writes, not on a missing wrapper.
  assert.ok(command === node || /^(?:\/usr\/bin\/)?bwrap$/.test(command), "launch only the fixture MCP runtime");
  assert.ok(args.some((arg, index) => /\/playwright\/cli\.js$/.test(arg) && args[index + 1] === "mcp"));
  await inspectPreview(command, args, { cwd, env: f.env, draftUrl: pathToFileURL(draft).href, sibling });
});
