#!/usr/bin/env node
import { startService } from "../src/service-socket.mjs";
import { readKnowledgeHostsFile } from "../src/knowledge-host-auth.mjs";

function wickConfiguration() {
  const enabled = process.env.WAYSTATION_WICK;
  if (enabled === undefined) return {};
  if (enabled !== "1") throw new Error("WAYSTATION_WICK must be 1 when set");
  let runner;
  const getRunner = () => runner ??=
    import("../src/wick-opencode.mjs").then(({ createWickOpenCodeRunner }) => createWickOpenCodeRunner());
  return { wick: { run: async (input) => (await getRunner())(input) } };
}

function magazineConfiguration() {
  const operatorSocket = process.env.WAYSTATION_MAGAZINE_SOCKET;
  if (operatorSocket === undefined) return {};
  const magazineDirectory = process.env.WAYSTATION_MAGAZINE_DIRECTORY;
  return { magazine: { operatorSocket, magazineDirectory } };
}

const controller = new AbortController();
let server;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    controller.abort();
    if (!server) return;
    server.stopWorkers();
    server.close();
    server.closeIdleConnections();
    const timer = setTimeout(() => server.closeAllConnections(), 3000);
    timer.unref();
  });
}

try {
  if (process.argv.length !== 2) throw new Error("Usage: waystation-service (configure WAYSTATION_STORE and WAYSTATION_SOCKET)");
  const mode = process.env.WAYSTATION_INGRESS;
  for (const name of ["WAYSTATION_TAILSCALE_LOGIN", "WAYSTATION_TAILSCALE_DEVICES"]) {
    if (process.env[name] !== undefined) throw new Error(`${name} is obsolete and must be removed`);
  }
  if (mode !== "local" && mode !== "tailscale") throw new Error("WAYSTATION_INGRESS must be local or tailscale");
  if (process.env.WAYSTATION_SELECTION !== undefined && process.env.WAYSTATION_SELECTION !== "1") {
    throw new Error("WAYSTATION_SELECTION must be 1 when set");
  }
  if (process.env.WAYSTATION_OBSERVATION_WRITE !== undefined && process.env.WAYSTATION_OBSERVATION_WRITE !== "1") {
    throw new Error("WAYSTATION_OBSERVATION_WRITE must be 1 when set");
  }
  if (process.env.WAYSTATION_APPLICATION_WRITE !== undefined && process.env.WAYSTATION_APPLICATION_WRITE !== "1") {
    throw new Error("WAYSTATION_APPLICATION_WRITE must be 1 when set");
  }
  server = await startService({
    store: process.env.WAYSTATION_STORE, socket: process.env.WAYSTATION_SOCKET, signal: controller.signal,
    ingress: { mode },
    ...(process.env.WAYSTATION_OBSERVATION_WRITE === "1" ? { observationWrite: true } : {}),
    ...(process.env.WAYSTATION_APPLICATION_WRITE === "1" ? { applicationWrite: true } : {}),
    ...(process.env.WAYSTATION_KNOWLEDGE_HOSTS_FILE !== undefined
      ? { knowledgeHosts: readKnowledgeHostsFile(process.env.WAYSTATION_KNOWLEDGE_HOSTS_FILE) } : {}),
    ...(process.env.WAYSTATION_SELECTION === "1" ? { selection: {} } : {}),
    wickModel: process.env.WAYSTATION_WICK_MODEL,
    ...wickConfiguration(),
    ...magazineConfiguration(),
  });
  server.on("error", (error) => {
    console.error(`waystation-service: ${error.message}`);
    process.exitCode = 1;
    server.stopWorkers();
    server.close();
  });
} catch (error) {
  console.error(`waystation-service: ${error.message}`);
  process.exitCode = 1;
}
