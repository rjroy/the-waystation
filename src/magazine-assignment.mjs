import { isDashboardPlainText } from "./dashboard-document.mjs";
import { validKnowledgePath } from "./knowledge-transaction.mjs";
import { validWickModel } from "./wick-model.mjs";

export const magazineInputBytes = 32 * 1024;
export const magazineOutputBytes = 256 * 1024;
export const magazineResultBytes = 16 * 1024;
export const magazineAggregateBytes = 64 * 1024;
export const magazineKinds = ["pitch", "commission", "article", "review", "select"];
export const directoryTool = "wick_magazine_directory";
export const knowledgeIndexTool = "wick_magazine_knowledge_index";
export const draftPageTool = "wick_magazine_draft_page";
export const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value));
export const magazineReviewReceipt = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{43}(?![\s\S])/u.test(value);
export const projectSlug = (value) => typeof value === "string" && /^[a-z0-9]{1,252}$/u.test(value) && value !== "global";
export const label = (value, cap) => isDashboardPlainText(value) && Buffer.byteLength(value) <= cap;
export const object = (value) => value !== null && typeof value === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, ...keys) => object(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const id = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/u.test(value);
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const ids = (value) => Array.isArray(value) && value.length <= 64 && value.every(id) &&
  new Set(value).size === value.length;

export function validMagazineProvider(provider) {
  if (!exact(provider, "endpoint", "model", "revision") || !validWickModel(provider.model) ||
      !id(provider.revision) || typeof provider.endpoint !== "string" || provider.endpoint.length > 512) return false;
  try {
    const url = new URL(provider.endpoint);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
      !url.pathname.endsWith("/") && !/%|\\/u.test(provider.endpoint) && url.href === provider.endpoint;
  } catch { return false; }
}

export function validMagazineAuthorization(value) {
  if (!exact(value, "scope", "provider", "budget", "knowledge") || !validMagazineProvider(value.provider)) return false;
  const { scope, budget, knowledge } = value;
  return exact(scope, "project", "projects") && Array.isArray(scope.projects) && scope.projects.length > 0 &&
    scope.projects.every(projectSlug) && new Set(scope.projects).size === scope.projects.length &&
    (scope.project === null || (scope.projects.length === 1 && scope.projects[0] === scope.project)) &&
    exact(budget, "maxAssignments", "maxCost", "maxActiveMs") &&
    Number.isSafeInteger(budget.maxAssignments) && budget.maxAssignments > 0 && budget.maxAssignments <= 8 &&
    Number.isFinite(budget.maxCost) && budget.maxCost > 0 &&
    Number.isSafeInteger(budget.maxActiveMs) && budget.maxActiveMs > 0 && budget.maxActiveMs <= 40 * 60_000 &&
    Array.isArray(knowledge) && knowledge.length <= 256 && knowledge.every((entry) =>
      exact(entry, "project", "path") && projectSlug(entry.project) && validKnowledgePath(entry.path));
}

export function validMagazineAssignment(assignment) {
  return exact(assignment, "kind", "input") && magazineKinds.includes(assignment.kind) &&
    object(assignment.input) && jsonBytes(assignment.input) <= magazineInputBytes;
}

export function magazineOutput(kind, output) {
  let valid;
  switch (kind) {
    case "pitch":
      valid = exact(output, "pitches") && Array.isArray(output.pitches) && output.pitches.length <= 64 &&
        output.pitches.every((pitch) => exact(pitch, "project", "angle", "contribution") &&
          projectSlug(pitch.project) && label(pitch.angle, 1024) && label(pitch.contribution, 1024));
      break;
    case "commission":
      valid = (exact(output, "candidateIds") || exact(output, "candidateIds", "combinations")) &&
        ids(output.candidateIds) && (output.combinations === undefined ||
          (Array.isArray(output.combinations) && output.combinations.length <= 8 &&
            output.combinations.every((item) => exact(item, "candidateIds", "angle", "contribution") &&
              ids(item.candidateIds) && item.candidateIds.length >= 2 &&
              label(item.angle, 256) && label(item.contribution, 512))));
      break;
    case "article":
      valid = (exact(output, "candidateId", "pages") || exact(output, "candidateId", "pages", "projectCard")) &&
        id(output.candidateId) &&
        Array.isArray(output.pages) && output.pages.length > 0 && output.pages.length <= 31 &&
        output.pages.every((page) => exact(page, "document") && page.document?.version === 2 &&
          Array.isArray(page.document.children) && jsonBytes(page.document) <= 64 * 1024) &&
        (output.projectCard === undefined || (exact(output.projectCard, "findings", "questions") &&
          Array.isArray(output.projectCard.findings) && output.projectCard.findings.length <= 8 &&
          output.projectCard.findings.every((finding) => exact(finding, "text", "sourceId") &&
            label(finding.text, 512) && id(finding.sourceId)) &&
          Array.isArray(output.projectCard.questions) && output.projectCard.questions.length <= 8 &&
          output.projectCard.questions.every((question) => label(question, 512))));
      break;
    case "review":
      valid = (exact(output, "candidateId", "revision", "pageDigests", "decision", "reason") ||
        exact(output, "candidateId", "revision", "pageDigests", "decision", "reason", "receipts")) &&
        id(output.candidateId) && id(output.revision) && Array.isArray(output.pageDigests) &&
        output.pageDigests.length <= 31 && output.pageDigests.every(digest) &&
        (output.receipts === undefined || (Array.isArray(output.receipts) && output.receipts.length <= 24 &&
          output.receipts.every(magazineReviewReceipt) && new Set(output.receipts).size === output.receipts.length)) &&
        ["accept", "revise", "defer", "hold"].includes(output.decision) && label(output.reason, 1024);
      break;
    case "select":
      valid = exact(output, "slateRevision", "decision", "order", "reason") &&
        id(output.slateRevision) && ids(output.order) &&
        ["issue", "special", "standalone", "revise", "hold"].includes(output.decision) && label(output.reason, 1024);
      break;
  }
  if (!valid || jsonBytes(output) > magazineOutputBytes) throw new Error("Invalid magazine assignment output");
  return output;
}

const research = new Set([
  "tree", "read", "search", "git_status", "git_diff", "git_log", "issue", "observations", "knowledge", "search_closed",
].map((name) => `wick_dashboard_${name}`));
export const isMagazinePrivateTool = (name) => [directoryTool, knowledgeIndexTool, draftPageTool].includes(name);
export function magazineToolAllowed(kind, name) {
  if (kind === "pitch") return name === directoryTool || name === knowledgeIndexTool || research.has(name);
  if (kind === "article") return [knowledgeIndexTool, draftPageTool, "wick_dashboard_check_draft"].includes(name) || research.has(name);
  return ["review", "select"].includes(kind) && name === draftPageTool;
}

export function validMagazinePageRequest(tool, args) {
  if (!object(args) || (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 32)) ||
      (args.cursor !== undefined && !id(args.cursor))) return false;
  const only = (...keys) => Object.keys(args).every((key) => ["cursor", "limit", ...keys].includes(key));
  if (tool === directoryTool) return only();
  if (tool === knowledgeIndexTool) return only("project", "query") && projectSlug(args.project) &&
    (args.query === undefined || (typeof args.query === "string" && args.query.length <= 256 &&
      args.query.trim() && !/[\p{Cc}\p{Cs}]/u.test(args.query)));
  return tool === draftPageTool && only("candidateId", "revision", "pageId") &&
    id(args.candidateId) && id(args.revision) && id(args.pageId);
}
