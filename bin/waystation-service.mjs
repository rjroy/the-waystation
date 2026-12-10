#!/usr/bin/env node
import { startService } from "../src/service-socket.mjs";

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
  const login = process.env.WAYSTATION_TAILSCALE_LOGIN;
  const devices = process.env.WAYSTATION_TAILSCALE_DEVICES;
  let ingress;
  if (mode === "local") {
    if (login !== undefined || devices !== undefined) throw new Error("Tailnet identity requires WAYSTATION_INGRESS=tailscale");
    ingress = { mode };
  } else if (mode === "tailscale") {
    if (login === undefined || devices === undefined) throw new Error("Tailscale ingress requires login and device IDs");
    ingress = { mode, login, devices: devices.split(",").map((device) => device.trim()) };
  } else {
    throw new Error("WAYSTATION_INGRESS must be local or tailscale");
  }
  server = await startService({
    store: process.env.WAYSTATION_STORE, socket: process.env.WAYSTATION_SOCKET, signal: controller.signal, ingress,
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
