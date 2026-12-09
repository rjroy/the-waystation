import { accessSync, closeSync, constants, lstatSync, openSync, readSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";

// Resolve the OpenCode host binary installed on this machine. Tests target
// whatever version is installed, not a declared range: OPENCODE_HOST_BIN
// overrides; otherwise walk PATH for `opencode`. Symlinks and mise's
// aube-bin-shim wrappers are followed to the real executable, because the
// TUI harness ro-binds the binary alone into a minimal sandbox.
export function resolveHostBin() {
  if (process.env.OPENCODE_HOST_BIN) return process.env.OPENCODE_HOST_BIN;
  for (const entry of (process.env.PATH ?? "").split(":")) {
    if (!entry) continue;
    const candidate = join(entry, "opencode");
    let stat;
    try {
      stat = lstatSync(candidate);
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    return realizeExecutable(candidate);
  }
  throw new Error("OpenCode host binary not found on PATH; set OPENCODE_HOST_BIN to the opencode executable");
}

function realizeExecutable(path) {
  let current = path;
  for (let hop = 0; hop < 40; hop++) {
    let stat;
    try { stat = lstatSync(current); } catch { break; }
    if (!stat.isSymbolicLink()) break;
    const target = readlinkSync(current);
    current = target.startsWith("/") ? target : join(dirname(current), target);
  }
  return shimTarget(current) ?? current;
}

// A mise aube-bin-shim is a small sh wrapper that declares its exec target
// in a header comment; follow it to the self-contained binary.
function shimTarget(path) {
  let head;
  try { head = readHead(path); } catch { return null; }
  const match = head.match(/^#\s*aube-bin-shim\s+v\d+\s+target=(\S+)\s*$/m);
  if (!match) return null;
  const target = join(dirname(path), match[1]);
  try { accessSync(target, constants.X_OK); return target; } catch { return null; }
}

function readHead(path, bytes = 512) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally { closeSync(fd); }
}

// "opencode v2.4.5" -> "2.4.5"; throws on unexpected output.
export function parseHostVersion(text) {
  const match = String(text).trim().match(/^opencode v(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  if (!match) throw new Error(`unexpected OpenCode version output: ${text}`);
  return match[1];
}