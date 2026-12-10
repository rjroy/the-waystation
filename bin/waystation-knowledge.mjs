#!/usr/bin/env node
// Operator-owned readiness fixture, not installed as a plugin tool. The shell
// caller simulates trusted dispatch and the real host's calling identity.
import { readFileSync } from "node:fs";
import { assignKnowledgeWorkerLocked, runKnowledgeOperation } from "../src/knowledge-store.mjs";
import { withStoreLock } from "../src/store-init.mjs";
import { storePath } from "../src/work-query.mjs";

function pauseAfterFirstWrite(index) {
  if (index !== 0 || process.env.WAYSTATION_TEST_PAUSE_AT !== "knowledge-accept-after-first-write") return;
  process.stderr.write("WAYSTATION_TEST_PAUSED knowledge-accept-after-first-write\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

try {
  if (process.argv.length !== 3) throw new Error("Invalid usage: waystation-knowledge <operation>");
  const operation = process.argv[2];
  const request = JSON.parse(readFileSync(0, "utf8"));
  if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("Invalid request");
  const { session, ...input } = request;
  let result;
  if (operation === "assign") {
    if (Object.keys(input).some((key) => !["proposal", "role"].includes(key))) throw new Error("Invalid assignment request");
    const store = storePath(process.env.WAYSTATION_STORE);
    result = withStoreLock(store, () => assignKnowledgeWorkerLocked(store, input, session));
  } else {
    result = runKnowledgeOperation(operation, input, { sessionID: session, afterAcceptanceWrite: pauseAfterFirstWrite });
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(`waystation-knowledge: ${error.message}`);
  process.exitCode = 1;
}
