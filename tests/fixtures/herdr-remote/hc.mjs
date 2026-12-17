import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import process from "node:process";

const { env } = process;
const fixture = JSON.parse(readFileSync(env.WS_HERDR_REMOTE_FIXTURE, "utf8"));
const { layout, module, manifest, state, journal, mode, remoteEnv, machine } = fixture;
const [command, ...args] = process.argv.slice(2);

function record(event) {
  appendFileSync(journal, `${JSON.stringify(event)}\n`);
}

function contents(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

if (command === "machine" && args[0] === "ls" && args.slice(1).every(arg => arg === "--json")) {
  record({ event: "discover" });
  console.log(JSON.stringify({ machines: [machine] }));
} else if (command === "ls" && args.length === 1 && args[0] === "--json") {
  const fault = contents(mode);
  record({ event: "terminals", fault });
  const terminal = { address: fault === "terminal-gone" ? "test-desktop:replacement" : "test-desktop:terminal-1",
    state: "live", name: "Existing shell" };
  const inventory = fault === "bad-inventory"
    ? { unexpected: [terminal] }
    : { hidden_finished: 0, machines: [machine], terminals: [terminal] };
  console.log(JSON.stringify(inventory));
} else if (command === "exec") {
  const separator = args.indexOf("--");
  const options = args.slice(0, separator);
  const on = options.indexOf("--on");
  const [executable, ...worker] = args.slice(separator + 1);
  if (separator < 0 || on < 0 || ![machine.name, machine.id].includes(options[on + 1]) ||
      !["node", process.execPath].includes(executable) ||
      options.some((arg, index) => index !== on && index !== on + 1 && !["--stdin", "-i"].includes(arg))) {
    throw new Error(`Unexpected hc exec arguments: ${JSON.stringify(args)}`);
  }
  const before = contents(layout);
  const modEvents = watch(dirname(module), (event, name) => {
    if (name === basename(module) || name === basename(manifest)) {
      record({ event: "mod-write", method: event, name });
    }
  });
  const additionalEvents = fixture.additionalWatches.map(path => watch(dirname(path), (event, name) => {
    if (name === basename(path)) record({ event: "dependency-write", method: event, path });
  }));
  const layoutEvents = watch(dirname(layout), (event, name) => {
    if (name !== basename(layout)) return;
    const current = contents(layout);
    record({ event: "layout-write", method: event, current, module: contents(module), manifest: contents(manifest) });
    if (current !== before && current !== null && contents(state) !== fixture.rewrittenState) {
      writeFileSync(state, fixture.rewrittenState);
    }
  });

  record({ event: "exec", machine: options[on + 1] });
  const childEnv = { ...env, ...remoteEnv };
  const truncate = options.some(arg => arg === "--stdin" || arg === "-i") &&
    existsSync(mode) && readFileSync(mode, "utf8") === "truncate-stdin";
  const input = truncate ? readFileSync(0) : null;
  if (input?.length) {
    writeFileSync(mode, "stdin-truncated");
    record({ event: "stdin-truncated" });
  }
  const flags = contents(mode) === "interrupt-publication" ? ["--require", fixture.interruptHook] : [];
  const child = spawn(process.execPath, [...flags, ...worker], {
    cwd: childEnv.HOME,
    env: childEnv,
    stdio: [truncate ? "pipe" : "inherit", "pipe", "pipe"],
  });
  if (truncate) {
    child.stdin.on("error", error => { if (error.code !== "EPIPE") throw error; });
    child.stdin.end(input.subarray(0, Math.floor(input.length / 2)));
  }
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", chunk => stdout.push(chunk));
  child.stderr.on("data", chunk => stderr.push(chunk));
  child.on("error", error => { throw error; });
  child.on("close", status => {
    // Let an already queued watch event report a layout rename before closing the watch.
    setImmediate(() => {
      modEvents.close();
      for (const watcher of additionalEvents) watcher.close();
      layoutEvents.close();
      if (contents(layout) !== before) record({ event: "layout-worker-exit", pid: child.pid, status });
      if (contents(layout) !== before && existsSync(mode) && readFileSync(mode, "utf8") === "drop-reply") {
        writeFileSync(mode, "reply-dropped");
        record({ event: "reply-dropped" });
        console.error("hc: connection lost after worker completed");
        process.exitCode = 74;
        return;
      }
      process.stdout.write(Buffer.concat(stdout));
      process.stderr.write(Buffer.concat(stderr));
      process.exitCode = status ?? 1;
    });
  });
} else {
  throw new Error(`Unexpected hc command: ${JSON.stringify([command, ...args])}`);
}
