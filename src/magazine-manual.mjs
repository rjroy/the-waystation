import { createHash, randomUUID } from "node:crypto";
import { validInvestigation } from "./dashboard-investigation.mjs";
import { jsonBytes, label, object, projectSlug } from "./magazine-assignment.mjs";
import { magazinePageDigest, validateMagazineBundle } from "./magazine-document.mjs";
import { openMagazineEvidence } from "./magazine-evidence-worker.mjs";

const copyBytes = 128 * 1024;
const maxAttachments = 4;
const pngBase64Bytes = 4 * Math.ceil(512 * 1024 / 3);
export const magazinePublishBytes = copyBytes + maxAttachments * (pngBase64Bytes + 4096);

const readTool = "wick_dashboard_read";
const roles = new Map([
  ["observation", "fact"], ["interpretation", "interpretation"],
  ["fiction", "imagination"], ["exercise", "imagination"],
]);
const id = value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}(?![\s\S])/u.test(value);
const list = (value, max) => Array.isArray(value) && value.length > 0 && value.length <= max;
function fields(value, required, optional = []) {
  return object(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function validParagraph(paragraph) {
  return fields(paragraph, ["kind", "text", "citationKeys"]) && roles.has(paragraph.kind) &&
    label(paragraph.text, 4096) && Array.isArray(paragraph.citationKeys) &&
    paragraph.citationKeys.length <= 16 && paragraph.citationKeys.every(id) &&
    new Set(paragraph.citationKeys).size === paragraph.citationKeys.length &&
    (paragraph.kind !== "observation" || paragraph.citationKeys.length > 0);
}

const validArtBrief = brief => brief === undefined ||
  (fields(brief, ["alt", "direction"]) && label(brief.alt, 512) && label(brief.direction, 2048));

function validIssue(issue) {
  if (!fields(issue, ["title", "issueNumber", "teaser", "cover", "stories"]) ||
      !label(issue.title, 256) || !Number.isSafeInteger(issue.issueNumber) || issue.issueNumber < 1 ||
      !label(issue.teaser, 512) || !fields(issue.cover, ["contents"], ["illustration"]) ||
      !validArtBrief(issue.cover.illustration) || !list(issue.stories, 31) ||
      !list(issue.cover.contents, 31) || issue.cover.contents.length !== issue.stories.length) return false;
  const stories = new Map();
  for (const story of issue.stories) {
    if (!fields(story, ["id", "title", "teaser", "sections"], ["illustration"]) ||
        !id(story.id) || story.id === "cover" || stories.has(story.id) ||
        !label(story.title, 256) || !label(story.teaser, 512) || !validArtBrief(story.illustration) ||
        !list(story.sections, 16) || !story.sections.every(section =>
          fields(section, ["subheading", "paragraphs"]) && label(section.subheading, 256) &&
          list(section.paragraphs, 32) && section.paragraphs.every(validParagraph))) return false;
    stories.set(story.id, story.title);
  }
  const contents = new Set();
  for (const entry of issue.cover.contents) {
    if (!fields(entry, ["storyId", "title", "line"]) || !stories.has(entry.storyId) ||
        stories.get(entry.storyId) !== entry.title || contents.has(entry.storyId) || !label(entry.line, 512)) return false;
    contents.add(entry.storyId);
  }
  return true;
}

function validSources(issue, sourceFile) {
  if (!fields(sourceFile, ["sources"], ["note"]) ||
      (sourceFile.note !== undefined && (typeof sourceFile.note !== "string" || sourceFile.note.length > 4096)) ||
      !object(sourceFile.sources) || Object.keys(sourceFile.sources).length > 32) return false;
  for (const [key, source] of Object.entries(sourceFile.sources)) {
    if (!id(key) || !fields(source, ["tool", "input", "endLine", "anchor"], ["supports"]) || source.tool !== readTool ||
        !fields(source.input, ["project", "path", "startLine"]) || !validInvestigation(readTool, source.input, 2) ||
        !Number.isSafeInteger(source.endLine) || source.endLine < source.input.startLine ||
        source.endLine - source.input.startLine >= 100 || !label(source.anchor, 512) ||
        (source.supports !== undefined && (typeof source.supports !== "string" || source.supports.length > 4096))) return false;
  }
  return issue.stories.every(story => story.sections.every(section => section.paragraphs.every(paragraph =>
    paragraph.citationKeys.every(key => Object.hasOwn(sourceFile.sources, key)))));
}

export function validAuthoredMagazine(input) {
  if (!fields(input, ["project", "issue", "sources"], ["attachments"]) ||
      (input.project !== null && !projectSlug(input.project))) return false;
  const { project, issue, sources, attachments } = input;
  if (jsonBytes({ project, issue, sources }) > copyBytes || !validIssue(issue) || !validSources(issue, sources)) return false;
  if (attachments === undefined) return true;
  if (!object(attachments) || Object.keys(attachments).length > maxAttachments) return false;
  const destinations = new Set(["cover", ...issue.stories.map(story => story.id)]);
  return Object.entries(attachments).every(([key, attachment]) =>
    destinations.has(key) && fields(attachment, ["illustration", "illustrationBytes"]) &&
    fields(attachment.illustration, ["digest", "width", "height", "alt", "caption", "credit"]) &&
    typeof attachment.illustrationBytes === "string" && attachment.illustrationBytes.length <= pngBase64Bytes &&
    jsonBytes(attachment.illustration) <= 4096);
}

// JSON objects are unordered, but story, section and paragraph order matter.
// Keep only the digest in the job ledger, not a copy of the private manuscript.
export function authoredMagazineDigest(input) {
  return createHash("sha256").update(JSON.stringify(input, (_key, value) =>
    object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value,
  )).digest("hex");
}

const heading = text => ({ type: "heading", text });
const prose = (text, role = "imagination", refs = []) => ({ type: "text", role, text, refs });

function manuscriptBundle({ issue, attachments }, scope, cited, publishedAt) {
  const editionId = randomUUID();
  const pages = [];
  function page(storyId, children, sources = {}) {
    const pageId = randomUUID();
    const document = { version: 2, children };
    const projects = [...new Set(Object.values(sources).map(source => source.project))].map(project => ({ project }));
    const evidence = { projects, issues: [], series: [], sources };
    const destination = storyId ?? "cover";
    const art = attachments && Object.hasOwn(attachments, destination) ? attachments[destination] : undefined;
    const digest = magazinePageDigest(document, evidence, art?.illustration);
    pages.push({ editionId, storyId, pageId, digest, scope, document, evidence, ...art });
    return { pageId, digest, rendererVersion: 2 };
  }
  const cover = page(null, [
    heading(issue.title), prose(`Issue ${issue.issueNumber}`), prose(issue.teaser),
    ...issue.cover.contents.flatMap(entry => [heading(entry.title), prose(entry.line)]),
  ]);
  const stories = issue.stories.map(story => {
    const sources = {};
    const children = [heading(story.title), prose(story.teaser)];
    for (const section of story.sections) {
      children.push(heading(section.subheading));
      for (const paragraph of section.paragraphs) {
        const refs = paragraph.citationKeys.map(key => {
          const { ref, source } = cited.get(key);
          sources[ref] = source;
          return ref;
        });
        // V2 reserves its interpretation role for sourced prose. Keep an
        // uncited editorial reflection as creative copy, not a checked claim.
        const role = paragraph.kind === "interpretation" && !refs.length ? "imagination" : roles.get(paragraph.kind);
        children.push(prose(paragraph.text, role, refs));
      }
    }
    return { storyId: story.id, title: story.title, teaser: story.teaser, pages: [page(story.id, children, sources)] };
  });
  return validateMagazineBundle({
    manifest: { version: 1, editionId, scope, publishedAt, title: issue.title, cover, stories },
    pages,
  });
}

export async function produceAuthoredMagazine({ store, dashboardDirectory, scope, binding, draft, now, checkLease }) {
  if (!draft.issue.stories.every(story => story.sections.some(section => section.paragraphs.some(paragraph =>
    paragraph.citationKeys.length && ["observation", "interpretation"].includes(paragraph.kind))))) {
    return { reason: "feature_without_evidence" };
  }
  const authority = await openMagazineEvidence({ store, scope, knowledge: [], dashboardDirectory, exactScope: true });
  try {
    checkLease();
    if (authority.binding !== binding) return { reason: "evidence_or_scope_changed" };
    const cited = new Map(), dependencies = new Map();
    for (const story of draft.issue.stories) {
      for (const key of story.sections.flatMap(section => section.paragraphs.flatMap(paragraph => paragraph.citationKeys))) {
        if (cited.has(key)) continue;
        const { input, endLine, anchor } = draft.sources.sources[key];
        const { source, dependency, anchorFragments } = await authority.read(readTool, input, endLine);
        checkLease();
        if (!dependency || !source || !anchorFragments?.some(fragment => fragment.includes(anchor))) {
          return { reason: "source_unverified" };
        }
        const query = JSON.stringify(dependency.params);
        if (dependencies.has(query) && dependencies.get(query).digest !== dependency.digest) {
          return { reason: "evidence_or_scope_changed" };
        }
        dependencies.set(query, dependency);
        cited.set(key, { source, ref: `source-${randomUUID()}` });
      }
    }
    const observed = [...dependencies.values()];
    try { await authority.revalidate(observed); }
    catch { return { reason: "evidence_or_scope_changed" }; }
    checkLease();
    let bundle;
    try { bundle = manuscriptBundle(draft, scope, cited, now()); }
    catch { return { reason: "bundle_preflight_failed" }; }
    return { status: "ready", bundle, receipt: { version: 1, binding, dependencies: observed } };
  } finally {
    await authority.close();
  }
}
