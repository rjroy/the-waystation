import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

// Test-only self-signed CA/server certificate for 127.0.0.1, valid through 2036.
// Its private key is public and must never be used outside this loopback fixture.
const cert = `-----BEGIN CERTIFICATE-----
MIIDCTCCAfGgAwIBAgIUX06KVLfaxvPDlinyTTmVQiAfJLgwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIxMDE1MzYwNFoXDTM2MTIw
NzE1MzYwNFowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAj9Cunh49cH99vf+CKDeotMxVJU0QQKa5zVCRBgoykbHs
A2Q0gxaLdcGVsNinMg9eAjTI6v0p+OiRwh4rXzgHV5XBluSugHDs+NgzxamVOylY
T2HAClIv1bU/cWXheSUdYuGB+eivFcaqspsP2+u8TSSoW6dszMsj+dYnlAEdt2pK
I85uCrjz+l1qtligYipheXYx9RCyJhjoBXeo0CE1TVu2Kq0z2jX9IqTX0MFZwdVB
x0DQnJzPiqw1NorGMeV2Dm9keLr2aq35+3Opq6ty+aMJqZmfcKW3aRRKIn+/JEg4
IPg4Y0SfiqBhl/4Xumuolsmkl9y/rgEBNM0DJrABjwIDAQABo1MwUTAdBgNVHQ4E
FgQUAEc+MCmKO98JZwkj4W6FVO6AzScwDwYDVR0RBAgwBocEfwAAATAPBgNVHRMB
Af8EBTADAQH/MA4GA1UdDwEB/wQEAwICpDANBgkqhkiG9w0BAQsFAAOCAQEAcFQN
VlNuWiiPk/su1V1Z1SC6eIy7C2bElH/xMOrm6zYs0ySpqILhDwkTCGSHXgtLEDk5
St0W3noGCKVQsT0bHybc9P3mJKdzK9tRODhQ16zbMR2WSfquXpgWBYF/gWuKfXlM
8DF3XKt7krzCUCiwEHyxIgby3qhX9WQ2mFeEQCX0KMOQwmFdbtQM8wV5n/nvOIib
UfHTs6ijOZONSU5BX6njrf+kshtPFT2ODHXyWQxSKNqMFlfQyhEJcJEcbcxjpFiU
KjswG4pgJkyRA0/Kurs/qlLUElh2Cj1Mv9mIJ1QcIwWOiaF6B/hWzTHLRnjd/Pou
weq0R5/YYlY7BMDKRA==
-----END CERTIFICATE-----
`;
const key = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCP0K6eHj1wf329
/4IoN6i0zFUlTRBAprnNUJEGCjKRsewDZDSDFot1wZWw2KcyD14CNMjq/Sn46JHC
HitfOAdXlcGW5K6AcOz42DPFqZU7KVhPYcAKUi/VtT9xZeF5JR1i4YH56K8Vxqqy
mw/b67xNJKhbp2zMyyP51ieUAR23akojzm4KuPP6XWq2WKBiKmF5djH1ELImGOgF
d6jQITVNW7YqrTPaNf0ipNfQwVnB1UHHQNCcnM+KrDU2isYx5XYOb2R4uvZqrfn7
c6mrq3L5owmpmZ9wpbdpFEoif78kSDgg+DhjRJ+KoGGX/he6a6iWyaSX3L+uAQE0
zQMmsAGPAgMBAAECggEAI7JNlWu2HlVW1bE1Elx2YKITRFXzgcigd8jWpmQjlyxN
g638pskSxqDNUf8EyRUtZWjKsiEyqNi5TTCF3XWfxOqkCZsrgTAGceHgP+DO7Mdf
ZxzBOQ6bVvVNEQ2TwKkouSF2TJyn0MTmG70HW7QQoilGLLHK/K4zeNDiNAdu49Z7
3XzFYndY4R3ozQQMBmPasQf5e91UPA4XFLGUjVvpj4EGhq8YtQed89krb3ZxBzZr
Lk7AMumdGBVCsXu8c5mrdWp1WB/xxIlmuaExJxXeDNGTPV8WEjngAy7jSPLvdgH8
359Xb4+TlOyY0rbYR05SikXjS8/bbswjKKazw5bRGQKBgQDAxE2PoN+TOLHL9vi+
EHmb9leosvA2HClcUMRZwjTIBDq3woFdDcGcReLarbrw7pxhXEzb9hS+KxTuL8RP
zqus04OEsVLEb4+q3+YHqid3E+iOE7Df5LblQETx1PdDwONHZmTSZwPhPMRYn0mr
9VojMqpnt0Dw2npMxy+FeFGVZQKBgQC+/aNqFDnr3iB8uXm1XcNTGmx5rkr5UWzw
ZaQiVGdqckXdsYd0uKbhQZ3h/uDSJSTaPL/DNX4rQBxPHphKPSu7TR13ZkFvjcG0
xUhACU4k7f8YyYHFhZt41UcJPaaQvqn/cwvFz9N5+vPBWITo8Uv43NY1F5Ou/rdh
lwW+m+ZV4wKBgFAWPpMZp0mnGFdBOH7eoWempSy1iw8wDA8Kj0krYnpnJ24JJW3f
tTyT3Hg2DaDjwZzBmD0as+t+QqfiuJDfsHuRNOcANP7fyrSXaR5uFw9l+gxtKeMb
RtFgLkS60jAYB1U2uVSg7/+4G2smYplKyjQtbJbCj/yBCKa1aoztPBfxAoGATKx6
nC1+i0hjdm7ng34e2g/zmG32P10HBQNo/zcvRTaXAccxgBRZOnkjLwUpsHOk9dAJ
lA63lhloxAKeVL91/P2aZMKyZlxcdXv1429Y5c596K+M34Uhw0Kr//O2GMnSaXEA
OuuSFJhAn1AwG2wzebb+b9YFPe2YJR+B+OGReM0CgYB9l2tPi8PP0PkF6Gdt4j8S
jhDPkKz81myZrer5zZmDX5vDEFLPPHSTrErJOzNeWiaihNowiD5/eJ4OiXlTD+Yp
BLiI0Vxl8eBYbh0Zyj/JnZzDH4GMy7GqVuegzyiWFZlFrRwBD213rsJoCdCZ0A8h
LQB/BrwZPRKQ5aCRzOQ1jA==
-----END PRIVATE KEY-----
`;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = pathToFileURL(join(root, "src", "server.mjs")).href;
const clientScript = `
  import plugin from ${JSON.stringify(entry)};
  const tools = new Map();
  let localAccess = false;
  const ctx = {
    options: {}, location: { directory: process.env.FIXTURE_DIR },
    rpc: { async register() {} },
    tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool); } }); } },
    session: {
      async get() { localAccess = true; throw new Error("LOCAL_STORE_FALLBACK"); },
      async hook() {},
    },
  };
  let result;
  try {
    await plugin.setup(ctx);
    const work = tools.get("waystation_work");
    if (!work) throw new Error("work tool not registered");
    result = { phase: "work", ...(await work.execute({}, { sessionID: "fixture" })) };
  } catch (error) {
    result = { phase: "setup", error: error.message };
  }
  console.log(JSON.stringify({ ...result, localAccess }));
`;

function runClient(env) {
  return new Promise((resolveClient, reject) => {
    const clean = { ...process.env };
    for (const name of Object.keys(clean)) {
      if (name.startsWith("WAYSTATION_") || ["NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "GIT_DIR", "GIT_WORK_TREE"].includes(name)) delete clean[name];
    }
    const child = spawn(process.execPath, ["--input-type=module", "-e", clientScript], {
      cwd: root, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 10000);
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0, `client subprocess failed: ${stderr}`);
        resolveClient(JSON.parse(stdout));
      } catch (error) { reject(error); }
    });
  });
}

function runObservationCli(url, env = {}) {
  return new Promise((resolveClient, reject) => {
    const clean = { ...process.env };
    for (const name of Object.keys(clean)) {
      if (name.startsWith("WAYSTATION_") || ["NODE_OPTIONS", "NODE_EXTRA_CA_CERTS",
        "NODE_TLS_REJECT_UNAUTHORIZED", "GIT_DIR", "GIT_WORK_TREE"].includes(name)) delete clean[name];
    }
    const child = spawn(process.execPath, [
      join(root, "bin", "waystation.mjs"), "observation", "--service-url", url, "--service-project", "alpha",
      "create", "--project", "alpha", "--text", "HTTPS observation",
    ], { cwd: root, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 10000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`CLI terminated by ${signal}: ${stderr}`));
      else resolveClient({ code, stdout, stderr });
    });
  });
}

test("plugin HTTPS transport uses trusted TLS and fails closed", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "waystation-https-"));
  const caFile = join(dir, "ca.pem");
  writeFileSync(caFile, cert);
  const requests = [];
  const server = createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/v1/observation/create" ? {
        id: "alpha-abc", project: "alpha", name: "HTTPS observation", status: "observation",
        revision: "a".repeat(64), type: "task", parent: null, blocked_by: [], priority: null,
        description: "", notes: "", ready: false,
      } : {
        project: "alpha", inProgress: [],
        ready: [{ id: "alpha-1", name: "HTTPS authority work", priority: null, blocked: false }],
      }));
    });
  });
  t.after(async () => {
    try {
      if (server.listening) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const url = `https://127.0.0.1:${server.address().port}`;
  const base = { WAYSTATION_URL: url, WAYSTATION_PROJECT: "alpha", FIXTURE_DIR: dir, WAYSTATION_STORE: join(dir, "decoy") };

  await t.test("URL alone selects service mode and posts the explicit project", async () => {
    const result = await runClient({ ...base, NODE_EXTRA_CA_CERTS: caFile });
    assert.equal(result.phase, "work", JSON.stringify(result));
    assert.equal(result.localAccess, false);
    assert.match(result.content, /Project: alpha/);
    assert.match(result.content, /HTTPS authority work/);
    assert.deepEqual(requests, [{ method: "POST", path: "/v1/work", body: { project: "alpha" } }]);
  });

  for (const [name, config] of [
    ["plaintext HTTP", { WAYSTATION_URL: url.replace("https:", "http:") }],
    ["non-HTTPS scheme", { WAYSTATION_URL: url.replace("https:", "ftp:") }],
    ["contradictory local mode", { WAYSTATION_MODE: "local" }],
    ["dual transports", { WAYSTATION_SOCKET: join(dir, "socket") }],
    ["missing explicit project", { WAYSTATION_PROJECT: "" }],
  ]) {
    await t.test(`rejects ${name}`, async () => {
      const before = requests.length;
      const result = await runClient({ ...base, ...config, NODE_EXTRA_CA_CERTS: caFile });
      assert.equal(result.phase, "setup", JSON.stringify(result));
      assert.match(result.error, /url|https|transport|conflict|project|socket/i);
      assert.equal(result.localAccess, false);
      assert.equal(requests.length, before);
    });
  }

  for (const socket of ["", "   "]) {
    for (const withUrl of [true, false]) {
      await t.test(`rejects ${socket ? "whitespace" : "blank"} socket ${withUrl ? "with" : "without"} HTTPS URL`, async () => {
        const before = requests.length;
        const result = await runClient({
          ...base, WAYSTATION_URL: withUrl ? url : undefined, WAYSTATION_SOCKET: socket,
          NODE_EXTRA_CA_CERTS: caFile,
        });
        assert.equal(result.phase, "setup", JSON.stringify(result));
        assert.match(result.error, /socket|transport|conflict/i);
        assert.equal(result.localAccess, false);
        assert.equal(requests.length, before);
      });
    }
  }

  for (const insecureEnv of [false, true]) {
    await t.test(`untrusted certificate fails without local fallback${insecureEnv ? " even with ambient TLS verification disabled" : ""}`, async () => {
      const before = requests.length;
      const result = await runClient({
        ...base, ...(insecureEnv ? { NODE_TLS_REJECT_UNAUTHORIZED: "0" } : {}),
      });
      if (result.phase === "setup" && insecureEnv) {
        assert.match(result.error, /tls|certificate|verification|NODE_TLS_REJECT_UNAUTHORIZED/i);
      } else {
        assert.equal(result.phase, "work", JSON.stringify(result));
        assert.match(result.content, /cannot read work|failed|error/i);
        assert.match(result.content, /certificate|cert|self.signed|issuer|tls/i);
        assert.doesNotMatch(result.content, /LOCAL_STORE_FALLBACK|HTTPS authority work/);
      }
      assert.equal(result.localAccess, false);
      assert.equal(requests.length, before);
    });
  }

  await t.test("observation write reports untrusted TLS, not an unknown write outcome", async () => {
    const before = requests.length;
    const store = join(dir, "observation-decoy");
    const result = await runObservationCli(url, { WAYSTATION_STORE: store });
    assert.notEqual(result.code, 0, result.stdout);
    assert.match(result.stderr, /certificate|cert|self.signed|issuer|tls/i);
    assert.doesNotMatch(result.stderr, /unknown|re-?read.*retr/i);
    assert.equal(requests.length, before);
    assert.equal(existsSync(store), false);
  });

  await t.test("explicit observation service arguments use verified HTTPS", async () => {
    const before = requests.length;
    const store = join(dir, "observation-decoy");
    const result = await runObservationCli(url, { NODE_EXTRA_CA_CERTS: caFile, WAYSTATION_STORE: store });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).name, "HTTPS observation");
    assert.deepEqual(requests.slice(before), [{
      method: "POST", path: "/v1/observation/create",
      body: { project: "alpha", text: "HTTPS observation" },
    }]);
    assert.equal(existsSync(store), false);
  });
});
