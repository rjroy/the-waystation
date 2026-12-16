import { createHash } from "node:crypto";
import { dashboardEvidenceInScope } from "./dashboard-client.mjs";
import { isDashboardPlainText, validateDashboardDocument } from "./dashboard-document.mjs";
import { uuidPattern } from "./knowledge-transaction.mjs";
import { isMagazinePngDimension, validateMagazinePng } from "./magazine-png.mjs";

const MANIFEST_BYTES = 64 * 1024;
const ISSUE_BYTES = 8 * 1024 * 1024;
const PAGE_BYTES = 1024 * 1024;
const MAX_PAGES = 32;
const destinationId = value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}(?![\s\S])/.test(value);
const projectSlug = value => typeof value === "string" && /^[a-z0-9]+(?![\s\S])/.test(value) && value !== "global";
const digest = value => typeof value === "string" && /^[0-9a-f]{64}(?![\s\S])/.test(value);
const label = (value, limit) => isDashboardPlainText(value) && Buffer.byteLength(value) <= limit;
const key = (storyId, pageId) => JSON.stringify([storyId, pageId]);

function exact(value, ...keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(field => Object.hasOwn(value, field));
}

function requireMagazine(condition, reason) {
  if (!condition) throw new Error(`Invalid magazine: ${reason}`);
}

function validScope(scope) {
  return exact(scope, "project", "projects") && Array.isArray(scope.projects) &&
    scope.projects.every(projectSlug) && new Set(scope.projects).size === scope.projects.length &&
    (scope.project === null || (scope.projects.length === 1 && scope.projects[0] === scope.project));
}

function sameScope(left, right) {
  const members = new Set(left.projects);
  return left.project === right.project && members.size === right.projects.length &&
    right.projects.every(project => members.has(project));
}

function destinations(manifest) {
  requireMagazine(
    exact(manifest, "version", "editionId", "scope", "publishedAt", "title", "cover", "stories") &&
    manifest.version === 1 && typeof manifest.editionId === "string" && uuidPattern.test(manifest.editionId) &&
    validScope(manifest.scope) && Number.isSafeInteger(manifest.publishedAt) &&
    manifest.publishedAt >= 0 && manifest.publishedAt <= 8.64e15 && label(manifest.title, 256) &&
    Array.isArray(manifest.stories) && manifest.stories.length > 0 && manifest.stories.length < MAX_PAGES &&
    Buffer.byteLength(JSON.stringify(manifest)) <= MANIFEST_BYTES, "manifest");

  const pages = new Map();
  const stories = new Set();
  function add(storyId, descriptor) {
    requireMagazine(exact(descriptor, "pageId", "digest", "rendererVersion") &&
      destinationId(descriptor.pageId) && digest(descriptor.digest) && descriptor.rendererVersion === 2,
    "page descriptor or renderer");
    const address = key(storyId, descriptor.pageId);
    requireMagazine(!pages.has(address) && pages.size < MAX_PAGES, "duplicate destination or too many pages");
    pages.set(address, descriptor.digest);
  }
  add(null, manifest.cover);
  for (const story of manifest.stories) {
    requireMagazine(exact(story, "storyId", "title", "teaser", "pages") && destinationId(story.storyId) &&
      !stories.has(story.storyId) && label(story.title, 256) && label(story.teaser, 512) &&
      Array.isArray(story.pages) && story.pages.length > 0 && story.pages.length < MAX_PAGES, "story");
    stories.add(story.storyId);
    for (const page of story.pages) add(story.storyId, page);
  }
  return pages;
}

// The illustration descriptor binds its bytes through its own digest. Keep
// the original seal for legacy pages. Address and scope are checked separately.
export function magazinePageDigest(document, evidence, illustration) {
  return createHash("sha256").update(JSON.stringify(
    illustration === undefined ? [document, evidence] : [document, evidence, illustration],
  )).digest("hex");
}

const edition = value => typeof value === "string" && uuidPattern.test(value);
export function validMagazineInput(operation, input) {
  if (operation === "manifest") return exact(input) || (exact(input, "editionId") && edition(input.editionId));
  return operation === "page" && exact(input, "editionId", "storyId", "pageId", "digest") &&
    edition(input.editionId) && (input.storyId === null || destinationId(input.storyId)) &&
    destinationId(input.pageId) && digest(input.digest);
}

const pageFields = ["editionId", "storyId", "pageId", "digest", "scope", "document", "evidence"];

function validatePage(page) {
  const illustrated = Object.hasOwn(page ?? {}, "illustration") || Object.hasOwn(page ?? {}, "illustrationBytes");
  requireMagazine(exact(page, ...pageFields, ...(illustrated ? ["illustration", "illustrationBytes"] : [])) &&
    page.document?.version === 2 && dashboardEvidenceInScope(page.evidence, page.scope), "page version or evidence");
  validateDashboardDocument(page.document, page.evidence, { capturedProjects: page.scope.projects });
  if (illustrated) {
    const { illustration, illustrationBytes } = page;
    requireMagazine(exact(illustration, "digest", "width", "height", "alt", "caption", "credit") &&
      digest(illustration.digest) && isMagazinePngDimension(illustration.width) && isMagazinePngDimension(illustration.height) &&
      label(illustration.alt, 512) && label(illustration.caption, 512) && label(illustration.credit, 256) &&
      Buffer.byteLength(JSON.stringify(page)) <= PAGE_BYTES, "illustration descriptor or page budget");
    validateMagazinePng(illustrationBytes, illustration);
  }
  requireMagazine(magazinePageDigest(page.document, page.evidence, page.illustration) === page.digest, "page digest mismatch");
}

export function validateMagazineResult(operation, input, result, project) {
  requireMagazine(validMagazineInput(operation, input) && validScope(result?.scope) &&
    result.scope.project === (project ?? null), "result scope");
  if (operation === "manifest") {
    requireMagazine(exact(result, "scope", "manifest"), "manifest response");
    if (result.manifest === null && input.editionId === undefined) return;
    destinations(result.manifest);
    requireMagazine((!input.editionId || input.editionId === result.manifest.editionId) &&
      sameScope(result.scope, result.manifest.scope), "manifest identity");
  } else {
    requireMagazine(Object.keys(input).every(field => input[field] === result[field]), "page identity");
    validatePage(result);
  }
}

export function validateMagazineBundle(bundle, { maxBytes = ISSUE_BYTES } = {}) {
  requireMagazine(exact(bundle, "manifest", "pages") && Array.isArray(bundle.pages) &&
    bundle.pages.length <= MAX_PAGES, "bundle shape or page count");
  const { manifest, pages } = bundle;
  const expected = destinations(manifest);
  requireMagazine(pages.length === expected.size, "stored page count does not match contents");
  requireMagazine(Number.isSafeInteger(maxBytes) && maxBytes > 0 &&
    Buffer.byteLength(JSON.stringify(bundle)) <= Math.min(maxBytes, ISSUE_BYTES), "serialized issue budget");

  for (const page of pages) {
    requireMagazine(page?.editionId === manifest.editionId && (page.storyId === null || destinationId(page.storyId)) &&
      destinationId(page.pageId) && digest(page.digest) &&
      validScope(page.scope) && sameScope(page.scope, manifest.scope), "page address or scope");
    const address = key(page.storyId, page.pageId);
    requireMagazine(expected.get(address) === page.digest, "unreachable, duplicate or mismatched page");
    expected.delete(address);
    validatePage(page);
  }
  return bundle;
}
