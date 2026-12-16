import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { debuglog } from "node:util";
import { literalValue, readOptions, readPositionals, UsageError } from "./cli-args.mjs";
import { parseWorkerRoster } from "./knowledge-authority.mjs";
import { knowledgeJournalPath, recoverKnowledgeJournal } from "./knowledge-transaction.mjs";
import { repositoryForGitDirectory } from "./github-repository.mjs";
import { encodeProject, parseProject, readProject, readProjects, resolveProjectId, validProjectName } from "./project-records.mjs";
import { renameProjectLocked, validateIssueImage } from "./issue-store.mjs";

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

export function assertStoreDirectory(path) {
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
  if (!match) fail(`Invalid store epoch metadata: ${path}`);
  return match[1];
}

export function readStoreIssuedIds(store) {
  const path = join(store, "issued-ids.md");
  regularFile(path);
  return parseIssuedIds(readFileSync(path, "utf8"));
}

export function readStoreWorkerRoster(store) {
  const path = join(store, "workers.md");
  regularFile(path);
  return parseWorkerRoster(readFileSync(path));
}

export function validateControlRecords(store) {
  try {
    assertStoreDirectory(store);
    const epoch = readStoreEpoch(store);
    const issuedIds = readStoreIssuedIds(store);
    readStoreWorkerRoster(store);
    assertStoreDirectory(join(store, "projects"));
    return { epoch, issuedIds };
  } catch (error) {
    if (error.code === "ENOENT") fail(`Store missing or damaged; initialize a new store or recover missing metadata: ${store}`);
    throw error;
  }
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const journalPath = (store) => join(dirname(store), `.${basename(store)}.waystation-journal`);

export function pendingStoreTransactions(store) {
  return [journalPath(store), knowledgeJournalPath(store)].filter((path) => {
    try { lstatSync(path); }
    catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    return true;
  });
}

function currentBytes(path) {
  try { regularFile(path); return readFileSync(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function journalEntries(store, journal) {
  const transfer = journal?.version === 2 && journal.kind === "issue-transfer";
  const reservation = journal?.version === 1 && journal.kind === undefined;
  const repository = journal?.version === 3 && journal.kind === "repository-refresh";
  const namedRename = journal?.version === 5 && journal.kind === "project-rename";
  const rename = namedRename || (journal?.version === 4 && journal.kind === "project-rename");
  const nameChange = journal?.version === 5 && journal.kind === "project-name";
  const projectUpdate = repository || nameChange;
  if (!(transfer || reservation || projectUpdate || rename) || !Array.isArray(journal.entries) ||
      (reservation ? journal.entries.length !== 2 : projectUpdate ? journal.entries.length !== 1 : journal.entries.length === 0) ||
      (rename && (namedRename ? !validProjectName(journal.name) : journal.name !== undefined))) fail("Invalid transaction journal");
  assertStoreDirectory(store);
  assertStoreDirectory(join(store, projectUpdate || rename ? "projects" : "issues"));
  if (!reservation && journal.epoch !== readStoreEpoch(store)) fail("Transaction epoch conflict; operator recovery required");
  const paths = new Set();
  const entries = journal.entries.map((entry) => {
    if (!entry || typeof entry.path !== "string" || paths.has(entry.path) ||
        !(typeof entry.data === "string" || (rename && entry.data === null))) {
      fail("Invalid transaction journal entry");
    }
    const ledger = entry.path === "issued-ids.md";
    const issue = entry.path.startsWith("issues/") && entry.path.endsWith(".md") &&
      issueIdPattern.test(entry.path.slice("issues/".length, -".md".length));
    const project = /^projects\/([a-z0-9]+)\.md$/.exec(entry.path);
    const validPath = rename ? issue || ledger || (project && project[1] !== "global")
      : projectUpdate ? project && project[1] !== "global" : issue || (reservation && ledger);
    const validBefore = rename && !ledger ? entry.before === null || isDigest(entry.before)
      : reservation && !ledger ? entry.before === null : isDigest(entry.before);
    if (!validPath || !validBefore || (ledger && !isDigest(entry.after))) {
      fail("Invalid transaction journal entry");
    }
    if (entry.before === entry.after) fail("Invalid transaction journal entry");
    paths.add(entry.path);
    const bytes = entry.data === null ? null : Buffer.from(entry.data, "base64");
    if (bytes === null ? entry.after !== null : bytes.toString("base64") !== entry.data || digest(bytes) !== entry.after) {
      fail("Invalid transaction journal hash or encoding");
    }
    if (rename && project && bytes !== null) parseProject(bytes, `${project[1]}.md`);
    if (rename && ledger) parseIssuedIds(bytes.toString("utf8"));
    if (projectUpdate) {
      const record = parseProject(bytes, `${project[1]}.md`);
      const field = repository ? "github" : "name";
      const existing = readProject(join(store, entry.path), `${project[1]}.md`);
      if (record[field] === undefined || !encodeProject({ ...existing, [field]: record[field] }).equals(bytes)) {
        fail(`Invalid ${repository ? "repository refresh" : "project name change"} journal`);
      }
    }
    return { ...entry, bytes, full: join(store, entry.path) };
  });
  if (reservation && !paths.has("issued-ids.md")) fail("Invalid transaction journal paths");
  if (rename) {
    if (entries.some(({ path }) => path.startsWith("issues/"))) assertStoreDirectory(join(store, "issues"));
    const oldPath = `projects/${journal.oldId}.md`, newPath = `projects/${journal.newId}.md`;
    const projects = entries.filter(({ path }) => path.startsWith("projects/"));
    const removed = projects.find(({ path, after }) => path === oldPath && after === null);
    const added = projects.find(({ path, before }) => path === newPath && before === null);
    const next = added && parseProject(added.bytes, `${journal.newId}.md`);
    if (projects.length !== 2 || !removed || !next || next.aliases?.at(-1) !== journal.oldId ||
        (namedRename && next.name !== journal.name)) {
      fail("Invalid project rename journal");
    }
    const previous = currentBytes(removed.full);
    if (previous !== null) {
      const prior = parseProject(previous, `${journal.oldId}.md`);
      if (!encodeProject({ ...prior, slug: journal.newId, name: journal.name ?? prior.name ?? prior.slug,
        aliases: [...(prior.aliases ?? []), prior.slug] }).equals(added.bytes)) fail("Invalid project rename registration");
    }
    const changed = new Map(entries.filter(({ path }) => path.startsWith("issues/")).map((entry) => [entry.path, entry]));
    const oldPrefix = `issues/${journal.oldId}-`, newPrefix = `issues/${journal.newId}-`;
    let moved = 0;
    for (const entry of changed.values()) {
      if (entry.after === null) {
        if (!entry.path.startsWith(oldPrefix) || changed.get(newPrefix + entry.path.slice(oldPrefix.length))?.before !== null) {
          fail("Invalid project rename issue deletion");
        }
        moved++;
      } else if (entry.before === null) {
        if (!entry.path.startsWith(newPrefix) || changed.get(oldPrefix + entry.path.slice(newPrefix.length))?.after !== null) {
          fail("Invalid project rename issue addition");
        }
      }
    }
    if (Boolean(moved) !== paths.has("issued-ids.md")) fail("Invalid project rename ledger paths");
    if (moved) {
      const ledger = entries.find(({ path }) => path === "issued-ids.md");
      const current = currentBytes(ledger.full);
      if (current !== null && digest(current) === ledger.before) {
        const priorIds = parseIssuedIds(current.toString("utf8"));
        const expectedIds = priorIds.map((id) => {
          const path = `issues/${id}.md`;
          if (!path.startsWith(oldPrefix)) return id;
          if (changed.get(path)?.after !== null) fail("Incomplete project rename journal");
          return `${journal.newId}${id.slice(journal.oldId.length)}`;
        });
        const expectedLedger = `${issuedHeader}${expectedIds.map((id) => `- ${id}\n`).join("")}`;
        if (!ledger.bytes.equals(Buffer.from(expectedLedger))) fail("Invalid project rename ledger");
      }
    }
  }
  return entries;
}

function targetHash(entry) {
  const current = currentBytes(entry.full);
  const hash = current === null ? null : digest(current);
  if (hash !== entry.before && hash !== entry.after) fail(`Transaction conflict at ${entry.path}; operator recovery required`);
  return hash;
}

function validateRenameImage(store, entries) {
  const replacements = new Map(entries.map(({ path, bytes }) => [path, bytes]));
  const staged = new Set(entries.filter(({ bytes }) => bytes !== null).map(({ path, after }) =>
    `${dirname(path)}/.waystation-txn-${after}.tmp`));
  const image = {
    names(folder) {
      const current = new Set(readdirSync(join(store, folder)).filter((name) => !staged.has(`${folder}/${name}`)));
      for (const [path, bytes] of replacements) {
        if (dirname(path) !== folder) continue;
        if (bytes === null) current.delete(basename(path));
        else current.add(basename(path));
      }
      return current;
    },
    read(path) {
      const bytes = replacements.has(path) ? replacements.get(path) : currentBytes(join(store, path));
      if (bytes === null) fail(`Missing projected rename record: ${path}`);
      return bytes;
    },
  };
  try { validateIssueImage(store, image); }
  catch (cause) { throw new Error(`Invalid project rename journal image: ${cause.message}; operator recovery required`, { cause }); }
}

function applyJournal(store, entries, pauseAt, kind) {
  for (const entry of entries) {
    targetHash(entry);
  }
  if (kind === "project-rename") validateRenameImage(store, entries);
  // A writer may have died in writeNew before syncing the complete stage.
  // Only a regular single-link prefix of this journal's image is recoverable.
  for (const entry of entries) {
    if (entry.bytes === null) continue;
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
    if (entry.bytes === null) {
      if (hash !== null) {
        unlinkSync(entry.full);
        syncDirectory(dirname(entry.full));
      }
    } else {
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
    log("recovering store transaction kind=%s store=%s files=%d", journal.kind ?? "issue-reservation", store, entries.length);
    applyJournal(store, entries, undefined, journal.kind);
    log("recovered store transaction kind=%s store=%s files=%d", journal.kind ?? "issue-reservation", store, entries.length);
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
  applyJournal(store, entries, pauseAt, journal.kind);
}

function journalEntry(path, before, bytes) {
  if (bytes === null) return { path, before, after: null, data: null };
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

export function commitProjectRename(store, oldId, newId, changes, name) {
  const entries = changes.map(({ path, before, bytes }) => journalEntry(path, before, bytes));
  for (const entry of entries) {
    const current = currentBytes(join(store, entry.path));
    if ((current === null ? null : digest(current)) !== entry.before) fail(`Project rename conflict at ${entry.path}`);
  }
  // Older recoverers must fail closed rather than replay a changed-name
  // transaction with the previous rename format's name preservation rules.
  commitStoreJournal(store, { version: name === undefined ? 4 : 5, kind: "project-rename",
    epoch: readStoreEpoch(store), oldId, newId, entries, ...(name === undefined ? {} : { name }) },
    "project-rename-after-first-write");
}

function normalizeSlug(value) {
  if (!/^[A-Za-z0-9]{1,252}(?![\s\S])/.test(value)) {
    throw new UsageError("Invalid project slug; use 1 to 252 ASCII letters and digits");
  }
  const slug = value.toLowerCase();
  if (slug === "global") {
    throw new UsageError("Invalid or reserved project slug; use ASCII letters and digits, excluding global");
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

function recoverRegistrationTemps(store) {
  const projects = join(store, "projects");
  try {
    assertStoreDirectory(store);
    assertStoreDirectory(projects);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const names = readdirSync(projects);
  const temporary = names.filter((name) => /^\.waystation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(name));
  if (!temporary.length) return;
  validateControlRecords(store);
  const published = names.filter((name) => !temporary.includes(name));
  readProjects(projects, { names: published });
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

function register(store, slug, repo, name) {
  validateControlRecords(store);
  const projects = join(store, "projects");
  const records = readProjects(projects);
  if (resolveProjectId(records, slug)) fail(`Project ID already registered or reserved: ${slug}`);
  const common = gitCommonDirectory(repo);
  const github = repositoryForGitDirectory(common) ?? undefined;
  if (records.some((record) => record.common === common)) fail(`Git common directory already registered: ${common}`);
  if (github && records.some((record) => record.github === github)) fail("GitHub repository already registered");
  const target = join(projects, `${slug}.md`);
  const temp = join(projects, `.waystation-${randomUUID()}.tmp`);
  try {
    writeNew(temp, encodeProject({ slug, common, github, name }));
    // Link without replacement, including against non-cooperating creators.
    linkSync(temp, target);
    syncDirectory(projects);
  } finally {
    try {
      unlinkSync(temp);
      syncDirectory(projects);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  console.log(`Registered ${slug}${name && name !== slug ? ` (${name})` : ""}: ${common}`);
}

function assertProjectName(name) {
  if (!validProjectName(name)) {
    throw new UsageError("Invalid project display name; use 1 to 256 bytes of nonblank text without control characters");
  }
}

function setProjectName(store, slugInput, name) {
  validateControlRecords(store);
  const projects = join(store, "projects");
  const slug = resolveProjectId(readProjects(projects), slugInput);
  if (!slug) fail(`Project is not registered: ${slugInput}`);
  const path = `projects/${slug}.md`;
  const before = currentBytes(join(store, path));
  if (before === null) fail(`Project record missing: ${slug}`);
  const record = parseProject(before, `${slug}.md`);
  if (record.name !== name) {
    const entry = journalEntry(path, digest(before), encodeProject({ ...record, name }));
    commitStoreJournal(store, { version: 5, kind: "project-name", epoch: readStoreEpoch(store), entries: [entry] },
      "project-name-after-first-write");
    log("updated project display name id=%s", slug);
  }
  console.log(`Project ${slug} display name: ${name}`);
}

function refreshRepository(store, slugInput) {
  validateControlRecords(store);
  const projects = join(store, "projects");
  const records = readProjects(projects);
  const slug = resolveProjectId(records, slugInput);
  const record = records.find((item) => item.slug === slug);
  if (!record) fail("Project is not registered");
  const github = repositoryForGitDirectory(record.common);
  if (!github) fail("Registered repository has no valid GitHub origin");
  if (records.some((item) => item.slug !== slug && item.github === github)) fail("GitHub repository is already registered");
  const target = join(projects, `${slug}.md`);
  const before = readFileSync(target);
  const after = encodeProject({ ...record, github });
  if (!before.equals(after)) {
    const entry = journalEntry(`projects/${slug}.md`, digest(before), after);
    commitStoreJournal(store, { version: 3, kind: "repository-refresh", epoch: readStoreEpoch(store), entries: [entry] },
      "repository-refresh-after-first-write");
  }
  console.log(`Refreshed GitHub identity for ${slug}`);
}

import { setupProjects } from "./agents-setup.mjs";

export function parseAdminCommand(command, args) {
  const names = {
    init: [], setup: [], register: ["project ID", "repository path"],
    "set-project-name": ["project ID", "project display name"],
    "rename-project": ["old project ID", "new project ID"],
    "refresh-repository": ["project ID"],
  };
  if (!Object.hasOwn(names, command)) {
    const kind = command.startsWith("-") ? "option" : "command";
    throw new UsageError(`Unknown ${kind}: ${JSON.stringify(command)}`);
  }
  const [values, remaining] = readPositionals(args, names[command], { literalLast: command === "set-project-name" });
  const takesName = command === "register" || command === "rename-project";
  const options = readOptions(remaining, takesName ? { "--name": literalValue } : {});
  const name = command === "set-project-name" ? values[1] : options.get("--name");
  if (name !== undefined) assertProjectName(name);
  const slug = values.length ? normalizeSlug(values[0]) : undefined;
  if (command === "register" && !values[1].trim()) throw new UsageError("Repository path must not be empty");
  const newSlug = command === "rename-project" ? normalizeSlug(values[1]) : undefined;
  if (newSlug !== undefined && newSlug === slug) throw new UsageError("New project ID must differ from the old project ID");
  return { command, slug, newSlug, name, repository: command === "register" ? values[1] : undefined };
}

function administrativeStore() {
  const configured = process.env.WAYSTATION_STORE;
  if (!configured || !isAbsolute(configured)) fail("WAYSTATION_STORE must be an absolute data directory");
  const requested = resolve(configured);
  const parent = realpathSync(dirname(requested));
  return join(parent, basename(requested));
}

function runLocked(store, { command, slug, newSlug, repository, name }) {
  if (command === "init") init(store);
  else if (command === "setup") setupProjects(store);
  else if (command === "refresh-repository") refreshRepository(store, slug);
  else if (command === "set-project-name") setProjectName(store, slug, name);
  else if (command === "rename-project") renameProjectLocked(store, slug, newSlug, name);
  else register(store, slug, repository, name);
}

const storeLockPath = store => join(dirname(store), `.${basename(store)}.waystation.lock`);
export class StoreLockBusyError extends Error {}

// A persistent sibling lock allows initialization and registration to share
// the same inode even before the data directory exists.
export function openStoreLock(store) {
  return openSync(storeLockPath(store), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
}

// An optional inherited fd must remain open for the entire outer operation.
// Acquiring flock on the shared open-file description is safely reentrant.
function acquireStoreLock(store, action, inheritedFd, timeoutSeconds) {
  const lockPath = storeLockPath(store);
  const fd = inheritedFd ?? openStoreLock(store);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) fail(`Invalid lock file: ${lockPath}`);
    const pathStat = lstatSync(lockPath);
    if (!pathStat.isFile() || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) fail(`Invalid lock file: ${lockPath}`);
    // Without a command, util-linux flock interprets "3" as a descriptor.
    // The parent retains the lock through its shared open-file description.
    const wait = timeoutSeconds === undefined ? [] : timeoutSeconds === 0 ? ["-n"] : ["-w", String(timeoutSeconds)];
    const args = ["-x", ...wait, "3"];
    const result = spawnSync("flock", args, { stdio: ["inherit", "inherit", "inherit", fd] });
    if (result.error) fail(`Cannot acquire required flock lock: ${result.error.message}`);
    if (timeoutSeconds === 0 && !result.signal && result.status === 1) throw new StoreLockBusyError("Store lock busy");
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

export function withStoreLockNoWait(store, action) {
  return acquireStoreLock(store, action, undefined, 0);
}

export function withStoreLockTimeout(store, action, timeoutSeconds, inheritedFd) {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) fail("Invalid store lock timeout");
  return acquireStoreLock(store, action, inheritedFd, timeoutSeconds);
}

export function runAdmin(command) {
  const store = administrativeStore();
  withStoreLock(store, () => runLocked(store, command));
}
