import { IssueNotFoundError, IssueUnavailableAfterRestoreError, runIssueOperationLocked } from "./issue-store.mjs";
import { assertOrdinaryWriter } from "./knowledge-authority.mjs";
import { KnowledgeNotFoundError, readKnowledgeLocked } from "./knowledge-store.mjs";
import { projectRecords, readSnapshot, storePath } from "./work-query.mjs";
import { withStoreLock } from "./store-init.mjs";

const maxItems = 20;
const maxKnowledgeBytes = 32 * 1024;
const maxResponseBytes = 1024 * 1024;

function canonicalSlug(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9]+$/.test(value)) {
    throw new Error("Invalid project or scope selector; expected an ASCII alphanumeric slug.");
  }
  return value.toLowerCase();
}

function paths(value, label) {
  if (!Array.isArray(value) || value.length > maxItems || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be a list of at most ${maxItems} strings.`);
  }
  return value;
}

function references(value, label, key) {
  if (!Array.isArray(value) || value.length > maxItems || value.some((item) =>
    !item || typeof item !== "object" || Array.isArray(item) ||
    Object.keys(item).length !== 2 || typeof item[key] !== "string" ||
    typeof item[key === "project" ? "id" : "path"] !== "string")) {
    throw new Error(`${label} must be a list of at most ${maxItems} explicit references.`);
  }
  return value;
}

function knowledge(store, project, path) {
  if (!path || path.length > 1024 || path.split("/").some((part) =>
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) || part === "." || part === "..") || !path.endsWith(".md")) {
    throw new Error(`Invalid knowledge path: ${path}`);
  }
  const item = readKnowledgeLocked(store, { scope: project, path });
  if (Buffer.byteLength(item.content, "utf8") > maxKnowledgeBytes) throw new Error(`Knowledge path ${path} exceeds the size limit.`);
  return item;
}

// Session identity and location come only from the host, not tool arguments.
export function sessionOperation(location, sessionID, operation, input) {
  const allowed = {
    get: ["id"], patch: ["id", "revision", "changes"],
    create: ["type", "name", "parent", "blocked_by", "priority", "description", "notes", "project"],
    find: ["query", "project"], claim: ["id"],
    release: ["id", "epoch", "generation"],
    takeover: ["id", "previousSession", "epoch", "generation"],
    "transfer-preview": ["id", "destination"],
    "transfer-confirm": ["id", "destination", "token"],
    refresh: ["issueIds", "knowledgePaths", "issueRefs", "knowledgeRefs"],
  };
  if (!allowed[operation] || !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !allowed[operation].includes(key))) {
    throw new Error("Invalid or unexpected session operation input.");
  }
  if (typeof sessionID !== "string" || !sessionID.trim()) throw new Error("Calling session identity unavailable.");
  const store = storePath(process.env.PROJMAN_STORE);
  return withStoreLock(store, () => {
    const work = readSnapshot(store, location);
    const scopedIssue = (id, project = work.project) => {
      const issue = runIssueOperationLocked(store, "get", { id });
      if (issue.project !== project) throw new Error("Issue is outside the specified project scope.");
      return issue;
    };
    if (operation === "get") return scopedIssue(input.id);
    if (operation === "find") {
      const project = input.project === undefined ? work.project : canonicalSlug(input.project);
      const { issues: matches } = runIssueOperationLocked(store, "find", {
        project, ...(input.query === undefined ? {} : { query: input.query }),
      });
      return {
        project,
        issues: matches.slice(0, maxItems).map(({ id, name, type, status, priority, parent }) => ({
          id, name: name.slice(0, 512), type: typeof type === "string" ? type.slice(0, 128) : type,
          status, priority, parent,
        })),
        truncated: matches.length > maxItems,
      };
    }
    if (operation === "create") {
      if (input.project !== undefined && canonicalSlug(input.project) !== work.project) {
        throw new Error("Create project must match the active project scope.");
      }
      assertOrdinaryWriter(store, sessionID);
      return runIssueOperationLocked(store, "create", { ...input, project: work.project });
    }
    if (operation === "patch") {
      scopedIssue(input.id);
      assertOrdinaryWriter(store, sessionID);
      return runIssueOperationLocked(store, "patch", input);
    }
    if (["claim", "release", "takeover", "transfer-preview", "transfer-confirm"].includes(operation)) {
      scopedIssue(input.id);
      if (operation !== "transfer-preview") assertOrdinaryWriter(store, sessionID);
      if (operation.startsWith("transfer-")) {
        const destination = canonicalSlug(input.destination);
        if (!projectRecords(store).some(({ slug }) => slug === destination)) {
          throw new Error("Transfer requires a registered destination project.");
        }
        return runIssueOperationLocked(store, operation, { ...input, destination });
      }
      return runIssueOperationLocked(store, operation === "claim" ? "claim-if-ready" : operation, {
        ...input, session: sessionID,
      });
    }
    if (operation !== "refresh") throw new Error("Invalid session operation.");
    const issueIds = paths(input.issueIds ?? [], "issueIds");
    const knowledgePaths = paths(input.knowledgePaths ?? [], "knowledgePaths");
    const issueRefs = references(input.issueRefs ?? [], "issueRefs", "project")
      .map((ref) => ({ ...ref, project: canonicalSlug(ref.project) }));
    const knowledgeRefs = references(input.knowledgeRefs ?? [], "knowledgeRefs", "scope")
      .map((ref) => ({ ...ref, scope: canonicalSlug(ref.scope) }));
    if (issueIds.length + knowledgePaths.length + issueRefs.length + knowledgeRefs.length > maxItems) {
      throw new Error(`Refresh accepts at most ${maxItems} total references.`);
    }
    const projects = new Set(projectRecords(store).map(({ slug }) => slug));
    for (const ref of issueRefs) {
      if (!projects.has(ref.project)) throw new Error("Issue reference requires a registered project.");
    }
    for (const ref of knowledgeRefs) {
      if (ref.scope !== "global" && !projects.has(ref.scope)) throw new Error("Knowledge reference requires a registered scope or global.");
    }
    const result = {
      work, issues: [], knowledge: [],
      missing: { issueIds: [], knowledgePaths: [], issueRefs: [], knowledgeRefs: [] },
      unavailable: { issueIds: [], issueRefs: [] },
    };
    for (const id of issueIds) {
      try { result.issues.push(scopedIssue(id)); }
      catch (error) {
        if (error instanceof IssueNotFoundError) result.missing.issueIds.push(id);
        else if (error instanceof IssueUnavailableAfterRestoreError) result.unavailable.issueIds.push(id);
        else throw error;
      }
    }
    for (const path of knowledgePaths) {
      try { result.knowledge.push(knowledge(store, work.project, path)); }
      catch (error) {
        if (!(error instanceof KnowledgeNotFoundError)) throw error;
        result.missing.knowledgePaths.push(path);
      }
    }
    for (const ref of issueRefs) {
      try { result.issues.push(scopedIssue(ref.id, ref.project)); }
      catch (error) {
        if (error instanceof IssueNotFoundError) result.missing.issueRefs.push(ref);
        else if (error instanceof IssueUnavailableAfterRestoreError) result.unavailable.issueRefs.push(ref);
        else throw error;
      }
    }
    for (const ref of knowledgeRefs) {
      try { result.knowledge.push(knowledge(store, ref.scope, ref.path)); }
      catch (error) {
        if (!(error instanceof KnowledgeNotFoundError)) throw error;
        result.missing.knowledgeRefs.push(ref);
      }
    }
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > maxResponseBytes) {
      throw new Error("Refresh result exceeds the response size limit; request fewer or smaller records.");
    }
    return result;
  });
}
