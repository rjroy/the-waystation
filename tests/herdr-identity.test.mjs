import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function fakeCore(t, respond) {
  const directory = mkdtempSync(join(tmpdir(), "hc-test-"));
  const socketPath = join(directory, "s");
  const connections = new Set();
  const requests = [];
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => {});
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        try {
          const request = JSON.parse(line);
          requests.push(request);
          respond(socket, request);
        } catch {
          socket.destroy();
        }
      }
    });
  });
  t.after(async () => {
    for (const socket of connections) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return { socketPath, requests };
}

function reply(socket, request, result, fragmented = false) {
  const message = JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n";
  if (fragmented) {
    const midpoint = Math.floor(message.length / 2);
    socket.write(message.slice(0, midpoint));
    setImmediate(() => {
      if (!socket.destroyed) socket.write(message.slice(midpoint));
    });
  } else {
    socket.write(message);
  }
}

test("resolves inherited terminal through fragmented hello and terminal.get replies", async (t) => {
  const { resolveHerdrTerminal } = await import("../src/herdr-identity.mjs");
  const { socketPath, requests } = await fakeCore(t, (socket, request) => {
    if (request.method === "hello") {
      reply(socket, request, { core: { id: "core-permanent" }, generation: 1, framed: false }, true);
    } else if (request.method === "terminal.get") {
      reply(socket, request, { address: "t1", state: "live" }, true);
    }
  });
  const result = await resolveHerdrTerminal({
    env: { HC_TERMINAL_SOCKET: socketPath, HC_TERMINAL_ID: "t1" },
    timeoutMs: 1000,
  });
  assert.deepEqual(result, { coreId: "core-permanent", terminalId: "t1" });
  assert.deepEqual(requests.map(({ jsonrpc, method, params }) => ({ jsonrpc, method, params })), [
    { jsonrpc: "2.0", method: "hello", params: { generation: 1, framed: false } },
    { jsonrpc: "2.0", method: "terminal.get", params: { terminal: "t1" } },
  ]);
});

test("rejects a terminal reply sent before terminal.get", async (t) => {
  const { resolveHerdrTerminal } = await import("../src/herdr-identity.mjs");
  const { socketPath } = await fakeCore(t, (socket, request) => {
    if (request.method !== "hello") return;
    const greeting = { jsonrpc: "2.0", id: request.id, result: {
      core: { id: "core-permanent" }, generation: 1, framed: false,
    } };
    const unsolicited = { jsonrpc: "2.0", id: 2, result: { address: "t1", state: "live" } };
    socket.write(`${JSON.stringify(greeting)}\n${JSON.stringify(unsolicited)}\n`);
  });
  assert.equal(await resolveHerdrTerminal({
    env: { HC_TERMINAL_SOCKET: socketPath, HC_TERMINAL_ID: "t1" },
    timeoutMs: 1000,
  }), null);
});

test("rejects a mismatched or non-live terminal", async (t) => {
  const { resolveHerdrTerminal } = await import("../src/herdr-identity.mjs");
  for (const terminal of [{ address: "t2", state: "live" }, { address: "t1", state: "exited" }]) {
    const { socketPath } = await fakeCore(t, (socket, request) => {
      reply(socket, request, request.method === "hello"
        ? { core: { id: "core-permanent" }, generation: 1, framed: false }
        : terminal);
    });
    assert.equal(await resolveHerdrTerminal({
      env: { HC_TERMINAL_SOCKET: socketPath, HC_TERMINAL_ID: "t1" },
      timeoutMs: 1000,
    }), null);
  }
});

test("returns null when either inherited identity variable is missing", async () => {
  const { resolveHerdrTerminal } = await import("../src/herdr-identity.mjs");
  for (const env of [{}, { HC_TERMINAL_SOCKET: "/not/a/socket" }, { HC_TERMINAL_ID: "t1" }]) {
    assert.equal(await resolveHerdrTerminal({ env, timeoutMs: 100 }), null);
  }
});

test("returns null for malformed, oversized, or unavailable replies", async (t) => {
  const { resolveHerdrTerminal } = await import("../src/herdr-identity.mjs");
  for (const response of ["not json\n", "x".repeat(1_048_577) + "\n"]) {
    const { socketPath } = await fakeCore(t, (socket) => socket.write(response));
    assert.equal(await resolveHerdrTerminal({
      env: { HC_TERMINAL_SOCKET: socketPath, HC_TERMINAL_ID: "t1" },
      timeoutMs: 1000,
    }), null);
  }
  assert.equal(await resolveHerdrTerminal({
    env: { HC_TERMINAL_SOCKET: join(tmpdir(), `missing-hc-${process.pid}`, "s"), HC_TERMINAL_ID: "t1" },
    timeoutMs: 100,
  }), null);
});

test("bounds the entire RPC when the core never replies", { timeout: 2000 }, async (t) => {
  const { resolveHerdrTerminal } = await import("../src/herdr-identity.mjs");
  const { socketPath } = await fakeCore(t, () => {});
  const start = performance.now();
  assert.equal(await resolveHerdrTerminal({
    env: { HC_TERMINAL_SOCKET: socketPath, HC_TERMINAL_ID: "t1" },
    timeoutMs: 100,
  }), null);
  assert.ok(performance.now() - start < 1500, "resolver exceeded its deadline");
});
