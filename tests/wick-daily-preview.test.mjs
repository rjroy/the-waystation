import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, copyFile, lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { browserSkip, mise, pack, provisionBrowser, run, scratch, success } from "./fixtures/wick-daily/runtime.mjs";

const draftUrl = "file:///issue/draft.html";
const fixture = `<!doctype html>
<meta charset="utf-8"><title>Synthetic keyboard test</title>
<h1 id="title">Synthetic issue</h1>
<a href="#target">Jump to target</a>
<div style="height: 1200px"></div>
<h2 id="target" tabindex="-1">Target heading</h2>
<script>document.getElementById("title").textContent = "Unexpected script execution";</script>
`;

async function within(promise, label, ms = 5000) {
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

function outerSandbox(profile, workspace, preview, installed, {
  loaderMounts = [], command = [preview, workspace],
} = {}) {
  // Mirror the editor's outer runtime and preview mounts. No Codex, auth
  // mount, previous editions, or generated images are used in this test.
  const systemPaths = ["/usr", "/bin", "/lib", ...(loaderMounts.length ? [] : ["/lib64"]),
    "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf",
    "/etc/ssl", "/etc/ca-certificates", "/etc/ld.so.cache", "/etc/fonts", "/etc/passwd", "/etc/group"];
  const visible = mise(profile);
  return ["/usr/bin/bwrap", "--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--new-session",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    ...systemPaths.flatMap((path) => ["--ro-bind-try", path, path]),
    ...loaderMounts,
    "--bind", profile, profile, "--bind", workspace, workspace,
    "--ro-bind", preview, preview, "--ro-bind", `${preview}.json`, `${preview}.json`,
    "--ro-bind", installed.node, visible.node, "--ro-bind", installed.packages, visible.packages,
    "--chdir", workspace, "--", ...command];
}

async function splitLoaderLayout(root) {
  const name = "ld-linux-x86-64.so.2";
  const loader = `/lib64/${name}`;
  const direct = `/usr/lib/${name}`;
  const split = join(root, "split-lib64");
  await mkdir(split, { mode: 0o700 });
  await copyFile(loader, join(split, name));
  const mounts = ["--ro-bind", split, "/lib64"];
  const directExists = await lstat(direct).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (directExists) {
    // Mask only the loader, not the native shared libraries Chromium needs.
    const empty = join(root, "masked-loader");
    await writeFile(empty, "", { mode: 0o600 });
    mounts.push("--ro-bind", empty, direct);
  }
  return { mounts, loader, direct };
}

async function inspectPreview(command, args, env) {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("close", (...status) => resolve(status)));
  // The write callback and the response/exit checks report pipe failures.
  child.stdin.on("error", () => {});
  let stderr = "";
  child.on("error", (error) => { stderr += `${error.message}\n`; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const responses = lines[Symbol.asyncIterator]();
  let id = 0;
  async function send(method, params, { notification = false, label = method } = {}) {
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
        assert.ok(!response.error && !response.result?.isError, JSON.stringify(response));
        return response.result;
      }
      throw new Error(`MCP transport closed during ${label}`);
    })(), label);
  }
  async function tool(name, args = {}) {
    const result = await send("tools/call", { name, arguments: args }, {
      label: `${name}${args.key ? ` (${args.key})` : ""}`,
    });
    return result.content.map((item) => item.text).join("\n");
  }
  try {
    await send("initialize", {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "wick-preview-test", version: "1" },
    });
    await send("notifications/initialized", {}, { notification: true });
    await tool("browser_navigate", { url: draftUrl });
    await tool("browser_press_key", { key: "Tab" });
    await tool("browser_press_key", { key: "Enter" });
    const snapshot = await tool("browser_snapshot");
    assert.match(snapshot, /Page URL: file:\/\/\/issue\/draft\.html#target\b/);
    assert.match(snapshot, /heading "Target heading" \[active\]/);
    assert.match(snapshot, /heading "Synthetic issue"/);
    assert.doesNotMatch(snapshot, /Unexpected script execution/);
    assert.match(await tool("browser_close"), /No open tabs/);
    child.stdin.end();
    assert.deepEqual(await within(exited, "preview process exit"), [0, null]);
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

test("packed headless preview", { skip: browserSkip }, async (t) => {
  const f = await scratch(t);
  await access("/usr/bin/bwrap");
  const installed = await provisionBrowser(f.home);
  const preview = join(await pack(f), "wick-daily/preview");

  for (const layout of ["standalone", "editor outer sandbox", "editor outer sandbox with split /lib64"]) {
    const nested = layout !== "standalone";
    const splitLoader = layout.endsWith("split /lib64");
    await t.test(`fragment keyboard navigation: ${layout}`, {
      skip: splitLoader && process.arch !== "x64" && "the split /lib64 fixture uses the native x64 glibc loader",
    }, async (subtest) => {
      const profile = nested ? await scratch(subtest) : f;
      const workspace = join(profile.root, "workspace");
      await mkdir(workspace, { mode: 0o700 });
      await writeFile(join(workspace, "draft.html"), fixture, { mode: 0o600 });
      const env = { ...profile.env, PATH: "/usr/bin:/bin" };
      const loader = splitLoader ? await splitLoaderLayout(profile.root) : null;
      if (loader) {
        const [shell, ...args] = outerSandbox(profile.home, workspace, preview, installed, {
          loaderMounts: loader.mounts,
          command: ["/usr/bin/bash", "-c", '[[ -x "$1" && ! -s "$2" ]]', "check-loader", loader.loader, loader.direct],
        });
        success(run({ ...profile, env }, shell, args));
      }
      const [command, ...args] = nested
        ? outerSandbox(profile.home, workspace, preview, installed, { loaderMounts: loader?.mounts })
        : [preview, workspace];
      await inspectPreview(command, args, env);
    });
  }
});
