#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, win32 } from "node:path";
import { gzipSync } from "node:zlib";
import { installedHerdrRouting, layoutPath, managedMods, planHerdrLayout } from "./waystation-herdr.mjs";
import { cleanAbsolute, validClientService } from "./waystation-install.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const hash = /^[a-f0-9]{64}$/;
const maxFile = 8 * 1024 * 1024;
const maxPayload = 24 * 1024 * 1024;
const chunkSize = 48 * 1024;
const adapter = "app/bin/waystation-herdr.mjs";
const adapterModules = new Set([
  adapter,
  ...["creation-client", "dashboard-assets", "dashboard-assets-windows", "dashboard-client", "dashboard-document", "dashboard-figures",
    "github-repository", "issue-list", "knowledge-transaction", "magazine-document", "magazine-png", "project-records", "service-client", "wick-model"]
    .map(name => `app/src/${name}.mjs`),
]);
const worker = readFileSync(new URL("./waystation-herdr-remote-worker.cjs", import.meta.url), "utf8");

function inputs([operation, ...args]) {
  const required = {
    plan: ["machine", "artifact"],
    apply: ["machine", "artifact", "approve"],
    verify: ["machine", "receipt"],
    rollback: ["machine", "receipt"],
  };
  const flags = Object.hasOwn(required, operation) ? required[operation] : [];
  const usage = "Usage: waystation-herdr-remote.mjs <plan|apply> --machine NAME --artifact ABS_DIR " +
    "[--profile NATIVE_PATH] [--approve DIGEST]; <verify|rollback> --machine NAME [--profile NATIVE_PATH] --receipt ID";
  const options = {};
  if (!flags.length || args.length % 2) throw new Error(usage);
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    const name = flag.slice(2);
    if (!flag.startsWith("--") || ![...flags, "profile"].includes(name) || Object.hasOwn(options, name) ||
        !value || value.startsWith("--") || /[\x00-\x1f\x7f]/.test(value)) throw new Error(usage);
    options[name] = value;
  }
  if (flags.some(flag => !options[flag]) || (options.artifact && !cleanAbsolute(options.artifact)) ||
      (options.approve && !hash.test(options.approve)) || (options.receipt && !hash.test(options.receipt))) {
    throw new Error(usage);
  }
  return { operation, ...options };
}

function discover(name) {
  const reply = spawnSync("hc", ["machine", "ls"], { encoding: "utf8", timeout: 10_000 });
  if (reply.error || reply.status !== 0) throw new Error("Cannot discover connected Herdr machines through hc.");
  const { machines } = JSON.parse(reply.stdout);
  const matches = machines?.filter(machine => machine.name === name || machine.id === name);
  const machine = matches?.length === 1 ? matches[0] : null;
  if (machine?.state !== "connected" ||
      ![machine.id, machine.name, machine.host, machine.target, machine.version].every(field =>
        typeof field === "string" && field.length && !/[\x00-\x1f\x7f]/.test(field))) {
    throw new Error("Expected one connected Herdr machine with an unambiguous identity and target.");
  }
  const { id, host, target } = machine;
  return { name, identity: { id, host, target } };
}

function connection(options) {
  const { name, identity: machine } = discover(options.machine);
  return (operation, data = {}) => {
    // The fixed bootstrap and data both go through stdin, never through a shell or argv.
    const request = JSON.stringify({ operation, machine, profile: options.profile, ...data });
    const result = spawnSync("hc", ["exec", "--on", name, "-i", "--", "node", "-"], {
      input: `${worker}\nrun(${request});\n`,
      encoding: "utf8",
      maxBuffer: 2 * maxFile,
      timeout: 120_000,
    });
    let reply;
    try { reply = JSON.parse(result.stdout); } catch { /* A lost transport can leave no valid reply. */ }
    if (result.error || result.status !== 0 || !reply || typeof reply.ok !== "boolean") {
      const response = result.stderr?.trim().slice(0, 500);
      const receipt = data.plan?.digest ?? data.receipt;
      const recover = operation === "apply" || operation === "rollback"
        ? ` Outcome unknown; inspect with verify --receipt ${receipt}. Do not replay.` +
          (data.payload ? ` Remote scratch transfer: ${data.payload.transfer}.` : "") : "";
      throw new Error(`hc ${operation} did not return a complete worker reply.${recover}${response ? ` ${response}` : ""}`);
    }
    if (!reply.ok) throw new Error(reply.error);
    return reply.result;
  };
}

function artifactFile(artifact, relative) {
  const path = join(artifact, relative);
  for (let dir = dirname(path); dir !== "/"; dir = dirname(dir)) {
    if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a real staged directory: ${dir}`);
  }
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxFile) || (stat.mode & 0o7022n) !== 0n) {
    throw new Error(`Expected a bounded staged regular file with safe mode: ${path}`);
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (stat.dev !== opened.dev || stat.ino !== opened.ino || stat.ctimeNs !== opened.ctimeNs) {
      throw new Error(`Staged file changed during inspection: ${path}`);
    }
    const bytes = readFileSync(fd);
    if (fstatSync(fd, { bigint: true }).ctimeNs !== opened.ctimeNs || BigInt(bytes.length) !== opened.size) {
      throw new Error(`Staged file changed during inspection: ${path}`);
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function adapterClosure(artifact) {
  const files = new Map();
  function visit(path) {
    if (files.has(path)) return;
    if (!adapterModules.has(path)) throw new Error(`Unsupported Herdr adapter dependency: ${path}`);
    const bytes = artifactFile(artifact, path);
    files.set(path, bytes);
    const source = bytes.toString("utf8");
    if (/\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\(/.test(source)) {
      throw new Error(`Dynamic imports are not supported in ${path}.`);
    }
    // Parse, but neither link nor evaluate, the staged code. Use a child so
    // callers don't have to enable experimental VM modules on the controller.
    const parsed = spawnSync(process.execPath, ["--no-warnings", "--experimental-vm-modules", "-e",
      `const fs = require("node:fs");
       const mod = new (require("node:vm").SourceTextModule)(fs.readFileSync(0, "utf8"));
       console.log(JSON.stringify(mod.moduleRequests?.map(request => request.specifier) ?? mod.dependencySpecifiers));`,
    ], { input: bytes, encoding: "utf8", timeout: 5_000 });
    if (parsed.error || parsed.status !== 0) throw new Error(`Cannot inspect staged adapter module: ${path}`);
    for (const specifier of JSON.parse(parsed.stdout)) {
      if (isBuiltin(specifier)) continue;
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        throw new Error(`Unsupported Herdr adapter dependency: ${specifier}`);
      }
      visit(posix.join(posix.dirname(path), specifier));
    }
  }
  visit(adapter);
  return new Map([...files].sort(([a], [b]) => a.localeCompare(b, "en")));
}

function release(artifact) {
  const pkg = JSON.parse(artifactFile(artifact, "app/package.json").toString("utf8"));
  if (pkg.name !== "the-waystation" ||
      typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(pkg.version)) {
    throw new Error("Expected a staged the-waystation release with a package version.");
  }
  const files = adapterClosure(artifact);
  for (const path of [...managedMods, layoutPath]) files.set(path, artifactFile(artifact, `herdr/${path}`));
  const content = sha256(JSON.stringify([...files].map(([path, bytes]) => [path, sha256(bytes)])));
  return { version: pkg.version, content, files };
}

function prepare(remote, artifact) {
  const { version, content, files } = release(artifact);
  const releaseKey = `${version}-${content}`;
  const paths = [...files.keys()];
  const snapshot = remote("snapshot", { releaseKey, paths });
  const { identity, profile, releaseRoot, files: preimages, layout, preference } = snapshot;
  const native = identity.platform === "win32" ? win32 : posix;
  const path = native.join(profile, layoutPath);
  if (!layout) throw new Error(`Expected an installed Waystation layout: ${path}`);
  const routing = installedHerdrRouting(layout, path);
  if (!validClientService(routing) || !native.isAbsolute(routing.command) ||
      /[\x00-\x1f\x7f]/.test(routing.command) ||
      !Array.isArray(routing.args) || routing.args.length !== 1 || !native.isAbsolute(routing.args[0]) ||
      /[\x00-\x1f\x7f]/.test(routing.args[0]) ||
      Object.keys(routing).some(key => !["command", "args", "url", "project"].includes(key))) {
    throw new Error("Expected existing native Waystation Node routing and an explicit HTTPS origin.");
  }
  const service = { ...routing, args: [native.join(releaseRoot, adapter)] };
  const plannedLayout = planHerdrLayout({
    before: layout, path, source: files.get(layoutPath).toString("base64"),
    sourcePath: join(artifact, "herdr", layoutPath), waystationService: service,
  });
  files.set(layoutPath, Buffer.from(plannedLayout, "base64"));
  const entries = [...files].map(([relative, bytes]) => {
    const after = sha256(bytes);
    const before = preimages[relative]?.hash ?? null;
    const mode = preimages[relative]?.mode ?? 0o600;
    if (relative.startsWith("app/") && before !== null && before !== after) {
      throw new Error(`Content-addressed release has drifted: ${native.join(releaseRoot, relative)}`);
    }
    return { relative, before, after, mode };
  });
  const intent = { identity, profile, releaseKey, releaseRoot, service, previousService: routing, preference, entries };
  const plan = remote("attempt", { intent });
  const { digest } = plan;
  const changes = entries.filter(entry => entry.before !== entry.after)
    .map(({ relative, before, after }) => ({
      path: native.join(relative.startsWith("app/") ? releaseRoot : profile, relative), before, after,
    }));
  return { plan, files, result: { digest, changes, receipt: digest } };
}

function apply(remote, plan, files) {
  const changes = plan.intent.entries.filter(entry => entry.before !== entry.after);
  const input = Buffer.from(JSON.stringify(changes.map(({ relative }) => [relative, files.get(relative).toString("base64")])));
  if (input.length > maxPayload) throw new Error("Changed Herdr payload exceeds the transfer limit.");
  const compressed = gzipSync(input);
  const transfer = randomUUID();
  const count = Math.ceil(compressed.length / chunkSize);
  const payload = { transfer, count, digest: sha256(compressed) };
  let handedOff = false;
  try {
    for (let index = 0; index < count; index++) {
      const bytes = compressed.subarray(index * chunkSize, (index + 1) * chunkSize);
      remote("chunk", { transfer, count, index, bytes: bytes.toString("base64"), digest: sha256(bytes) });
    }
    handedOff = true;
    return remote("apply", { plan, payload });
  } finally {
    if (!handedOff) {
      try { remote("cleanup", { transfer }); }
      catch (error) { console.error(`Remote transfer ${transfer} cleanup was not confirmed: ${error.message}`); }
    }
  }
}

function main() {
  if (process.platform !== "linux") throw new Error("Run the Herdr remote controller on Linux.");
  const options = inputs(process.argv.slice(2));
  const remote = connection(options);
  if (options.receipt) return remote(options.operation, { receipt: options.receipt });
  const { plan, files, result } = prepare(remote, options.artifact);
  if (options.operation === "plan") return result;
  if (options.approve !== plan.digest) {
    throw new Error("Approval does not match the current machine, release, managed preimages or service preference. Plan again and review.");
  }
  return { ...result, ...apply(remote, plan, files) };
}

try {
  console.log(JSON.stringify(main()));
} catch (error) {
  console.error(`waystation-herdr-remote: ${error.message}`);
  process.exitCode = 1;
}
