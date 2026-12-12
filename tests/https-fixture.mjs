import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";

export async function startHttpsFixture(t, directory, { socket, handler }) {
  if ((socket === undefined) === (handler === undefined)) {
    throw new Error("The HTTPS fixture needs one upstream socket or one request handler");
  }
  const tlsDirectory = mkdtempSync(join(directory, "tls-"));
  const keyFile = join(tlsDirectory, "key.pem");
  const caFile = join(tlsDirectory, "ca.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", keyFile, "-out", caFile], { stdio: "pipe", timeout: 10000 });
  const ca = readFileSync(caFile);
  const server = createServer({ key: readFileSync(keyFile), cert: ca }, handler ?? ((incoming, outgoing) => {
    const upstream = request({
      socketPath: socket, path: incoming.url, method: incoming.method, headers: incoming.headers,
    }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", (error) => outgoing.destroy(error));
    incoming.pipe(upstream);
  }));
  let closed;
  const close = () => closed ??= server.listening
    ? new Promise((done, fail) => server.close((error) => error ? fail(error) : done()))
    : Promise.resolve();
  t.after(close);
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  return { url: `https://127.0.0.1:${server.address().port}`, caFile, ca, close };
}
