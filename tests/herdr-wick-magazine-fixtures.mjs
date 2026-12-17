import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { figure, group, page, prose, sourceId } from "./herdr-wick-publication-fixtures.mjs";

// Synthetic candidate evidence, not claims about active Waystation projects.
export const magazineScope = { project: null, projects: ["alpha", "beta", "dormant", "silent"] };
export const privateSentinel = "PRIVATE-FIXTURE-SENTINEL-49";
export const unsupportedConnection = "The moth inspired the restore verifier.";
export const portfolio = {
  alpha: {
    name: "Margin Notes", path: "field-notes/moth.txt",
    excerpt: "Three readers noticed the moth turning toward the next paragraph.",
  },
  beta: {
    name: "Cold Store", path: "restore/check.txt",
    excerpt: "The verifier rejected eleven damaged backups before restore.",
  },
  dormant: {
    name: "Field Archive", path: "knowledge/repair.md", dormant: true,
    excerpt: "The old repair guide recommends keeping an untouched source copy.",
  },
  silent: { name: "Silent Project", usableSources: [] },
  unpublished: { hypothesis: unsupportedConnection, privateNote: privateSentinel },
};

export const copy = {
  cover: "Small signals and reliable repairs",
  short: "A moth in the margin",
  shortFact: "The moth turns toward the next paragraph.",
  shortReading: "A tiny movement may point without interrupting.",
  shortAlt: "Two wings and an arrow point toward the margin.",
  feature: "Before a backup is trusted",
  featureFact: "Cold Store verifies a backup before restoring it.",
  featureAlt: "A damaged backup stops before the restore step.",
  secondPage: "Keep an untouched copy",
  secondFact: "The Field Archive repair guide keeps the source copy untouched.",
};

const emptyEvidence = () => ({ projects: [], issues: [], series: [], sources: {} });
const heading = text => ({ type: "heading", text });
const localSeries = "count";
const metric = () => ({ type: "metric", series: localSeries, point: 0, refs: [sourceId] });
const illustrated = (caption, alt, marks) => ({ ...figure(caption, structuredClone(marks)), alt });
const mothArt = [
  { type: "ellipse", cx: 25, cy: 20, rx: 11, ry: 8, fill: "#963458" },
  { type: "ellipse", cx: 25, cy: 40, rx: 11, ry: 8, fill: "#963458" },
  { type: "line", x1: 39, y1: 30, x2: 80, y2: 30, stroke: "#2468ac" },
  { type: "polyline", points: [[71, 24], [80, 30], [71, 36]], stroke: "#2468ac" },
];
const restoreArt = [
  { type: "rect", x: 12, y: 22, width: 16, height: 16, fill: "#963458" },
  { type: "line", x1: 28, y1: 30, x2: 48, y2: 30, stroke: "#2468ac" },
  { type: "line", x1: 48, y1: 12, x2: 48, y2: 48, stroke: "#2468ac" },
  { type: "rect", x: 68, y: 22, width: 20, height: 16, fill: "#2468ac" },
];
const editionId = number => `66666666-6666-4666-8666-${String(number).padStart(12, "0")}`;
export const sha256 = value => createHash("sha256").update(value).digest("hex");

export function sealMagazinePage(record) {
  const { document, evidence, illustration } = record;
  record.digest = sha256(JSON.stringify(
    illustration === undefined ? [document, evidence] : [document, evidence, illustration],
  ));
  return record;
}

function captured(project, label, value, unit, tool = "wick_dashboard_read") {
  const { name, path, excerpt } = portfolio[project];
  return {
    projects: [{ project, name }], issues: [],
    series: label ? [{ id: localSeries, unit, values: [{ label, value }] }] : [],
    sources: { [sourceId]: { tool, project, path, excerpt } },
  };
}

const destination = ({ pageId, digest }) => ({ pageId, digest, rendererVersion: 2 });
export const magazineAddress = ({ editionId, storyId, pageId, digest }) => ({ editionId, storyId, pageId, digest });

export function magazineBundle({ standalone = false, number = standalone ? 2 : 1 } = {}) {
  const scope = structuredClone(magazineScope);
  const id = editionId(number);
  const record = (storyId, pageId, document, evidence) =>
    sealMagazinePage({ scope, editionId: id, storyId, pageId, document, evidence });
  const title = standalone ? "Field sketch" : copy.cover;
  const cover = record(null, "cover", page(heading(title)), emptyEvidence());
  const short = record("moth", "margin", page(heading(copy.short), group("row", [
    group("column", [prose("fact", copy.shortFact), metric()]),
    group("column", [
      prose("interpretation", copy.shortReading), illustrated("Attention at the margin", copy.shortAlt, mothArt),
    ]),
  ], [1, 1])), captured("alpha", "Noticed the turn", 3, "readers"));
  const feature = record("restore", "verifier", page(
    heading(copy.feature), prose("fact", copy.featureFact), metric(), illustrated("The verification gate", copy.featureAlt, restoreArt),
  ), captured("beta", "Rejected before restore", 11, "backups"));
  const followup = record("restore", "repair", page(
    heading(copy.secondPage), prose("fact", copy.secondFact),
  ), captured("dormant", null, null, null, "wick_dashboard_knowledge"));
  const stories = [{ storyId: "moth", title: copy.short, teaser: "A movement at the edge of the page.", pages: [destination(short)] }];
  if (!standalone) stories.push({
    storyId: "restore", title: copy.feature, teaser: "A gate that protects a restore.", pages: [destination(feature), destination(followup)],
  });
  return {
    manifest: { version: 1, editionId: id, scope, publishedAt: Date.parse("2026-12-13T12:00:00Z") + number,
      title, cover: destination(cover), stories },
    pages: standalone ? [cover, short] : [cover, short, feature, followup],
  };
}

export const readerDestinationKey = space => `waystation.wick-destination.v1:${space}`;

function pngChunk(type, data) {
  const kind = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  kind.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

// Deterministic pixels, not authored art. Make indexed and RGB PNG fixtures
// without any image tools. Filter and comment overrides produce rejection cases.
export function fixturePng({
  width = 2, height = 1, indexed = true, level = 9, tone = 30, filter = 0, comment,
} = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = indexed ? 3 : 2;
  const stride = 1 + width * (indexed ? 1 : 3);
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    rows[y * stride] = filter;
    for (let x = 1; x < stride; x++) rows[y * stride + x] = indexed ? x % 2 : (tone + x) % 256;
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    ...(indexed ? [pngChunk("PLTE", Buffer.from([tone, 50, 210, 240, 200, 90]))] : []),
    ...(comment === undefined ? [] : [pngChunk("tEXt", Buffer.from(`Comment\0${comment}`, "latin1"))]),
    pngChunk("IDAT", deflateSync(rows, { level })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function addMagazineIllustration(bundle, index, {
  bytes = fixturePng(), width = 2, height = 1,
} = {}) {
  const record = bundle.pages[index];
  const subject = index === 0 ? "Cover" : `Story page ${index}`;
  record.illustration = {
    digest: sha256(bytes), width, height,
    alt: `${subject}: two contrasting color samples.`,
    caption: `${subject} raster illustration.`,
    credit: `${subject} test fixture.`,
  };
  record.illustrationBytes = bytes.toString("base64");
  sealMagazinePage(record);
  const descriptor = index === 0 ? bundle.manifest.cover : bundle.manifest.stories
    .find(story => story.storyId === record.storyId).pages.find(page => page.pageId === record.pageId);
  descriptor.digest = record.digest;
  return record;
}

export function magazineReaderPage({ illustrationBytes, ...page }) {
  return page;
}
