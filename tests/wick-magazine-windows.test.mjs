// Native acceptance: on a disposable, non-elevated Windows profile with Node
// and Windows PowerShell, set WS_WINDOWS_TEST_ROOT to an existing disposable
// local NTFS directory, then run:
//   node --test tests/wick-magazine-windows.test.mjs
// Use local OpenSSL or set WS_WICK_LOOPBACK_CERT and WS_WICK_LOOPBACK_KEY to
// absolute PEM paths for a throwaway, self-signed 127.0.0.1-only test certificate
// (validity period at most seven days) and its matching private key.
// No real Herdr profile, service, or outside network is used.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  addMagazineIllustration, fixturePng, magazineAddress, magazineBundle, magazineReaderPage,
} from "./herdr-wick-magazine-fixtures.mjs";
import { startHttpsFixture } from "./https-fixture.mjs";

const exec = promisify(execFile);
const adapter = fileURLToPath(new URL("../bin/waystation-herdr.mjs", import.meta.url));
const nativeWindows = process.platform === "win32";
const winOnly = { skip: !nativeWindows && "Native Windows filesystem and ACLs required", timeout: 90_000 };
const assetPattern = /^wick-assets\/[0-9a-f]{64}\.png$/;

async function powershell(command, path, sandbox) {
  const executable = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await exec(executable, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${command}`,
  ], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
      HOME: sandbox, USERPROFILE: sandbox, APPDATA: join(sandbox, "roaming"), LOCALAPPDATA: join(sandbox, "local"),
      TMP: sandbox, TEMP: sandbox, TMPDIR: sandbox, POWERSHELL_TELEMETRY_OPTOUT: "1", WS_FIXTURE_TARGET: path,
    },
    timeout: 10_000, windowsHide: true,
  });
  return stdout.trim();
}

async function restrictScratch(path) {
  return powershell(`
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath $env:WS_FIXTURE_TARGET -AclObject $acl
    $sid.Value
  `, path, path);
}

async function assertPrivate(f, path) {
  const acl = JSON.parse(await powershell(`
    $acl = Get-Acl -LiteralPath $env:WS_FIXTURE_TARGET
    $sids = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) |
      Where-Object { $_.AccessControlType -eq 'Allow' } |
      ForEach-Object { $_.IdentityReference.Value })
    @{ owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; allowed = $sids } |
      ConvertTo-Json -Compress
  `, path, f.path));
  assert.equal(acl.owner, f.userSid, `${path} is owned by the desktop user`);
  assert.ok(acl.allowed.includes(f.userSid));
  const trusted = new Set([f.userSid, "S-1-5-18", "S-1-5-32-544"]); // SYSTEM and local administrators
  assert.ok(acl.allowed.every(sid => trusted.has(sid)), `unexpected allow ACEs on ${path}: ${acl.allowed}`);
}

async function scratch(t) {
  let parent = "/tmp/opencode";
  if (nativeWindows) {
    parent = process.env.WS_WINDOWS_TEST_ROOT;
    assert.ok(parent && /^[A-Za-z]:\\/.test(parent) && resolve(parent) === parent && parent !== parse(parent).root,
      "Set WS_WINDOWS_TEST_ROOT to a canonical local-drive scratch directory, not a drive root or UNC path");
    assert.equal((await realpath(parent)).toLowerCase(), parent.toLowerCase(), "scratch parent cannot redirect through a reparse point");
    for (let part = parent; part !== parse(part).root; part = dirname(part)) {
      const stat = await lstat(part);
      assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), `scratch path component must be a real directory: ${part}`);
    }
  }
  const path = await mkdtemp(join(parent, "ws-wick-win-"));
  const disposers = [];
  t.after(async () => {
    try {
      for (const dispose of disposers.reverse()) await dispose();
    } finally {
      await rm(path, { recursive: true, force: true });
      await assert.rejects(lstat(path), { code: "ENOENT" });
    }
  });
  const userSid = nativeWindows ? await restrictScratch(path) : undefined;
  return { path, userSid, after: callback => disposers.push(callback) };
}

async function startLoopback(run, handler) {
  const certPath = process.env.WS_WICK_LOOPBACK_CERT;
  const keyPath = process.env.WS_WICK_LOOPBACK_KEY;
  if (certPath === undefined && keyPath === undefined) return startHttpsFixture(run, run.path, { handler });
  assert.ok(certPath && keyPath && isAbsolute(certPath) && isAbsolute(keyPath),
    "Set both WS_WICK_LOOPBACK_CERT and WS_WICK_LOOPBACK_KEY to absolute test-only PEM paths");
  let cert, key;
  try {
    cert = new X509Certificate(await readFile(certPath));
    if (cert.subject !== cert.issuer || !cert.verify(cert.publicKey) ||
        cert.subjectAltName !== "IP Address:127.0.0.1" ||
        cert.validToDate - cert.validFromDate > 7 * 24 * 60 * 60_000 ||
        cert.validFromDate.getTime() > Date.now() || cert.validToDate.getTime() <= Date.now()) {
      throw new Error("Not a throwaway loopback certificate");
    }
    key = createPrivateKey(await readFile(keyPath));
    if (!cert.checkPrivateKey(key)) throw new Error("Mismatched key");
  } catch {
    throw new Error("Could not load a current, short-lived, self-signed 127.0.0.1-only test certificate and matching key");
  }
  // Trust only the validated certificate in the adapter child. Keep the key in
  // memory and do not copy it into the test profile or pass it to the adapter.
  const caFile = join(run.path, "loopback-ca.pem");
  await writeFile(caFile, cert.toString(), { mode: 0o600, flag: "wx" });
  const server = createServer({ cert: cert.toString(), key: key.export({ type: "pkcs8", format: "pem" }) }, handler);
  run.after(() => server.listening
    ? new Promise((done, fail) => server.close(error => error ? fail(error) : done()))
    : undefined);
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  return { url: `https://127.0.0.1:${server.address().port}`, caFile };
}

async function fixture(t, { defaultProfile = false } = {}) {
  const run = await scratch(t);
  const home = join(run.path, "home");
  const profile = defaultProfile ? join(home, ".config", "herdr-app") : join(home, "Herdr fixture");
  const assets = join(profile, "wick-assets");
  const tmp = join(run.path, "tmp");
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await mkdir(tmp, { mode: 0o700 });

  const bundle = magazineBundle();
  const png = fixturePng();
  const cover = addMagazineIllustration(bundle, 0, { bytes: png });
  // Same raster bytes, distinct page address. Releasing one must not release the other.
  const story = addMagazineIllustration(bundle, 3, { bytes: png });
  const address = magazineAddress(cover);
  const requests = [];
  let replyWith;
  const { url, caFile } = await startLoopback(run, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push({ method: req.method, path: req.url, body });
    const match = [cover, story].find(page => Object.entries(magazineAddress(page))
      .every(([key, value]) => body[key] === value));
    const result = replyWith ?? (match && !Object.hasOwn(body, "project")
      ? { status: 200, body: match } : { status: 404, body: { error: "edition_unavailable" } });
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });

  async function invoke(operation, { params = address, project, root = defaultProfile ? null : profile, simulatedWindows = false } = {}) {
    const args = [adapter, JSON.stringify({ url, project, operation, params })];
    if (simulatedWindows) {
      // Change platform selection only in this child, keeping its filesystem
      // real. A POSIX profile must not become an approved Windows cache.
      const preload = `import "node:path"; Object.defineProperty(process, "platform", { value: "win32" });`;
      args.unshift(`--import=data:text/javascript,${encodeURIComponent(preload)}`);
    }
    const { stdout, stderr } = await exec(process.execPath, args, {
      cwd: run.path, windowsHide: true, timeout: 12_000,
      env: {
        PATH: process.env.PATH,
        ...(nativeWindows ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot } : {}),
        HOME: home, USERPROFILE: home, APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "local"),
        TMP: tmp, TEMP: tmp, TMPDIR: tmp,
        XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
        XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"), XDG_RUNTIME_DIR: tmp,
        ...(root === null ? {} : { HERDR_APP_HOME: root }), NODE_EXTRA_CA_CERTS: caFile,
      },
    });
    assert.ok(stdout.trim(), stderr);
    return JSON.parse(stdout);
  }
  return {
    ...run, profile, assets, cover, story, png, address, requests, invoke,
    setResponse: value => { replyWith = value; },
  };
}

const lookup = body => ({ method: "POST", path: "/v1/wick/magazine/page", body });
function accepted(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.result;
}
function refused(reply, code) {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error.code, code);
  assert.equal(reply.result, undefined);
}

async function verifyRaster(f, result, page = f.cover) {
  assert.deepEqual(magazineAddress(result), magazineAddress(page));
  assert.deepEqual(result.scope, page.scope);
  assert.equal(result.releasable, true);
  assert.deepEqual(result.assets, []);
  assert.equal(result.illustration.digest, page.illustration.digest);
  assert.match(result.illustration.path, assetPattern, "return a Herdr profile-relative path, never a native absolute path");
  const filename = join(f.profile, result.illustration.path);
  const stat = await lstat(filename);
  assert.ok(stat.isFile() && !stat.isSymbolicLink());
  assert.equal(stat.nlink, 1);
  assert.deepEqual(await readFile(filename), f.png);
  return filename;
}

test("Windows adapter installs private PNGs, reauthorizes warm reads, and releases only the exact page", winOnly, async t => {
  const f = await fixture(t);
  assert.deepEqual(accepted(await f.invoke("magazine.page")), magazineReaderPage(f.cover));
  const cold = accepted(await f.invoke("magazine.graphics"));
  const coverFile = await verifyRaster(f, cold);
  await assertPrivate(f, f.assets);
  await assertPrivate(f, coverFile);
  assert.deepEqual(accepted(await f.invoke("magazine.graphics")), cold, "reuse a verified warm file");
  assert.deepEqual(f.requests, [lookup(f.address), lookup(f.address), lookup(f.address)]);

  const storyAddress = magazineAddress(f.story);
  const storyFile = await verifyRaster(f, accepted(await f.invoke("magazine.graphics", { params: storyAddress })), f.story);
  assert.notEqual(storyFile, coverFile, "identical PNG bytes on another page must have separate ownership");
  assert.deepEqual((await readdir(f.assets)).sort(), [basename(coverFile), basename(storyFile)].sort());
  const wrongDigest = { ...f.address, digest: "f".repeat(64) };
  refused(await f.invoke("magazine.graphics", { params: wrongDigest }), "edition_unavailable");
  refused(await f.invoke("magazine.graphics", { project: "alpha" }), "edition_unavailable");
  assert.deepEqual(f.requests.slice(-2), [lookup(wrongDigest), lookup({ ...f.address, project: "alpha" })]);
  assert.deepEqual(await readFile(coverFile), f.png, "another selector or digest cannot evict the authorized file");

  const reads = f.requests.length;
  accepted(await f.invoke("magazine.releaseGraphics"));
  assert.equal(f.requests.length, reads, "release is local to the originating authority and exact page");
  await assert.rejects(lstat(coverFile), { code: "ENOENT" });
  assert.deepEqual(await readFile(storyFile), f.png);

  const active = await verifyRaster(f, accepted(await f.invoke("magazine.graphics")));
  const stale = new Date(Date.now() - 2 * 60 * 60_000);
  await utimes(storyFile, stale, stale);
  accepted(await f.invoke("dashboard.sweepGraphics", { params: {} }));
  assert.deepEqual(await readdir(f.assets), [basename(active)], "the Windows idle sweep removes only stale raster files");
  assert.deepEqual(await readFile(active), f.png);
  assert.equal(f.requests.length, reads + 1, "the sweep did not perform a remote lookup");
});

test("Windows adapter finds the Herdr home default but does not fall back from an invalid override", winOnly, async t => {
  const f = await fixture(t, { defaultProfile: true });
  const relative = "home\\.config\\herdr-app";
  const driveRelative = `${parse(f.path).root.slice(0, 2)}${relative}`;
  for (const root of [relative, driveRelative, `${f.profile}\\..\\herdr-app`]) {
    refused(await f.invoke("magazine.graphics", { root }), "graphics_unavailable");
    await assert.rejects(lstat(f.assets), { code: "ENOENT" });
  }
  const file = await verifyRaster(f, accepted(await f.invoke("magazine.graphics")));
  await assertPrivate(f, file);
  assert.deepEqual(f.requests.at(-1), lookup(f.address));
});

test("Windows adapter refuses corrupt wire bytes, local tampering, and revoked warm-cache reads", winOnly, async t => {
  const f = await fixture(t);
  f.setResponse({ status: 200, body: {
    ...f.cover, illustrationBytes: fixturePng({ tone: 37 }).toString("base64"),
  } });
  refused(await f.invoke("magazine.graphics"), "edition_unavailable");
  await assert.rejects(lstat(f.assets), { code: "ENOENT" });
  f.setResponse({ status: 200, body: f.story });
  refused(await f.invoke("magazine.graphics"), "edition_unavailable");
  await assert.rejects(lstat(f.assets), { code: "ENOENT" });
  f.setResponse(undefined);

  const file = await verifyRaster(f, accepted(await f.invoke("magazine.graphics")));
  const tamper = Buffer.alloc(f.png.length, 7);
  await writeFile(file, tamper);
  refused(await f.invoke("magazine.graphics"), "graphics_unavailable");
  assert.deepEqual(await readFile(file), tamper, "do not use or overwrite a tampered file");
  assert.deepEqual(await readdir(f.assets), [basename(file)], "rejection leaves no partial writes");

  accepted(await f.invoke("magazine.releaseGraphics"));
  const warm = await verifyRaster(f, accepted(await f.invoke("magazine.graphics")));
  f.setResponse({ status: 404, body: { error: "edition_unavailable" } });
  refused(await f.invoke("magazine.graphics"), "edition_unavailable");
  assert.deepEqual(f.requests, Array.from({ length: 6 }, () => lookup(f.address)));
  await assert.rejects(lstat(warm), { code: "ENOENT" });
});

test("Windows adapter refuses directory junctions and a linked warm asset without touching their targets", winOnly, async t => {
  const f = await fixture(t);
  const outside = join(f.path, "outside profile");
  await mkdir(outside);
  const sentinel = join(outside, "untouched.txt");
  await writeFile(sentinel, "outside cache");
  const linkedProfile = join(f.path, "profile junction");
  await symlink(outside, linkedProfile, "junction");
  refused(await f.invoke("magazine.graphics", { root: linkedProfile }), "graphics_unavailable");
  assert.deepEqual(await readdir(outside), [basename(sentinel)]);

  await symlink(outside, f.assets, "junction");
  refused(await f.invoke("magazine.graphics"), "graphics_unavailable");
  refused(await f.invoke("dashboard.sweepGraphics", { params: {} }), "graphics_unavailable");
  assert.deepEqual(await readdir(outside), [basename(sentinel)]);
  await rm(f.assets);

  const file = await verifyRaster(f, accepted(await f.invoke("magazine.graphics")));
  const external = join(outside, "same bytes.png");
  await writeFile(external, f.png);
  await rm(file);
  // A hard link needs no Developer Mode privilege, and matching bytes alone
  // must not make a file with a second name safe to hand to Herdr.
  await link(external, file);
  refused(await f.invoke("magazine.graphics"), "graphics_unavailable");
  assert.equal((await lstat(file)).nlink, 2);
  assert.deepEqual(await readFile(external), f.png);
  assert.equal(await readFile(sentinel, "utf8"), "outside cache");
});

test("the Linux adapter accepts only a safe local profile and cannot reuse it under simulated Windows rules", {
  skip: process.platform !== "linux" && "Linux platform-injection control", timeout: 25_000,
}, async t => {
  const f = await fixture(t);
  const file = await verifyRaster(f, accepted(await f.invoke("magazine.graphics")));
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  const alias = join(f.path, "linked profile");
  await symlink(f.profile, alias, "dir");
  refused(await f.invoke("magazine.graphics", { root: alias }), "graphics_unavailable");
  assert.deepEqual(await readFile(file), f.png, "a symlinked profile cannot touch the genuine cache");
  accepted(await f.invoke("magazine.releaseGraphics"));
  await assert.rejects(lstat(file), { code: "ENOENT" });
  refused(await f.invoke("magazine.graphics", { simulatedWindows: true }), "graphics_unavailable");
  assert.ok(f.requests.length > 0);
  for (const request of f.requests) assert.deepEqual(request, lookup(f.address));
  assert.deepEqual(await readdir(f.assets), [], "the platform override cannot use a Linux cache on the Windows route");
});
