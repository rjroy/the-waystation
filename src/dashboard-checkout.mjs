import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { diff } from "node:util";
import { resolveWickCheckout, resolveWickCheckoutSnapshot } from "./creation-checkouts.mjs";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const descriptor = (fd, name = "") => join("/proc/self/fd", String(fd), name);
const fileLimit = 512 * 1024;
const unavailable = () => { throw new Error("Checkout evidence unavailable"); };
const sensitive = /(?:^|[._-])(?:env|secrets?|credentials?|passwords?|passwd|tokens?|private[-_]?key|id_rsa|id_ecdsa|id_ed25519|pem|key|p12|pfx|jks|kdbx|netrc|npmrc|keystore|sqlite3?|db|log)(?:$|[._-])/i;

export function safePath(path) {
  if (typeof path !== "string" || Buffer.byteLength(path) > 512 ||
      /[\\:%<>`\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]|^~|\.lore\/local(?:\/|$)/u.test(path)) return false;
  const parts = path.split("/");
  return parts.length <= 32 && parts.every((part) => part && part === part.trim() &&
    (!part.startsWith(".") || part === ".github" || part === ".lore") &&
    part !== "node_modules" && !sensitive.test(part));
}

// Anchor every component to an already-open parent, like managed knowledge
// reads. Neither a symlink swap nor a nested repository is a project subpath.
function withDirectory(root, path, action) {
  let fd = root;
  try {
    for (const name of path ? path.split("/") : []) {
      const next = openSync(descriptor(fd, name), directoryFlags);
      if (fd !== root) closeSync(fd);
      fd = next;
      if (lstatSync(descriptor(fd, ".git"), { throwIfNoEntry: false })) unavailable();
    }
    return action(fd);
  } finally { if (fd !== root) closeSync(fd); }
}

function readFile(root, path, limit) {
  const parent = dirname(path);
  return withDirectory(root, parent === "." ? "" : parent, (dir) => {
    const fd = openSync(descriptor(dir, basename(path)), fileFlags);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) unavailable();
      const bytes = Buffer.alloc(Math.min(stat.size, limit));
      const length = readSync(fd, bytes);
      return { bytes: bytes.subarray(0, length), partial: length < stat.size, mode: stat.mode & 0o100 ? "100755" : "100644" };
    } finally { closeSync(fd); }
  });
}

function text({ bytes, partial }) {
  if (bytes.includes(0)) unavailable();
  return new TextDecoder("utf8", { fatal: true }).decode(bytes, { stream: partial });
}

function read(root, { path, startLine = 1 }, redact, observe) {
  if (!eligibleFiles(root).has(path)) return;
  const file = readFile(root, path, fileLimit);
  if (observe) {
    // A partial file cannot supply a reusable whole-file dependency.
    if (file.partial) return;
    observe(createHash("sha256").update(file.bytes).digest("hex"));
  }
  const lines = redact(text(file)).split("\n");
  if (startLine > lines.length) return undefined;
  return lines.slice(startLine - 1, startLine + 99).map((line, i) => `${i + startLine}: ${line}`).join("\n");
}

function discover(root, { path = "", query }, redact, observe) {
  const prefix = path ? `${path}/` : "";
  const results = new Set();
  let entries = 0;
  let remaining = 4 * 1024 * 1024;
  let partial = false;
  for (const name of eligibleFiles(root).keys()) {
    if (!name.startsWith(prefix)) continue;
    const slash = name.indexOf("/", prefix.length);
    const entry = slash < 0 ? name : name.slice(0, slash + 1);
    if (!query && results.has(entry)) continue;
    if (++entries > 1024 || remaining <= 0 || results.size >= 128) { partial = true; break; }
    try {
      const file = readFile(root, name, query ? Math.min(remaining, 64 * 1024) : 0);
      if (observe) observe([name, query ? createHash("sha256").update(file.bytes).digest("hex") : null, file.partial]);
      if (!query) { results.add(entry); continue; }
      remaining -= file.bytes.length;
      if (file.partial) partial = true;
      const lines = redact(text(file)).split("\n");
      const line = lines.findIndex((value) => value.includes(query));
      if (line >= 0) results.add(`${name}:${line + 1}: ${lines[line].slice(0, 512)}`);
    } catch { continue; } // Missing, unsafe or non-text worktree entry.
  }
  if (path && !entries) return;
  return [...(partial ? ["[partial]"] : []), ...[...results].sort()].join("\n");
}

// Use object/index plumbing, never status or a worktree diff. Even a "read"
// of the latter can execute a checkout's clean filter. No user arguments,
// Git environment overrides, pagers, fetches, hooks or external diff drivers.
const gitFlags = [
  "--no-pager", "--no-optional-locks", "--no-replace-objects", "-C", "/proc/self/fd/3",
  "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false",
];

function gitOptions(root, maxBuffer) {
  return {
    stdio: ["ignore", "pipe", "pipe", root], timeout: 900, maxBuffer,
    env: {
      PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
    },
  };
}

function git(root, args, maxBuffer = 2 * 1024 * 1024) {
  const result = spawnSync("git", [...gitFlags, ...args], gitOptions(root, maxBuffer));
  if (result.error || result.signal || result.stderr.length) unavailable();
  if (result.status === 1 && args[0] === "rev-parse") return null;
  if (result.status !== 0) unavailable();
  return result.stdout;
}

function records(root, args) {
  // Preserve even a leading BOM: stripping bytes could admit a different path.
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(git(root, args)).split("\0");
}

// Only this fixed config query sees the profile. Use the verified checkout
// for includeIf.gitdir, but never let a local value mask the account's rule.
function accountExcludes(root) {
  const { XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL } = process.env;
  const HOME = homedir();
  const options = gitOptions(root, 16 * 1024);
  options.env = { ...options.env, HOME, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL };
  const result = spawnSync("git", [...gitFlags, "config", "--includes", "--show-scope",
    "--null", "--type=path", "--get-all", "core.excludesFile"], options);
  if (result.error || result.signal || result.stderr.length) unavailable();
  let excludes = join(XDG_CONFIG_HOME || join(HOME, ".config"), "git", "ignore");
  if (result.status === 1) return excludes;
  const fields = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(result.stdout).split("\0");
  if (result.status !== 0 || fields.pop() !== "" || !fields.length || fields.length % 2) unavailable();
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i] === "global") excludes = fields[i + 1];
    else if (fields[i] !== "local" && fields[i] !== "worktree") unavailable();
  }
  return excludes;
}

function untrackedFiles(root) {
  const args = ["ls-files", "-z", "--others", "--exclude-standard"];
  const paths = records(root, args);
  if (!paths[0]) return [];
  const excludes = accountExcludes(root);
  if (!isAbsolute(excludes)) unavailable();
  if (!lstatSync(excludes, { throwIfNoEntry: false })) return paths;
  // A checkout-local core.excludesFile must not supersede account exclusions,
  // nor can the account setting remove a checkout-local exclusion.
  const allowed = new Set(records(root, ["-c", `core.excludesFile=${excludes}`, ...args]));
  return paths.filter((path) => allowed.has(path));
}

// Git supplies one bounded allowlist for discovery, explicit reads, and Git
// previews. Keep untracked names separate: even tabs are legal filename bytes,
// so a raw untracked name must never be parsed as a staged object record.
function eligibleFiles(root) {
  const files = new Map();
  for (const line of records(root, ["ls-files", "-t", "-z", "--stage", "--cached"])) {
    const match = /^([HSM]) (100[0-7]{3}) ([a-f0-9]{40,64}) ([0-3])\t(.+)$/.exec(line);
    if (!match || !safePath(match[5])) continue;
    const [, tag, indexMode, index, stage, path] = match;
    files.set(path, stage === "0" ? { path, index, indexMode, skipWorktree: tag === "S" } : { path, conflict: true });
  }
  for (const path of untrackedFiles(root)) {
    if (safePath(path) && !files.has(path)) files.set(path, { path, untracked: true });
  }
  return files;
}

const stagedChange = (file) => file.conflict || file.head !== file.index || file.headMode !== file.indexMode;

function inventory(root) {
  const files = eligibleFiles(root);
  if (git(root, ["rev-parse", "--verify", "--quiet", "HEAD"])) {
    for (const line of records(root, ["ls-tree", "-rz", "HEAD"])) {
      const match = /^(100[0-7]{3}) blob ([a-f0-9]{40,64})\t(.+)$/.exec(line);
      if (!match || !safePath(match[3])) continue;
      const [, headMode, head, path] = match;
      // A HEAD-only entry can be a staged deletion with an ignored file now
      // at that path. Record the deletion but never open its replacement.
      files.set(path, { ...files.get(path), path, head, headMode });
    }
  }
  return [...files.values()].sort((a, b) => Number(stagedChange(b)) - Number(stagedChange(a)));
}

function lineChanges(before, after, redact) {
  const oldLines = redact(text({ bytes: before })).split("\n");
  const newLines = redact(text({ bytes: after })).split("\n");
  // Skip the shared prefix before imposing the quadratic diff-work bound.
  let start = 0;
  while (start < oldLines.length && oldLines[start] === newLines[start]) start++;
  const end = start + 512;
  const delta = diff(newLines.slice(start, end), oldLines.slice(start, end))
    .filter(([op]) => op !== 0).map(([op, line]) => `${op > 0 ? "+" : "-"}${line}`);
  if (oldLines.length > end || newLines.length > end || !delta.length) delta.unshift("[partial]");
  return delta;
}

function changes(root, selected, patch, redact, observe) {
  const output = [];
  let remaining = 16 * 1024 * 1024;
  let examined = 0;
  let partial = false;
  const fileMode = git(root, ["config", "--bool", "--default=true", "--get", "core.filemode"]).toString().trim() === "true";
  for (const entry of inventory(root)) {
    const { path, head, headMode, index, indexMode, untracked, skipWorktree } = entry;
    if (selected && path !== selected) continue;
    // Sparse paths have no expected worktree copy. Compare the index directly
    // with HEAD, so absent files aren't deletions and staged edits still show.
    if (skipWorktree && !stagedChange(entry)) continue;
    if (++examined > 1024 || remaining <= 0 || output.length >= (patch ? 8 : 128)) { partial = true; break; }
    if (observe) observe(entry);
    if (entry.conflict) { output.push(`unmerged conflict ${path}`); continue; }
    if (!index && head) { output.push(`D ${path}`); continue; }
    if (untracked && patch) continue;
    let hash = index;
    let mode = indexMode;
    let bytes;
    if (!skipWorktree) {
      let file;
      try { file = readFile(root, path, untracked ? 0 : Math.min(remaining, fileLimit)); }
      catch (error) {
        if (!untracked && error.code === "ENOENT") output.push(`D ${path}`);
        continue;
      }
      if (untracked) { output.push(`?? ${path}`); continue; }
      bytes = file.bytes;
      if (observe) observe([path, createHash("sha256").update(bytes).digest("hex"), file.mode, file.partial]);
      remaining -= bytes.length;
      if (file.partial) { partial = true; continue; }
      hash = createHash((head ?? index).length === 40 ? "sha1" : "sha256")
        .update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (fileMode) mode = file.mode;
    }
    const modified = index !== hash || indexMode !== mode;
    if (!stagedChange(entry) && !modified) continue;
    const staged = !head ? "A" : stagedChange(entry) ? "M" : " ";
    const label = `${staged}${modified ? "M" : " "} ${path}`;
    if (!patch) { output.push(label); continue; }
    const delta = [];
    if (head && headMode !== indexMode) delta.push(`staged mode change ${headMode} => ${indexMode}`);
    if (indexMode !== mode) delta.push(`mode change ${indexMode} => ${mode}`);
    if (head !== hash) {
      const before = head ? git(root, ["cat-file", "blob", head], fileLimit) : Buffer.alloc(0);
      if (skipWorktree) bytes = git(root, ["cat-file", "blob", index], fileLimit);
      if (before.includes(0) || bytes.includes(0)) delta.push("[binary change omitted]");
      else delta.push(...lineChanges(before, bytes, redact));
    } else if (head !== index) delta.push("[staged content omitted]");
    output.push([label, ...delta].join("\n"));
  }
  if (selected && !examined) return;
  return [...(partial ? ["[partial]"] : []), ...output].join("\n");
}

function contains(parent, child) {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`);
}

export function checkoutExcerpt(store, archiveRoots, checkout, tool, params, redact, observe, registrations) {
  try {
    const root = dirname(checkout.common);
    if (realpathSync(root) !== root || !lstatSync(checkout.common).isDirectory()) return;
    // An overlapping checkout could bypass scoped store reads, including
    // via Git history. Reject the whole checkout before any tool runs.
    for (const path of new Set([store, ...archiveRoots])) {
      let privateRoot;
      try { privateRoot = realpathSync(path); }
      catch (error) {
        if (!observe || error.code !== "ENOENT" || path === store) throw error;
        privateRoot = join(realpathSync(dirname(path)), basename(path));
      }
      if (contains(root, privateRoot) || contains(privateRoot, root)) return;
    }
    const fd = openSync(root, directoryFlags);
    try {
      const verified = registrations ? resolveWickCheckoutSnapshot(registrations, checkout.slug)
        : resolveWickCheckout(store, checkout.slug);
      if (verified !== root || realpathSync(descriptor(fd)) !== root) return;
      const inputs = observe && createHash("sha256");
      const remember = inputs && ((value) => inputs.update(JSON.stringify(value) + "\n"));
      function query(readQuery) {
        const output = readQuery();
        if (inputs) observe(inputs.digest("hex"));
        return output;
      }
      switch (tool) {
        case "wick_dashboard_read": return read(fd, params, redact, observe);
        case "wick_dashboard_tree":
        case "wick_dashboard_search": return query(() => discover(fd, params, redact, remember));
        case "wick_dashboard_git_status": return query(() => changes(fd, undefined, false, redact, remember));
        case "wick_dashboard_git_diff": return query(() => changes(fd, params.path, true, redact, remember));
        case "wick_dashboard_git_log": {
          const head = observe && git(fd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
          if (observe && !head) return;
          if (observe) observe(head.toString().trim());
          if (observe) return git(fd, ["log", "-12", "--no-show-signature", "--no-notes", "--format=%h %cs %s",
            head.toString().trim(), "--"], 64 * 1024).toString();
          return git(fd, ["log", "-12", "--no-show-signature", "--no-notes", "--format=%h %cs %s", "--"], 64 * 1024).toString();
        }
      }
    } finally { closeSync(fd); }
  } catch { return undefined; } // Never expose a checkout path or Git diagnostic.
}
