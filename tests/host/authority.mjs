import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startService } from "../../src/service-socket.mjs";
import { startHttpsFixture } from "../https-fixture.mjs";

export async function startHostAuthority(t, { store, applicationWrite = false, protectedKnowledge = false, dashboard }) {
  const directory = mkdtempSync("/tmp/opencode/ws-host-authority-");
  const socket = join(directory, "daemon.sock");
  const hostId = protectedKnowledge ? "native-fixture" : undefined;
  const token = protectedKnowledge ? randomBytes(32).toString("base64url") : undefined;
  const knowledgeHosts = protectedKnowledge ? { [hostId]: createHash("sha256").update(token).digest("hex") } : undefined;
  const cleanup = [];
  let daemon;
  t.after(async () => {
    try {
      for (const close of cleanup) await close();
    } finally {
      try {
        if (daemon?.listening) {
          daemon.stopWorkers();
          await new Promise((done, fail) => daemon.close((error) => error ? fail(error) : done()));
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });
  daemon = await startService({ store, socket, applicationWrite, knowledgeHosts, dashboard });
  const { url, caFile } = await startHttpsFixture({ after: (close) => cleanup.push(close) }, directory, { socket });
  const knowledgeHostFile = protectedKnowledge ? join(directory, "host.json") : undefined;
  if (knowledgeHostFile) {
    writeFileSync(knowledgeHostFile, JSON.stringify({ hostId, token, serviceUrl: url }), { mode: 0o600 });
  }
  return { url, caFile, hostId, knowledgeHostFile, socket };
}

export function hostClientEnv(env, { url, caFile }) {
  const { WAYSTATION_STORE: _store, ...client } = env;
  return { ...client, WAYSTATION_URL: url, NODE_EXTRA_CA_CERTS: caFile };
}
