#!/usr/bin/env node
import { lstatSync } from "node:fs";
import { request } from "node:http";
import { magazinePublishBytes } from "../src/magazine-manual.mjs";
import { validateSocketPath } from "../src/service-socket.mjs";

// Never fall back to the ordinary service socket, ingress URL or a project
// selector. Keep the approval off argv, and do not log it on errors.
async function command(operation, socketPath) {
  if (!["publish", "commission", "status", "pause", "resume", "cancel"].includes(operation) || process.argv.length !== 3) {
    throw new Error("Invalid operation");
  }
  validateSocketPath(socketPath);
  const stat = lstatSync(socketPath);
  if (!stat.isSocket() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) {
    throw new Error("Unsafe operator socket");
  }
  const chunks = [];
  const limit = operation === "publish" ? magazinePublishBytes : 16 * 1024;
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if ((bytes += chunk.length) > limit) throw new Error("Request too large");
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const response = await new Promise((accept, reject) => {
    const req = request({ method: "POST", path: `/${operation}`, socketPath,
      headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(4000) }, accept);
    req.once("error", reject);
    req.end(body);
  });
  let text = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    text += chunk;
    if (text.length > 64 * 1024) throw new Error("Response too large");
  }
  if (response.statusCode !== 200 || !JSON.parse(text).job?.id) throw new Error("Operation unavailable");
  return text;
}

try {
  process.stdout.write(`${await command(process.argv[2], process.env.WAYSTATION_MAGAZINE_SOCKET)}\n`);
} catch {
  console.error(`Magazine operation unavailable. Check WAYSTATION_MAGAZINE_SOCKET, command and JSON input; ${
    process.argv[2] === "publish" ? "retry the same JSON to reconcile a lost receipt." : "reconcile by request ID."}`);
  process.exitCode = 1;
}
