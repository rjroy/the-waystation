#!/usr/bin/env node
import { isAbsolute } from "node:path";
import { startService } from "../src/service-socket.mjs";
import { readKnowledgeHostsFile } from "../src/knowledge-host-auth.mjs";

function wickEnabled(name) {
  const value = process.env[name];
  if (value === undefined) return false;
  if (value !== "1") throw new Error(`${name} must be 1 when set`);
  return true;
}

function wickDashboardConfiguration(getRunner, publicationVersion) {
  const dashboardDirectory = process.env.WAYSTATION_WICK_DASHBOARD_DIRECTORY;
  if (dashboardDirectory === undefined || !isAbsolute(dashboardDirectory)) {
    throw new Error("WAYSTATION_WICK_DASHBOARD_DIRECTORY must be an absolute path");
  }
  const freshnessSetting = process.env.WAYSTATION_WICK_DASHBOARD_FRESHNESS_MS;
  const freshnessMs = freshnessSetting === undefined ? undefined : Number(freshnessSetting);
  if (freshnessSetting !== undefined && (!/^[0-9]+$/.test(freshnessSetting) ||
      !Number.isSafeInteger(freshnessMs) || freshnessMs < 1)) {
    throw new Error("WAYSTATION_WICK_DASHBOARD_FRESHNESS_MS must be a positive integer");
  }
  return {
    publicationVersion,
    ...(freshnessMs === undefined ? {} : { freshnessMs }),
    async runner({ evidence, evidenceToken, runId, deadline, model, signal, onGuardBinding, publicationVersion }) {
      if (typeof onGuardBinding !== "function") throw new Error("Wick Dashboard requires guard binding persistence");
      let usage;
      const run = await getRunner();
      const document = await run({
        dashboardDirectory, evidence, evidenceToken, runId, deadline, model, signal, onGuardBinding, publicationVersion,
        onUsage: (value) => { usage = value; },
      });
      return usage === undefined ? document : { document, usage };
    },
    async cancel(runId, binding) {
      if (typeof binding !== "string" || binding.length === 0) return false;
      const controller = new AbortController();
      const { signal } = controller;
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(false);
        }, 3000);
        timer.unref();
      });
      try {
        const confirmation = getRunner().then(async (run) => {
          signal.throwIfAborted();
          await run.cancelDashboard({ dashboardDirectory, runId, binding, signal });
          return !signal.aborted;
        });
        return await Promise.race([confirmation, timeout]);
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function wickConfiguration() {
  const periodic = wickEnabled("WAYSTATION_WICK");
  const dashboard = wickEnabled("WAYSTATION_WICK_DASHBOARD");
  const version = process.env.WAYSTATION_WICK_DASHBOARD_PUBLICATION_VERSION;
  if (version !== undefined && version !== "1" && version !== "2") {
    throw new Error("WAYSTATION_WICK_DASHBOARD_PUBLICATION_VERSION must be 1 or 2 when set");
  }
  if (!periodic && !dashboard) return {};
  let runner;
  const getRunner = () => runner ??=
    import("../src/wick-opencode.mjs").then(({ createWickOpenCodeRunner }) => createWickOpenCodeRunner());
  return {
    ...(periodic ? { wick: { run: async (input) => (await getRunner())(input) } } : {}),
    ...(dashboard ? { dashboard: wickDashboardConfiguration(getRunner, version === "2" ? 2 : 1) } : {}),
  };
}

function magazineConfiguration() {
  const operatorSocket = process.env.WAYSTATION_MAGAZINE_SOCKET;
  if (operatorSocket === undefined) return {};
  const dashboardDirectory = process.env.WAYSTATION_WICK_DASHBOARD_DIRECTORY;
  return { magazine: { operatorSocket, ...(dashboardDirectory === undefined ? {} : { dashboardDirectory }) } };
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
