import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { debuglog } from "node:util";
import { parseWorkerRoster } from "./knowledge-authority.mjs";
import { recoverKnowledgeJournal } from "./knowledge-transaction.mjs";
import { isCanonicalGitHubRepository, repositoryForGitDirectory } from "./github-repository.mjs";

const epochHeader = "# Store epoch\n\n";
const issuedHeader = "# Issued IDs\n";
const workersHeader = "# Workers\n";
const log = debuglog("waystation");

function fail(message) {
  throw new Error(message);
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeNew(path, contents) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, contents);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function regularFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`Invalid metadata or record: ${path}`);
}

function directory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`Invalid store directory: ${path}`);
}

function init(store) {
  try {
    mkdirSync(store, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") fail(`Store already exists: ${store}`);
    throw error;
  }
  syncDirectory(dirname(store));
  // An interrupted initialization is deliberately left for operator recovery.
  writeNew(join(store, "epoch"), `${epochHeader}${randomUUID()}\n`);
  writeNew(join(store, "issued-ids.md"), issuedHeader);
  writeNew(join(store, "workers.md"), workersHeader);
  mkdirSync(join(store, "projects"), { mode: 0o700 });
  syncDirectory(store);
  console.log(`Initialized store: ${store}`);
}

export const issueIdPattern = /^[a-z0-9]+-[a-z0-9]{3}(?:\.[1-9][0-9]*)*$/;

export function parseIssuedIds(text) {
  if (!text.startsWith(issuedHeader)) fail("Invalid issued IDs metadata");
  const body = text.slice(issuedHeader.length);
  if (body && !body.endsWith("\n")) fail("Invalid issued IDs metadata");
  const ids = body ? body.slice(0, -1).split("\n").map((line) => {
    if (!line.startsWith("- ") || !issueIdPattern.test(line.slice(2))) fail("Invalid issued IDs metadata");
    return line.slice(2);
  }) : [];
  if (new Set(ids).size !== ids.length) fail("Invalid duplicate issued IDs metadata");
  return ids;
}

export function readStoreEpoch(store) {
  const path = join(store, "epoch");
  regularFile(path);
  const match = /^# Store epoch\n\n([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\n$/.exec(readFileSync(path, "utf8"));
  if (!match) fail("Invalid store epoch metadata");
  return match[1];
}

export function validateControlRecords(store) {
  try {
    directory(store);
    for (const name of ["issued-ids.md", "workers.md"]) regularFile(join(store, name));
    readStoreEpoch(store);
    parseIssuedIds(readFileSync(join(store, "issued-ids.md"), "utf8"));
    parseWorkerRoster(readFileSync(join(store, "workers.md")));
    directory(join(store, "projects"));
  } catch (error) {
    if (error.code === "ENOENT") fail(`Store missing or damaged; initialize a new store or recover missing metadata: ${store}`);
    throw error;
  }
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const journalPath = (store) => join(dirname(store), `.${basename(store)}.waystation-journal`);

function currentBytes(path) {
  try { regularFile(path); return readFileSync(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function journalEntries(store, journal) {
  const transfer = journal?.version === 2 && journal.kind === "issue-transfer";
  const reservation = journal?.version === 1 && journal.kind === undefined;
  const repository = journal?.version === 3 && journal.kind === "repository-refresh";
  if (!(transfer || reservation || repository) || !Array.isArray(journal.entries) ||
      (reservation ? journal.entries.length !== 2 : repository ? journal.entries.length !== 1 : journal.entries.length === 0)) fail("Invalid transaction journal");
  directory(store);
  directory(join(store, repository ? "projects" : "issues"));
  if ((transfer || repository) && journal.epoch !== readStoreEpoch(store)) fail("Transaction epoch conflict; operator recovery required");
  const paths = new Set();
  const entries = journal.entries.map((entry) => {
    if (!entry || typeof entry.path !== "string" || paths.has(entry.path) || typeof entry.data !== "string") {
      fail("Invalid transaction journal entry");
    }
    const ledger = entry.path === "issued-ids.md";
    const issue = entry.path.startsWith("issues/") && entry.path.endsWith(".md") &&
      issueIdPattern.test(entry.path.slice("issues/".length, -".md".length));
    const project = /^projects\/([a-z0-9]+)\.md$/.exec(entry.path);
    if ((repository ? !project || project[1] === "global" : (transfer && !issue) || (!ledger && !issue)) ||
        ((transfer || ledger || repository) ? !isDigest(entry.before) : entry.before !== null) ||
        entry.before === entry.after) fail("Invalid transaction journal entry");
    paths.add(entry.path);
    const bytes = Buffer.from(entry.data, "base64");
    if (bytes.toString("base64") !== entry.data || digest(bytes) !== entry.after) fail("Invalid transaction journal hash or encoding");
    if (repository) {
      const record = parseRegistration(bytes.toString("utf8"), entry.path, `${project[1]}.md`);
      if (!record.github) fail("Invalid repository refresh journal");
      const existing = readRegistration(join(store, entry.path), `${project[1]}.md`);
      if (existing.common !== record.common || existing.slug !== record.slug) fail("Invalid repository refresh journal");
    }
    return { ...entry, bytes, full: join(store, entry.path) };
  });
  if (reservation && !paths.has("issued-ids.md")) fail("Invalid transaction journal paths");
  return entries;
}

function targetHash(entry) {
  const current = currentBytes(entry.full);
  const hash = current === null ? null : digest(current);
  if (hash !== entry.before && hash !== entry.after) fail(`Transaction conflict at ${entry.path}; operator recovery required`);
  return hash;
}

function applyJournal(store, entries, pauseAt) {
  for (const entry of entries) {
    targetHash(entry);
  }
  // A writer may have died in writeNew before syncing the complete stage.
  // Only a regular single-link prefix of this journal's image is recoverable.
  for (const entry of entries) {
    const temp = join(dirname(entry.full), `.waystation-txn-${entry.after}.tmp`);
    const staged = currentBytes(temp);
    if (staged !== null && (lstatSync(temp).nlink !== 1 ||
        staged.length > entry.bytes.length || !entry.bytes.subarray(0, staged.length).equals(staged))) {
      fail(`Invalid transaction staging file: ${temp}`);
    }
  }
  // A killed writer may have linked the journal but not yet synced its parent.
  syncDirectory(dirname(store));
  for (const [index, entry] of entries.entries()) {
    const hash = targetHash(entry);
    const temp = join(dirname(entry.full), `.waystation-txn-${entry.after}.tmp`);
    const staged = currentBytes(temp);
    if (hash !== entry.after) {
      if (staged !== null && staged.length !== entry.bytes.length) unlinkSync(temp);
      if (staged === null || staged.length !== entry.bytes.length) writeNew(temp, entry.bytes);
      else {
        const fd = openSync(temp, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
      renameSync(temp, entry.full);
      syncDirectory(dirname(entry.full));
    } else if (staged !== null) {
      unlinkSync(temp);
      syncDirectory(dirname(entry.full));
    }
    if (pauseAt && index === 0 && process.env.WAYSTATION_TEST_PAUSE_AT === pauseAt) {
      process.stderr.write(`WAYSTATION_TEST_PAUSED ${pauseAt}\n`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  }
  // Even already-published files may have been renamed just before a crash.
  for (const path of new Set(entries.map((entry) => dirname(entry.full)))) syncDirectory(path);
  unlinkSync(journalPath(store));
  syncDirectory(dirname(store));
}

export function recoverStoreJournal(store) {
  const path = journalPath(store);
  const bytes = currentBytes(path);
  if (bytes !== null) {
    let journal;
    try { journal = JSON.parse(bytes.toString("utf8")); } catch { fail("Invalid transaction journal"); }
    const entries = journalEntries(store, journal);
    log("recovering issue transaction store=%s files=%d", store, entries.length);
    applyJournal(store, entries);
    log("recovered issue transaction store=%s files=%d", store, entries.length);
  }
  recoverRegistrationTemps(store);
}

function commitStoreJournal(store, journal, pauseAt) {
  const entries = journalEntries(store, journal);
  // Persist an existing issues/ directory too: its creator may have crashed
  // before syncing the store directory entry.
  syncDirectory(store);
  const path = journalPath(store);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeNew(temp, JSON.stringify(journal));
  linkSync(temp, path);
  syncDirectory(dirname(store));
  unlinkSync(temp);
  syncDirectory(dirname(store));
  applyJournal(store, entries, pauseAt);
}

function journalEntry(path, before, bytes) {
  return { path, before, after: digest(bytes), data: bytes.toString("base64") };
}

export function commitIssueReservation(store, issuePath, issueBytes, ledgerBytes) {
  const oldLedger = currentBytes(join(store, "issued-ids.md"));
  if (oldLedger === null || currentBytes(join(store, issuePath)) !== null) fail("Transaction conflict on issue reservation");
  const entries = [
    journalEntry(issuePath, null, issueBytes),
    journalEntry("issued-ids.md", digest(oldLedger), ledgerBytes),
  ];
  commitStoreJournal(store, { version: 1, entries }, "issue-ledger-after-first-write");
}

// The caller holds the canonical store lock and validated the complete graph.
export function commitIssueTransfer(store, epoch, changes) {
  const entries = changes.map(({ id, revision, bytes }) => journalEntry(`issues/${id}.md`, revision, bytes));
  commitStoreJournal(store, { version: 2, kind: "issue-transfer", epoch, entries }, "transfer-after-first-write");
}

function normalizeSlug(value) {
  if (!/^[A-Za-z0-9]+$/.test(value)) {
    fail("Invalid project slug; use ASCII letters and digits");
  }
  const slug = value.toLowerCase();
  if (slug === "global") {
    fail("Invalid or reserved project slug; use ASCII letters and digits, excluding global");
  }
  return slug;
}

export function gitCommonDirectory(repo) {
  if (!repo || !repo.trim()) fail("Repository path must not be empty");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const result = spawnSync("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", env });
  if (result.error) fail(`Cannot run git: ${result.error.message}`);
  if (result.status !== 0) fail(`Not a Git repository: ${repo} (${result.stderr.trim()})`);
  if (!result.stdout.endsWith("\n")) fail("Invalid Git common directory output");
  const common = result.stdout.slice(0, -1);
  if (!isAbsolute(common)) fail("Invalid Git common directory output");
  return realpathSync(common);
}

function registration(slug, common, github) {
  // JSON strings are valid YAML double-quoted scalars and safely encode paths.
  return `---\nslug: ${JSON.stringify(slug)}\ncommon_dir: ${JSON.stringify(common)}\n${github ? `github_repo: ${JSON.stringify(github)}\n` : ""}---\n`;
}

function parseRegistration(text, path, filename) {
  const match = /^---\nslug: ("(?:[^"\\]|\\.)*")\ncommon_dir: ("(?:[^"\\]|\\.)*")\n(?:github_repo: ("(?:[^"\\]|\\.)*")\n)?---\n$/.exec(text);
  if (!match) fail(`Invalid project record: ${path}`);
  let slug, common, github;
  try { slug = JSON.parse(match[1]); common = JSON.parse(match[2]); github = match[3] === undefined ? undefined : JSON.parse(match[3]); } catch { fail(`Invalid project record: ${path}`); }
  if (typeof slug !== "string" || normalizeSlug(slug) !== slug || filename !== `${slug}.md` ||
      typeof common !== "string" || !isAbsolute(common) || (github !== undefined && !isCanonicalGitHubRepository(github))) fail(`Invalid project record: ${path}`);
  return { slug, common, github };
}

function readRegistration(path, filename) {
  regularFile(path);
  return parseRegistration(readFileSync(path, "utf8"), path, filename);
}

function recoverRegistrationTemps(store) {
  const projects = join(store, "projects");
  try {
    directory(store);
    directory(projects);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const names = readdirSync(projects);
  const temporary = names.filter((name) => /^\.waystation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(name));
  if (!temporary.length) return;
  validateControlRecords(store);
  const published = names.filter((name) => !temporary.includes(name));
  const slugs = new Set();
  const roots = new Set();
  for (const name of published) {
    const record = readRegistration(join(projects, name), name);
    if (slugs.has(record.slug) || roots.has(record.common)) fail(`Conflicting project metadata: ${name}`);
    slugs.add(record.slug);
    roots.add(record.common);
  }
  // Only the exact hard link to a validated record proves completed publication.
  for (const name of temporary) {
    const path = join(projects, name);
    regularFile(path);
    const tempStat = lstatSync(path);
    const matches = published.filter((candidate) => {
      const recordStat = lstatSync(join(projects, candidate));
      return recordStat.dev === tempStat.dev && recordStat.ino === tempStat.ino;
    });
    if (tempStat.nlink !== 2 || matches.length !== 1) fail(`Invalid or unverified temporary project record: ${path}`);
  }
  for (const name of temporary) unlinkSync(join(projects, name));
  syncDirectory(projects);
}

function register(store, slugInput, repo) {
  validateControlRecords(store);
  const slug = normalizeSlug(slugInput);
  const common = gitCommonDirectory(repo);
  const github = repositoryForGitDirectory(common);
  const projects = join(store, "projects");
  const seenSlugs = new Set();
  const seenRoots = new Set();
  const seenRepositories = new Set();
  for (const name of readdirSync(projects)) {
    const record = readRegistration(join(projects, name), name);
    if (seenSlugs.has(record.slug) || seenRoots.has(record.common)) fail(`Conflicting project metadata: ${name}`);
    seenSlugs.add(record.slug);
    seenRoots.add(record.common);
    if (record.github) seenRepositories.add(record.github);
  }
  if (seenSlugs.has(slug)) fail(`Project slug already registered: ${slug}`);
  if (seenRoots.has(common)) fail(`Git common directory already registered: ${common}`);
  if (github && seenRepositories.has(github)) fail("GitHub repository already registered");
  const target = join(projects, `${slug}.md`);
  const temp = join(projects, `.waystation-${randomUUID()}.tmp`);
  try {
    writeNew(temp, registration(slug, common, github));
    // Link without replacement, including against non-cooperating creators.
    linkSync(temp, target);
    syncDirectory(projects);
  } finally {
    try {
      unlinkSync(temp);
      syncDirectory(projects);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  console.log(`Registered ${slug}: ${common}`);
}

function refreshRepository(store, slugInput) {
  validateControlRecords(store);
  const slug = normalizeSlug(slugInput);
  const projects = join(store, "projects");
  const records = readdirSync(projects).map((name) => readRegistration(join(projects, name), name));
  const record = records.find((item) => item.slug === slug);
  if (!record) fail("Project is not registered");
  const github = repositoryForGitDirectory(record.common);
  if (!github) fail("Registered repository has no valid GitHub origin");
  if (records.some((item) => item.slug !== slug && item.github === github)) fail("GitHub repository is already registered");
  const target = join(projects, `${slug}.md`);
  const before = readFileSync(target);
  const after = Buffer.from(registration(slug, record.common, github));
  if (!before.equals(after)) {
    const entry = journalEntry(`projects/${slug}.md`, digest(before), after);
    commitStoreJournal(store, { version: 3, kind: "repository-refresh", epoch: readStoreEpoch(store), entries: [entry] },
      "repository-refresh-after-first-write");
  }
  console.log(`Refreshed GitHub identity for ${slug}`);
}

import { setupProjects } from "./agents-setup.mjs";

function parseArgs(args) {
  const configured = process.env.WAYSTATION_STORE;
  if (!configured || !isAbsolute(configured)) fail("WAYSTATION_STORE must be an absolute data directory");
  const requested = resolve(configured);
  const parent = realpathSync(dirname(requested));
  const store = join(parent, basename(requested));
  const [command, ...rest] = args;
  if (!((command === "init" && rest.length === 0) || (command === "register" && rest.length === 2) ||
      (command === "setup" && rest.length === 0) || (command === "refresh-repository" && rest.length === 1))) {
    fail("Usage: waystation init | waystation register <slug> <repository> | waystation refresh-repository <slug> | waystation setup");
  }
  return { store, parent, command, rest };
}

export function runLocked(args) {
  const { store, command, rest } = parseArgs(args);
  if (command === "init") init(store);
  else if (command === "setup") setupProjects(store);
  else if (command === "refresh-repository") refreshRepository(store, rest[0]);
  else register(store, rest[0], rest[1]);
}

// An optional inherited fd must remain open for the entire outer operation.
// Acquiring flock on the shared open-file description is safely reentrant.
function acquireStoreLock(store, action, inheritedFd, timeoutSeconds) {
  const parent = dirname(store);
  // A persistent sibling lock allows initialization and registration to share
  // the same inode even before the data directory exists.
  const lockPath = join(parent, `.${basename(store)}.waystation.lock`);
  const fd = inheritedFd ?? openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) fail(`Invalid lock file: ${lockPath}`);
    const pathStat = lstatSync(lockPath);
    if (!pathStat.isFile() || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) fail(`Invalid lock file: ${lockPath}`);
    // Without a command, util-linux flock interprets "3" as a descriptor.
    // The parent retains the lock through its shared open-file description.
    const args = timeoutSeconds === undefined ? ["-x", "3"] : ["-x", "-w", String(timeoutSeconds), "3"];
    const result = spawnSync("flock", args, { stdio: ["inherit", "inherit", "inherit", fd] });
    if (result.error) fail(`Cannot acquire required flock lock: ${result.error.message}`);
    if (result.signal || result.status !== 0) fail("Cannot acquire required flock lock");
    const lockedPath = lstatSync(lockPath);
    if (!lockedPath.isFile() || lockedPath.dev !== stat.dev || lockedPath.ino !== stat.ino) fail(`Invalid lock file: ${lockPath}`);
    recoverStoreJournal(store);
    recoverKnowledgeJournal(store);
    return action(fd);
  } finally { if (inheritedFd === undefined) closeSync(fd); }
}

export function withStoreLock(store, action, inheritedFd) {
  return acquireStoreLock(store, action, inheritedFd);
}

export function withStoreLockTimeout(store, action, timeoutSeconds) {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) fail("Invalid store lock timeout");
  return acquireStoreLock(store, action, undefined, timeoutSeconds);
}

export function run(args) {
  const { store } = parseArgs(args);
  withStoreLock(store, () => runLocked(args));
}
