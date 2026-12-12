import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startHttpsFixture } from "/https-fixture.mjs";

const [fixture, installed] = process.argv.slice(2);
const { startService } = await import(pathToFileURL(join(installed, "src", "service-socket.mjs")).href);
const socket = join(fixture, "authority.sock");
const authority = await startService({ store: join(fixture, "store"), socket, selection: {} });
const cleanup = [];
try {
  const { url, caFile } = await startHttpsFixture({ after: (fn) => cleanup.push(fn) }, fixture, { socket });
  console.log(JSON.stringify({ url, caFile }));
  await new Promise((done) => {
    process.once("SIGTERM", done);
    process.once("SIGINT", done);
  });
} finally {
  for (const close of cleanup) await close();
  await new Promise((done, fail) => authority.close((error) => error ? fail(error) : done()));
}
