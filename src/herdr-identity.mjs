import { createConnection } from "node:net";
import { performance } from "node:perf_hooks";
import { TextDecoder } from "node:util";

const maxResponseBytes = 1024 * 1024;
const defaultTimeoutMs = 3000;

// This identifies the inherited terminal; it does not establish authorization.
export function resolveHerdrTerminal({ env = process.env, timeoutMs = defaultTimeoutMs } = {}) {
  const socketPath = env?.HC_TERMINAL_SOCKET;
  const terminalId = env?.HC_TERMINAL_ID;
  if (typeof socketPath !== "string" || !socketPath.trim() || socketPath.includes("\0") ||
      typeof terminalId !== "string" || !terminalId.trim() ||
      !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const deadline = performance.now() + timeoutMs;
    let socket;
    let settled = false;
    let stage = 0;
    let coreId;
    let chunks = [];
    let bytes = 0;
    const timer = setTimeout(() => finish(null), timeoutMs);

    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(performance.now() >= deadline ? null : value);
    }

    function send(id, method, params) {
      socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    }

    function acceptLine(line) {
      const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
      if (!response || typeof response !== "object" || Array.isArray(response) ||
          response.jsonrpc !== "2.0" || response.id !== stage ||
          Object.hasOwn(response, "error") || !Object.hasOwn(response, "result")) {
        finish(null);
        return;
      }
      const result = response.result;
      if (stage === 1) {
        if (!result || result.generation !== 1 || result.framed !== false ||
            typeof result.core?.id !== "string" || !result.core.id.trim()) {
          finish(null);
          return;
        }
        coreId = result.core.id;
        stage = 2;
        send(2, "terminal.get", { terminal: terminalId });
      } else if (stage === 2 && result?.address === terminalId && result.state === "live") {
        finish({ coreId, terminalId });
      } else {
        finish(null);
      }
    }

    try {
      socket = createConnection({ path: socketPath });
      socket.on("error", () => finish(null));
      socket.on("end", () => finish(null));
      socket.on("close", () => finish(null));
      socket.on("connect", () => {
        if (performance.now() >= deadline) return finish(null);
        stage = 1;
        try { send(1, "hello", { generation: 1, framed: false }); }
        catch { finish(null); }
      });
      socket.on("data", (chunk) => {
        if (settled) return;
        if (performance.now() >= deadline) return finish(null);
        try {
          let start = 0;
          while (start < chunk.length && !settled) {
            const newline = chunk.indexOf(10, start);
            const end = newline === -1 ? chunk.length : newline + 1;
            bytes += end - start;
            if (bytes > maxResponseBytes) return finish(null);
            chunks.push(chunk.subarray(start, end));
            if (newline !== -1) {
              // The peer cannot answer terminal.get before we have sent it.
              if (stage === 1 && (end < chunk.length || socket.readableLength > 0)) {
                return finish(null);
              }
              const line = Buffer.concat(chunks, bytes);
              chunks = [];
              bytes = 0;
              acceptLine(line);
            }
            start = end;
          }
        } catch {
          finish(null);
        }
      });
    } catch {
      finish(null);
    }
  });
}
