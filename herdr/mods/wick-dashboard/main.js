import { createHash } from "crypto";
import { View, div, image } from "gpui-kit";
import { Button, ScrollHandle, h_flex, v_flex } from "gpui-base";
import { appHome, checking, exec, layout, panes, props, readTextFile, settings, setShared, shared, spaces, theme, window } from "herdr";

const MOD = "wick-dashboard"; // Preserve the installed ID for existing layouts and tabs.
const MAGAZINE_TITLE = "Wick Magazine";
const MAGAZINE_LOADING = "Reading Wick Magazine…";
const MAGAZINE_UNAVAILABLE = "This magazine is not available in this scope.";
const SCROLL_CONFIRM_INTERVAL = 16;
const SCROLL_CONFIRM_ATTEMPTS = 8;
const DOCUMENT_BUDGET = 64 * 1024;
// Match the Creations preference wire format. Herdr does not permit importing
// code from another mod, and the Magazine can be the first view to start.
const SERVICE_PREFERENCE = "waystation.local-service.v1";
let profileLoad;
let profileLoaded = false;

function decodeServicePreference(raw) {
  if (raw == null) return null;
  if (typeof raw !== "string" || raw.length > 512) return false;
  try {
    const [url, revision] = JSON.parse(raw);
    if (httpsOrigin(url) && (revision === null || (typeof revision === "string" && /^[0-9a-f-]{36}$/.test(revision))) &&
        JSON.stringify([url, revision]) === raw) return { url, revision };
  } catch {}
  return false;
}

async function loadProfilePreference() {
  const previous = shared(SERVICE_PREFERENCE) ?? null;
  let next = false;
  try {
    const path = `${appHome().replace(/[\\/]+$/, "")}/waystation-local-service.json`;
    const raw = await readTextFile(path, { on: null });
    if (decodeServicePreference(raw) !== false) next = raw;
  } catch {
    console.warn("[Wick Magazine] Could not read the local service URL preference.");
  }
  if (previous === (shared(SERVICE_PREFERENCE) ?? null) && previous !== next) setShared(SERVICE_PREFERENCE, next);
  profileLoaded = true;
}

const uuid = value => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/.test(value);
const stamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const magazineDenied = error => ["unregistered", "scope_unverified", "verification_failed", "edition_unavailable"]
  .includes(error?.code);
const serviceKey = service => createHash("sha256")
  .update(JSON.stringify([service.command, service.args, service.url, service.project ?? null])).digest("hex");
const projectSlug = value => typeof value === "string" && /^[a-z0-9]+(?![\s\S])/.test(value) && value !== "global";
const issueId = value => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*(?![\s\S])/.test(value);

function check(value) {
  if (!value) throw new Error("Invalid magazine reply");
}

// As in the Creations client, only the Spaces block can configure the local
// adapter. Herdr confines module imports to the mod's application directory.
function layoutService() {
  if (!profileLoaded) return null;
  const platform = window()?.platform;
  if (platform !== "linux" && platform !== "windows") return null;
  const pending = [layout()];
  while (pending.length) {
    const node = pending.pop();
    if (node?.id !== "spaces") {
      for (const child of node?.children ?? []) pending.push(child);
      continue;
    }
    const { content } = node;
    const service = content?.props?.waystationService;
    if (content?.mod !== "waystation-creations" || content.props?.part !== "spaces" || !object(service)) return null;
    const { command, args, project } = service;
    const preference = decodeServicePreference(shared(SERVICE_PREFERENCE));
    if (preference === false) return null;
    const url = preference?.url ?? service.url;
    const arg = value => typeof value === "string" && !value.includes("\0");
    if (!arg(command) || !command.trim() || !Array.isArray(args) || !args.every(arg) ||
        (project !== undefined && !projectSlug(project)) || !httpsOrigin(url, !preference)) return null;
    return { command, args: [...args], url, project, revision: preference?.revision ?? undefined };
  }
  return null;
}

// RFC 3492 decoding for a DNS-length A-label. Some URL runtimes pass invalid
// ASCII A-labels through unchanged; validate IDNA by round-tripping Unicode.
// Keep this in sync with Creations (Herdr isolates mod imports).
function decodeALabel(label) {
  const encoded = label.slice(4);
  const delimiter = encoded.lastIndexOf("-");
  const points = Array.from(encoded.slice(0, Math.max(0, delimiter)), char => char.charCodeAt(0));
  let index = 0, code = 128, bias = 72;
  for (let pos = delimiter + 1; pos < encoded.length;) {
    const prior = index;
    let weight = 1;
    for (let k = 36;; k += 36) {
      const char = encoded.charCodeAt(pos++);
      const digit = char >= 97 && char <= 122 ? char - 97 : char >= 48 && char <= 57 ? char - 22 : -1;
      if (digit < 0) return null;
      index += digit * weight;
      if (!Number.isSafeInteger(index)) return null;
      const threshold = Math.max(1, Math.min(26, k - bias));
      if (digit < threshold) break;
      weight *= 36 - threshold;
      if (!Number.isSafeInteger(weight)) return null;
    }
    const length = points.length + 1;
    code += Math.floor(index / length);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
    let delta = Math.floor((index - prior) / (prior === 0 ? 700 : 2));
    delta += Math.floor(delta / length);
    let offset = 0;
    while (delta > 455) { delta = Math.floor(delta / 35); offset += 36; }
    bias = offset + Math.floor(36 * delta / (delta + 38));
    index %= length;
    points.splice(index++, 0, code);
  }
  return points.length ? String.fromCodePoint(...points) : null;
}

function httpsOrigin(value, allowEmptyPort = false) {
  if (typeof value !== "string") return null;
  const match = /^https:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d*))?\/?(?![\s\S])/i.exec(value);
  if (!match || (match[2] === "" && !allowEmptyPort) || (match[2] && +match[2] === 0)) return null;
  try {
    const { hostname, origin } = new URL(value);
    const host = match[1].toLowerCase();
    if (host.startsWith("[")) return hostname.startsWith("[") ? origin : null;
    const labels = host.split(".");
    if (host !== hostname || host.length > 253 ||
        !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    if (labels.some(label => label.startsWith("xn--"))) {
      const unicode = labels.map(label => label.startsWith("xn--") ? decodeALabel(label) : label);
      if (unicode.includes(null) || new URL(`https://${unicode.join(".")}`).hostname !== host) return null;
    }
    return origin;
  } catch {
    return null;
  }
}

function sameService(a, b) {
  return a === b || Boolean(a && b && a.command === b.command && a.url === b.url && a.project === b.project &&
    a.revision === b.revision && a.args.length === b.args.length && a.args.every((arg, i) => arg === b.args[i]));
}

function validScope(scope, pinned) {
  return Array.isArray(scope?.projects) && scope.projects.every(projectSlug) &&
    new Set(scope.projects).size === scope.projects.length &&
    (pinned ? projectSlug(scope.project) && scope.projects.length === 1 && scope.projects[0] === scope.project :
      scope.project === null);
}

function sameScope(a, b) {
  if (!a || !b || a.project !== b.project || a.projects.length !== b.projects.length) return false;
  const members = new Set(a.projects);
  return b.projects.every(project => members.has(project));
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, ...keys) => object(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const nonempty = value => typeof value === "string" && Boolean(value.trim());
// Mirror the model-writable text rules in src/dashboard-document.mjs.
const unsafeCharacters = /[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const markup = /[<>`]|\]\s*\(|\*\*|^\s*#\s/u;
const link = /\/\/|\b(?:javascript|mailto|file|data):\S|\bwww\./iu;
const command = /\$\(|^\s*\$\s|(?:^|[;|&]\s*|\brun\s+)(?:sudo|bash|sh|curl|wget|rm|exec|powershell)\s/iu;
const plain = value => nonempty(value) && !unsafeCharacters.test(value) &&
  !markup.test(value) && !link.test(value) && !command.test(value.trim());

function fitsUtf8(text, limit) {
  if (text.length > limit) return false;
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > limit) return false;
  }
  return true;
}

const withinBudget = value => fitsUtf8(JSON.stringify(value), DOCUMENT_BUDGET);

const magazineId = value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}(?![\s\S])/.test(value);
const magazineDigest = value => typeof value === "string" && /^[0-9a-f]{64}(?![\s\S])/.test(value);
const validScrollOffset = value => Number.isFinite(value) && value >= 0;
const magazineAddressKeys = ["editionId", "storyId", "pageId", "digest"];
const matchesAddress = (value, address) => magazineAddressKeys.every(key => value?.[key] === address[key]);
const scopeKey = scope => createHash("sha256")
  .update(JSON.stringify([scope.project, [...scope.projects].sort()])).digest("hex");
const magazineScope = (scope, pinned) => exact(scope, "project", "projects") && validScope(scope, pinned);
const magazineLabel = (value, max) => plain(value) && fitsUtf8(value, max);
const rasterDimension = value => Number.isInteger(value) && value >= 1 && value <= 2048;
const magazineIllustration = value => exact(value, "digest", "width", "height", "alt", "caption", "credit") &&
  magazineDigest(value.digest) && rasterDimension(value.width) && rasterDimension(value.height) &&
  magazineLabel(value.alt, 512) && magazineLabel(value.caption, 512) && magazineLabel(value.credit, 256);

// Mirror src/magazine-document.mjs at the isolated native mod boundary.
function magazineContents(reply, selector, editionId) {
  const pinned = selector !== undefined;
  check(publicationFields(reply, ["scope", "manifest"], { configuredProject: projectSlug }) &&
    magazineScope(reply.scope, pinned));
  const { scope, manifest } = reply;
  const alias = pinned && scope.project !== selector;
  if (alias ? reply.configuredProject !== selector : Object.hasOwn(reply, "configuredProject")) {
    throw Object.assign(new Error("Magazine scope does not match the configured selector"), { code: "edition_unavailable" });
  }
  if (manifest === null) {
    check(editionId === undefined);
    return null;
  }
  check(exact(manifest, "version", "editionId", "scope", "publishedAt", "title", "cover", "stories") &&
    manifest.version === 1 && uuid(manifest.editionId) && (editionId === undefined || manifest.editionId === editionId) &&
    stamp(manifest.publishedAt) && magazineLabel(manifest.title, 256) && magazineScope(manifest.scope, pinned) &&
    sameScope(manifest.scope, scope) && Array.isArray(manifest.stories) &&
    manifest.stories.length > 0 && manifest.stories.length < 32 && withinBudget(manifest));
  const addresses = [];
  const stories = new Set();
  function add(storyId, descriptor) {
    check(exact(descriptor, "pageId", "digest", "rendererVersion") &&
      magazineId(descriptor.pageId) && magazineDigest(descriptor.digest) && descriptor.rendererVersion === 2 &&
      addresses.length < 32 && !addresses.some(address => address.storyId === storyId && address.pageId === descriptor.pageId));
    addresses.push({ editionId: manifest.editionId, storyId, pageId: descriptor.pageId, digest: descriptor.digest });
  }
  add(null, manifest.cover);
  for (const story of manifest.stories) {
    check(exact(story, "storyId", "title", "teaser", "pages") && magazineId(story.storyId) &&
      !stories.has(story.storyId) && magazineLabel(story.title, 256) && magazineLabel(story.teaser, 512) &&
      Array.isArray(story.pages) && story.pages.length > 0 && story.pages.length < 32);
    stories.add(story.storyId);
    for (const page of story.pages) add(story.storyId, page);
  }
  return { manifest, addresses };
}

function magazinePage(reply, address, manifest) {
  check(publicationFields(reply, [...magazineAddressKeys, "scope", "document", "evidence"],
    { illustration: magazineIllustration }));
  if (!magazineScope(reply.scope, manifest.scope.project !== null) || !sameScope(reply.scope, manifest.scope)) {
    throw Object.assign(new Error("Magazine scope changed"), { code: "edition_unavailable" });
  }
  check(matchesAddress(reply, address));
  const { document, evidence, illustration } = reply;
  check(document?.version === 2 && publicationFields(evidence, ["projects", "issues", "series"], {
    totals: object, coverage: object, sources: object,
  }));
  const page = validatePageContent(document, evidence, reply.scope);
  const sealed = illustration === undefined ? [document, evidence] : [document, evidence, illustration];
  check(createHash("sha256").update(JSON.stringify(sealed)).digest("hex") === address.digest);
  return { ...page, scope: reply.scope, magazineAddress: address, illustration };
}

// Published Magazine evidence still uses these V2 source tool names.
const sourceTools = new Set([
  "wick_dashboard_tree", "wick_dashboard_read", "wick_dashboard_search", "wick_dashboard_git_status",
  "wick_dashboard_git_diff", "wick_dashboard_git_log", "wick_dashboard_issue", "wick_dashboard_observations",
  "wick_dashboard_knowledge", "wick_dashboard_search_closed",
]);
const sourceRef = value => /^(?:source-|retrieved-source-)[A-Za-z0-9_-]{0,95}[A-Za-z0-9](?![\s\S])/.test(value);
const sourceField = (value, limit) => typeof value === "string" && fitsUtf8(value, limit) && !unsafeCharacters.test(value);
const sourcePath = value => sourceField(value, 512) && !/[\\:%<>`]|^~/u.test(value) &&
  value.split("/").every(part => part.trim() && part !== "." && part !== "..");

function pageSources(evidence, members, projects, issues) {
  const sources = new Map();
  if (!Object.hasOwn(evidence, "sources")) return sources;
  check(object(evidence.sources));
  for (const [ref, record] of Object.entries(evidence.sources)) {
    check(sourceRef(ref) && !projects.has(ref) && !issues.has(ref) && object(record));
    const hasPath = Object.hasOwn(record, "path");
    check(exact(record, "tool", "excerpt", "project", ...(hasPath ? ["path"] : [])) &&
      sourceTools.has(record.tool) && sourceField(record.excerpt, 4096) && members.has(record.project) &&
      (!hasPath || sourcePath(record.path)));
    sources.set(ref, record);
  }
  return sources;
}

function publicationFields(item, required, optional = {}) {
  return object(item) && required.every(key => Object.hasOwn(item, key)) &&
    Object.entries(item).every(([key, value]) =>
      required.includes(key) || (Object.hasOwn(optional, key) && optional[key](value)));
}

const typeStyle = {
  emphasis: value => value === "normal" || value === "strong",
  scale: value => ["small", "normal", "large"].includes(value),
  palette: value => ["foreground", "muted", "accent"].includes(value),
};
const roleLabels = new Map([
  ["fact", "Fact"], ["interpretation", "Interpretation"], ["imagination", "Imagination"],
]);
const flowGaps = new Map([["small", 8], ["medium", 16], ["large", 24]]);
const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const paint = value => typeof value === "string" && /^#[0-9a-fA-F]{6}(?![\s\S])/.test(value);

function validateFigure(item, counters) {
  const { width, height, marks } = item;
  check(inRange(width, 1, 4096) && inRange(height, 1, 4096) && width <= height * 8 && height <= width * 8 &&
    Array.isArray(marks) && marks.length > 0 && ++counters.figures <= 16);
  const x = value => inRange(value, 0, width);
  const y = value => inRange(value, 0, height);
  const optionalPaint = { fill: paint, stroke: paint };
  for (const mark of marks) {
    check(++counters.marks <= 512);
    switch (mark?.type) {
      case "line":
        check(publicationFields(mark, ["type", "x1", "y1", "x2", "y2", "stroke"]) &&
          x(mark.x1) && y(mark.y1) && x(mark.x2) && y(mark.y2) && paint(mark.stroke));
        break;
      case "polyline":
        check(publicationFields(mark, ["type", "points", "stroke"]) && paint(mark.stroke) &&
          Array.isArray(mark.points) && mark.points.length >= 2 && mark.points.length <= 64);
        counters.points += mark.points.length;
        check(counters.points <= 2048 && mark.points.every(point =>
          Array.isArray(point) && point.length === 2 && x(point[0]) && y(point[1])));
        break;
      case "rect":
        check(publicationFields(mark, ["type", "x", "y", "width", "height"], optionalPaint) &&
          (mark.fill !== undefined || mark.stroke !== undefined) &&
          x(mark.x) && y(mark.y) && mark.width > 0 && mark.height > 0 &&
          Number.isFinite(mark.width) && Number.isFinite(mark.height) &&
          x(mark.x + mark.width) && y(mark.y + mark.height));
        break;
      case "ellipse":
        check(publicationFields(mark, ["type", "cx", "cy", "rx", "ry"], optionalPaint) &&
          (mark.fill !== undefined || mark.stroke !== undefined) &&
          x(mark.cx) && y(mark.cy) && Number.isFinite(mark.rx) && Number.isFinite(mark.ry) &&
          mark.rx > 0 && mark.ry > 0 &&
          x(mark.cx - mark.rx) && x(mark.cx + mark.rx) && y(mark.cy - mark.ry) && y(mark.cy + mark.ry));
        break;
      default: check(false);
    }
  }
}

// Mirror the published V2 grammar without allowing code or file lookups from
// the document. The map assigns the same depth-first indices as the adapter.
function validatePublication(document, series, refs) {
  check(exact(document, "version", "children") && Array.isArray(document.children) &&
    document.children.length > 0 && withinBudget(document));
  const counters = { nodes: 0, figures: 0, marks: 0, points: 0 };
  const figureIndices = new Map();
  function node(item, depth) {
    check(++counters.nodes <= 128);
    switch (item?.type) {
      case "group":
        check(depth < 4 && publicationFields(item, ["type", "layout", "gap", "children"],
          { weights: value => Array.isArray(value) }) &&
          ["row", "column"].includes(item.layout) && flowGaps.has(item.gap) &&
          Array.isArray(item.children) && item.children.length > 0 &&
          (item.weights === undefined || (item.layout === "row" && item.weights.length === item.children.length &&
            item.weights.every(weight => Number.isInteger(weight) && inRange(weight, 1, 12)))));
        for (const child of item.children) node(child, depth + 1);
        break;
      case "heading":
        check(publicationFields(item, ["type", "text"], typeStyle) && plain(item.text));
        break;
      case "text":
        check(publicationFields(item, ["type", "role", "text", "refs"], typeStyle) &&
          plain(item.text) && roleLabels.has(item.role) && refs(item.refs) &&
          (item.role === "imagination" || item.refs.length > 0));
        break;
      case "metric": {
        const binding = series.get(item.series);
        check(exact(item, "type", "series", "point", "refs") && binding &&
          Number.isInteger(item.point) && inRange(item.point, 0, binding.values.length - 1) &&
          refs(item.refs) && item.refs.length > 0);
        break;
      }
      case "figure":
        check(exact(item, "type", "caption", "alt", "refs", "width", "height", "marks") &&
          plain(item.caption) && plain(item.alt) && refs(item.refs) && item.refs.length > 0);
        validateFigure(item, counters);
        figureIndices.set(item, counters.figures - 1);
        break;
      default: check(false);
    }
  }
  for (const item of document.children) node(item, 0);
  return figureIndices;
}

// The adapter verifies scope and aliases against the service. Recheck the
// bounded, renderer-facing language before exposing any text or chart.
function validatePageContent(document, evidence, scope) {
  check(Array.isArray(evidence?.projects) && Array.isArray(evidence.issues) &&
    Array.isArray(evidence.series) && withinBudget(evidence));
  const members = new Set(scope.projects);
  const projects = new Map(), issues = new Map(), series = new Map();
  for (const record of evidence.projects) {
    check(members.has(record?.project) && !projects.has(record.project) &&
      (record.name === undefined || nonempty(record.name)));
    projects.set(record.project, record);
  }
  for (const record of evidence.issues) {
    check(issueId(record?.id) && members.has(record.project) && !issues.has(record.id) &&
      (record.name === undefined || nonempty(record.name)) &&
      (record.blocked_by === undefined || Array.isArray(record.blocked_by)));
    issues.set(record.id, record);
  }
  for (const record of issues.values()) check(record.blocked_by?.every(id => issues.has(id)) ?? true);
  for (const record of evidence.series) {
    check(nonempty(record?.id) && nonempty(record.unit) && !series.has(record.id) &&
      Array.isArray(record.values) && record.values.every(point =>
        exact(point, "label", "value") && nonempty(point.label) && Number.isFinite(point.value)));
    series.set(record.id, record);
  }
  const sources = pageSources(evidence, members, projects, issues);
  const refs = values => Array.isArray(values) && values.every(ref => projects.has(ref) || issues.has(ref) || sources.has(ref));
  return { document, evidence, projects, issues, series, sources, figureIndices: validatePublication(document, series, refs) };
}

async function requestMagazine(service, operation, params) {
  const { command, args, url, project } = service;
  const request = { url, ...(project === undefined ? {} : { project }), operation: `magazine.${operation}`, params };
  const output = await exec(command, [...args, JSON.stringify(request)], { on: null, timeout: 10_000 });
  check(typeof output?.stdout === "string" && output.stdout.length <= 1028 * 1024);
  const envelope = JSON.parse(output.stdout);
  if (envelope?.ok === false && typeof envelope.error?.code === "string") {
    throw Object.assign(new Error("Publication request rejected"), { code: envelope.error.code });
  }
  check(output.code === 0 && envelope?.ok === true);
  return envelope.result;
}

const sweptServices = new Set();

function sweepIdleGraphics(service) {
  const key = serviceKey(service);
  if (sweptServices.has(key)) return;
  sweptServices.add(key);
  // Another Herdr instance may still be using this cache. Only expire idle files.
  void requestMagazine(service, "sweepGraphics", {}).catch(() => {
    console.warn("[Wick Magazine] idle graphics sweep failed");
  });
}

function graphicsPaths(reply, edition) {
  const address = edition.magazineAddress;
  check(publicationFields(reply, ["scope", "assets", ...magazineAddressKeys],
    { releasable: value => value === true, illustration: object }));
  if (!magazineScope(reply.scope, edition.scope.project !== null) || !sameScope(reply.scope, edition.scope)) {
    throw Object.assign(new Error("Magazine graphics scope changed"), { code: "edition_unavailable" });
  }
  check(matchesAddress(reply, address) &&
    Array.isArray(reply.assets) && reply.assets.length === edition.figureIndices.size);
  const paths = [];
  for (const asset of reply.assets) {
    check(exact(asset, "index", "path") && Number.isInteger(asset.index) &&
      inRange(asset.index, 0, reply.assets.length - 1) && !Object.hasOwn(paths, asset.index) &&
      typeof asset.path === "string" && /^wick-assets\/[0-9a-f]{64}\.svg(?![\s\S])/.test(asset.path));
    paths[asset.index] = asset.path;
  }
  let illustrationPath;
  if (edition.illustration) {
    const raster = reply.illustration;
    check(exact(raster, "digest", "path") && raster.digest === edition.illustration.digest &&
      typeof raster.path === "string" && /^wick-assets\/[0-9a-f]{64}\.png(?![\s\S])/.test(raster.path));
    illustrationPath = raster.path;
  } else check(!Object.hasOwn(reply, "illustration"));
  return { paths, illustrationPath };
}

const hasGraphics = edition => !!(edition?.figureIndices?.size || edition?.illustration);

// Coalesce cleanup across local views of the same edition, not authorization.
// Every new display still makes its own exact-edition graphics request.
const graphicsUses = new Map();

function settleGraphicsUse(use) {
  if (use.displays || use.pending || use.release) return;
  if (!use.releasable) {
    graphicsUses.delete(use.key);
    return;
  }
  use.releasable = false;
  use.release = requestMagazine(use.service, "releaseGraphics", use.address).catch(() => {
    console.warn("[Wick Magazine] graphics release failed", use.address.editionId);
  }).finally(() => {
    use.release = null;
    settleGraphicsUse(use);
  });
}

const copy = (value, size = 15, color) => div().min_w(0).whitespace_normal().text_size(size)
  .when(Boolean(color), el => el.text_color(color)).child(value);
const heading = (value, level = 2) =>
  copy(value, level === 1 ? 20 : 17).role("heading").aria_level(level).font_semibold();

function button(t, id, label, click, { disabled = false } = {}) {
  return Button.new(id).flex().flex_none().min_w(0).h(26).px(7).items_center().rounded(4)
    .text_size(13).font_semibold().text_color(disabled ? t.muted : t.foreground)
    .border(1).border_color("#00000000").hover(s => s.bg(t.hover)).focus(s => s.border_color(t.accent))
    .disabled(disabled).tab_stop(!disabled).accessibility_label(label).child(label)
    .on_click((_event, cx) => { if (!disabled) click(cx); });
}

function sourceLabel(edition, id) {
  const record = edition.sources.get(id);
  if (!record) return projectLabel(edition, id);
  const label = record.path ?? record.tool.slice("wick_dashboard_".length).replaceAll("_", " ");
  return `${projectLabel(edition, record.project)}: ${label}`;
}

const literal = value => value.replace(/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ");
function projectLabel(edition, slug) {
  const name = edition?.projects.get(slug)?.name;
  return name && name !== slug ? `${literal(name)} (${slug})` : slug;
}

function sourceInspection(t, edition, refs, id, label, inspection) {
  const key = `source-${id}`;
  const open = inspection.key === key;
  const action = open ? "Hide sources" : "Inspect sources";
  return v_flex().min_w(0).items_start().gap(4)
    .child(button(t, `wick-${key}`, action, cx => inspection.select(key, cx))
      .accessibility_label(`${action} for ${label}`))
    .when(open, el => el.children([...new Set(refs)].map(ref => {
      const source = edition.sources.get(ref);
      const issue = edition.issues.get(ref);
      const label = issue?.name ? `${ref}: ${literal(issue.name)}` : sourceLabel(edition, ref);
      return v_flex().min_w(0).w_full().gap(2)
        .child(copy(label, 13).font_semibold())
        .when(Boolean(source?.excerpt), item => item.child(copy(source.excerpt, 13)));
    })));
}

function publicationCopy(t, item, isHeading) {
  const size = item.scale === "small" ? 13 : item.scale === "large" ? 21 : isHeading ? 17 : 15;
  return copy(item.text, size, item.palette === "accent" ? t.accent : item.palette === "muted" ? t.muted : t.foreground)
    .line_height(`${Math.ceil(size * 1.4)}px`)
    .when(isHeading, el => el.role("heading").aria_level(2))
    .when(item.emphasis === "strong" || isHeading, el => el.font_semibold());
}

function publicationImage(t, content, item, width, path, unavailable) {
  const imageWidth = Math.min(width, 420, 260 * item.width / item.height);
  if (path && imageWidth > 0) {
    const imageHeight = imageWidth * item.height / item.width;
    content.child(div().role("image").accessibility_label(item.alt)
      .child(image(path).w(imageWidth).h(imageHeight)));
  } else if (unavailable) content.child(copy("Image unavailable.", 13, t.muted));
  return content.child(copy(item.caption).font_semibold()).child(copy(item.alt));
}

function renderPublication(t, edition, item, id, width, inspection, graphics) {
  if (item.type === "group") {
    const gap = flowGaps.get(item.gap) ?? 16;
    const weights = item.weights ?? item.children.map(() => 1);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const columnWidths = weights.map(weight => (width - gap * (weights.length - 1)) * weight / total);
    const row = item.layout === "row" && columnWidths.every(columnWidth => columnWidth >= 220);
    return (row ? h_flex().items_start() : v_flex()).min_w(0).gap(gap)
      .children(item.children.map((child, index) => {
        const childWidth = row ? columnWidths[index] : width;
        return renderPublication(t, edition, child, `${id}-${index}`, childWidth, inspection, graphics)
          .when(row, el => el.w(childWidth).flex_none());
      }));
  }
  if (item.type === "heading") return publicationCopy(t, item, true);

  const content = v_flex().min_w(0).gap(5);
  let label;
  if (item.type === "text") {
    label = roleLabels.get(item.role);
    content.child(copy(label, 13).font_semibold()).child(publicationCopy(t, item, false));
  } else if (item.type === "metric") {
    const series = edition.series.get(item.series);
    const point = series.values[item.point];
    label = `${literal(point.label)} · ${literal(series.id)}`;
    const value = `${point.value} ${literal(series.unit)}`;
    content.child(copy("Fact", 13).font_semibold())
      .child(v_flex().min_w(0).gap(5).role("paragraph").accessibility_label(`${label}: ${value}`)
        .child(copy(label)).child(copy(value).font_semibold()));
  } else {
    label = item.caption;
    const index = edition.figureIndices.get(item);
    content.child(copy("Illustrative figure", 13).font_semibold());
    publicationImage(t, content, item, width, graphics?.paths?.[index], graphics?.unavailable);
  }
  if (item.refs.length) content.child(sourceInspection(t, edition, item.refs, id, label, inspection));
  return content;
}

// Layout and pane copies share this module, but never a service client or
// edition. Each observer compares its own window's previous selection.
const readerCopies = new Map();

function sampleSelection() {
  const space = spaces().find(space => space.active);
  const tab = space?.tabs.find(tab => tab.active);
  const zoomed = tab?.zoomed ? panes().find(pane => pane.tab === tab.id && pane.zoomed)?.pane ?? "" : null;
  return { space: space?.id, tab: tab?.id ?? null, zoomed };
}

function shows(selection, view) {
  return Boolean(selection && view.tab && selection.tab === view.tab &&
    (selection.zoomed === null || selection.zoomed === view.identity));
}

export default class WickMagazine extends View {
  init(_props, cx) {
    this.observer = props()?.observer === true;
    if (this.observer) return;
    this.service = null;
    this.generation = 0;
    this.scroll = ScrollHandle.new();
    this.scrollFocus = cx.focus_handle();
    this.identity = props()?.pane ?? null;
    if (!checking() && !profileLoaded) cx.spawn(async cx => {
      await (profileLoad ??= loadProfilePreference());
      if (!this.closed) {
        this.queueVisit(cx);
        cx.notify();
      }
    });
  }

  observe(selection, cx) {
    this.answerMagazineProbe(selection.space, cx);
    const previous = this.observed;
    this.observed = selection;
    if (!previous || (previous.tab === selection.tab && previous.zoomed === selection.zoomed)) return;
    for (const view of readerCopies.get(previous.tab) ?? []) {
      if (shows(previous, view) && !shows(selection, view)) {
        view.generation++;
        const obsolete = view.graphics;
        const position = view.magazinePosition;
        if (obsolete || position) cx.timer.after(1, () => {
          if (!view.closed && !shows(sampleSelection(), view)) view.captureMagazineScroll(position, true);
          if (view.graphics === obsolete) view.clearGraphics();
        });
      }
    }
  }

  answerMagazineProbe(spaceId, cx) {
    if (!spaceId || this.probeTimer) return;
    const key = `waystation.wick-magazine-probe.v1:${spaceId}`;
    const request = shared(key);
    if (!exact(request, "phase", "nonce", "expiresAt") || request.phase !== "probe" ||
        !uuid(request.nonce) || !stamp(request.expiresAt) || request.expiresAt <= Date.now()) return;
    // The mounted observer runs the same reader code, even on a cold launch
    // with no Wick tab. An acknowledgement proves support without tab or RPC effects.
    this.probeTimer = cx.timer.after(1, () => {
      this.probeTimer = null;
      if (this.closed || sampleSelection().space !== spaceId || request.expiresAt <= Date.now()) return;
      const current = shared(key);
      if (current?.phase === "probe" && current.nonce === request.nonce && current.expiresAt === request.expiresAt) {
        setShared(key, { ...request, phase: "ready" });
      }
    });
  }

  bindTab(selection) {
    if (this.tab || !selection.tab) return;
    const candidates = panes().filter(pane => pane.tab === selection.tab && pane.mod === MOD);
    const pane = this.identity ? candidates.find(pane => pane.pane === this.identity) :
      candidates.find(pane => pane.focused) ?? (candidates.length === 1 ? candidates[0] : null);
    if (!pane) return;
    this.tab = selection.tab;
    this.identity = pane.pane;
    // The sidebar declares this destination before selecting or creating a tab.
    // Restored tabs also read Magazine, regardless of any legacy declaration.
    this.destinationKey = `waystation.wick-destination.v1:${selection.space}`;
    if (!readerCopies.has(this.tab)) readerCopies.set(this.tab, new Set());
    readerCopies.get(this.tab).add(this);
  }

  selected(selection = sampleSelection()) {
    const visible = shows(selection, this);
    if (!visible && this.wasSelected) this.generation++;
    this.wasSelected = visible;
    return visible;
  }

  current(job) {
    if (this.closed || job == null || this.job !== job) return false;
    if (!this.selected() || job.generation !== this.generation) {
      this.leaveSelection();
      return false;
    }
    if (!sameService(job.service, layoutService()) || window()?.visible === false) {
      this.leaveSelection();
      return false;
    }
    return true;
  }

  start(cx, task) {
    const job = { service: this.service, generation: this.generation };
    this.job = job;
    cx.spawn(async cx => {
      try { await task(job); }
      catch (error) {
        if (!this.current(job)) return;
        this.failMagazine(error);
        console.warn(`[Wick Magazine] ${job.operation ?? "request"} failed`);
      } finally {
        if (this.current(job)) {
          this.job = null;
          cx.notify();
        }
      }
    });
  }

  async ask(job, operation, params) {
    check(this.current(job));
    job.operation = operation;
    const reply = await requestMagazine(job.service, operation, params);
    check(this.current(job));
    const pinned = job.service.project !== undefined;
    if (!magazineScope(reply?.scope, pinned)) {
      throw Object.assign(new Error("Invalid magazine scope"), { code: "edition_unavailable" });
    }
    return reply;
  }

  matchesGraphics(display, edition) {
    return Boolean(display && display.edition === edition && display.generation === this.generation &&
      sameService(display.service, this.service));
  }

  graphicsCurrent(display) {
    return !this.closed && this.graphics === display && this.matchesGraphics(display, this.edition) &&
      shows(sampleSelection(), this) && window()?.visible !== false &&
      sameService(display.service, layoutService());
  }

  clearGraphics() {
    const use = this.graphics?.use;
    this.graphics = null;
    if (!use) return;
    use.displays--;
    settleGraphicsUse(use);
  }

  loadGraphics(cx) {
    const edition = this.edition;
    if (!hasGraphics(edition) || this.matchesGraphics(this.graphics, edition)) return;
    this.clearGraphics();
    const service = this.service;
    // Match the adapter's cache ownership, independent of a changed wrapper or
    // textual URL spelling. Requests still use the display's configured adapter.
    const origin = httpsOrigin(service.url, true);
    const address = edition.magazineAddress;
    const key = JSON.stringify([origin, service.project ?? null, scopeKey(edition.scope), address]);
    const use = graphicsUses.get(key) ?? {
      key, address, displays: 0, pending: 0,
    };
    graphicsUses.set(key, use);
    use.displays++;
    use.pending++;
    const display = { edition, service, generation: this.generation, use };
    this.graphics = display;
    cx.spawn(async cx => {
      try {
        // A returning reader must not race a release already sent to the adapter.
        if (use.release) await use.release;
        if (!this.graphicsCurrent(display)) return;
        const reply = await requestMagazine(service, "graphics", address);
        // A successful adapter call may have installed files even if the
        // reply cannot be used to mount them. Release by the request identity.
        if (reply?.releasable === true) {
          use.service = service;
          use.releasable = true;
        }
        const paths = graphicsPaths(reply, edition);
        if (this.graphicsCurrent(display)) Object.assign(display, paths);
      } catch (error) {
        if (!this.graphicsCurrent(display)) return;
        if (magazineDenied(error)) {
          this.cancelJob();
          this.failMagazine(error);
          console.warn("[Wick Magazine] graphics authorization denied", address.editionId);
          cx.notify();
        } else {
          display.unavailable = true;
          console.warn("[Wick Magazine] graphics batch unavailable", address.editionId);
        }
      } finally {
        use.pending--;
        if (this.graphicsCurrent(display)) cx.notify();
        else if (this.graphics === display) this.clearGraphics();
        else settleGraphicsUse(use);
      }
    });
  }

  clearPage() {
    this.clearMagazinePosition();
    this.clearGraphics();
    this.inspected = null;
    this.edition = null;
  }

  clearMagazinePosition() {
    this.scrollSaveTimer?.cancel();
    this.scrollSaveTimer = null;
    const position = this.magazinePosition;
    this.magazinePosition = null;
    position?.confirmTimer?.cancel();
    position?.scroll.release?.();
  }

  cancelJob() {
    this.job = null;
  }

  leaveSelection() {
    this.seenSelection = false;
    this.cancelJob();
    this.captureMagazineScroll(this.magazinePosition);
    this.magazine = null;
    this.clearPage();
  }

  queueVisit(cx) {
    if (this.visitTimer) return;
    // Defer effects until after the frame that describes the saved page.
    this.visitTimer = cx.timer.after(1, cx => {
      this.visitTimer = null;
      this.visit(cx);
    });
  }

  visit(cx) {
    if (this.closed || !this.tab) return;
    if (!this.selected()) {
      if (this.seenSelection) this.leaveSelection();
      return;
    }
    if (this.seenGeneration !== this.generation) this.leaveSelection();
    const service = layoutService();
    if (!sameService(this.service, service)) {
      this.generation++;
      this.service = service;
      this.leaveSelection();
      this.status = null;
      cx.notify();
    }
    if (!service) return;
    if (window()?.visible === false) {
      this.leaveSelection();
      return;
    }
    if (!this.seenSelection) {
      sweepIdleGraphics(service);
      this.seenSelection = true;
      this.seenGeneration = this.generation;
      this.readMagazine(cx, this.savedMagazinePosition());
    } else {
      this.restoreMagazineScroll(cx);
      this.loadGraphics(cx);
    }
  }

  mayAct(generation = this.seenGeneration) {
    return !this.closed && this.selected() && generation === this.generation &&
      this.seenSelection && this.seenGeneration === this.generation && window()?.visible !== false && this.service &&
      sameService(this.service, layoutService());
  }

  magazinePositionKey() {
    return JSON.stringify([this.destinationKey, "position", serviceKey(this.service)]);
  }

  magazineHandoffKey(positionKey) {
    return JSON.stringify([MOD, "position-handoff.v1", this.tab, this.identity, positionKey]);
  }

  savedMagazinePosition() {
    try {
      const key = this.magazinePositionKey();
      const raw = localStorage.getItem(key);
      if (typeof raw !== "string" || raw.length > 512) return null;
      const pointer = JSON.parse(raw);
      if (!publicationFields(pointer, [...magazineAddressKeys, "scope"], { offset: validScrollOffset }) ||
          !uuid(pointer.editionId) ||
          (pointer.storyId !== null && !magazineId(pointer.storyId)) || !magazineId(pointer.pageId) ||
          !magazineDigest(pointer.digest) || !magazineDigest(pointer.scope)) return null;
      const handoffKey = this.magazineHandoffKey(key);
      const handoff = shared(handoffKey);
      if (exact(handoff, ...magazineAddressKeys, "scope", "offset") && matchesAddress(handoff, pointer) &&
          handoff.scope === pointer.scope && validScrollOffset(handoff.offset)) {
        // The observer's storage is a different native namespace. Import only
        // an offset for this reader's existing scoped bookmark.
        this.saveMagazinePosition({ key, handoffKey, pointer }, handoff.offset);
        return { ...pointer, offset: handoff.offset };
      }
      return pointer;
    } catch {}
    return null;
  }

  failMagazine(error) {
    this.clearPage();
    if (magazineDenied(error)) {
      this.magazine = null;
      this.status = MAGAZINE_UNAVAILABLE;
    } else this.status = "Couldn’t read Wick Magazine.";
  }

  readMagazine(cx, pointer) {
    if (!this.mayAct() || this.job) return;
    this.status = MAGAZINE_LOADING;
    this.start(cx, async job => {
      const reply = await this.ask(job, "manifest", pointer ? { editionId: pointer.editionId } : {});
      if (!this.current(job)) return;
      if (pointer && (pointer.scope !== scopeKey(reply.scope) || reply.manifest === null)) {
        throw Object.assign(new Error("Magazine bookmark is no longer authorized"), { code: "edition_unavailable" });
      }
      const magazine = magazineContents(reply, job.service.project, pointer?.editionId);
      if (!magazine) {
        this.status = "No magazine yet.";
        return;
      }
      const address = pointer ? magazine.addresses.find(address => matchesAddress(address, pointer)) : magazine.addresses[0];
      check(address);
      this.magazine = magazine;
      await this.readMagazinePage(job, magazine, address, pointer?.offset);
    });
    cx.notify();
  }

  async readMagazinePage(job, magazine, address, offset = 0) {
    magazine.target = address;
    const reply = await this.ask(job, "page", address);
    if (!this.current(job)) return;
    this.adoptMagazinePage(magazinePage(reply, address, magazine.manifest), address, offset);
  }

  adoptMagazinePage(edition, address, offset = 0) {
    this.edition = edition;
    this.status = null;
    const key = this.magazinePositionKey();
    const position = {
      key,
      handoffKey: this.magazineHandoffKey(key),
      pointer: { ...address, scope: scopeKey(this.edition.scope), offset },
      // Do not attach this handle to a loading view or another page. Their
      // shorter layouts can clamp its offset before the leave callback runs.
      scroll: ScrollHandle.new(),
      phase: "unpainted",
    };
    this.magazinePosition = position;
    if (offset === 0) this.saveMagazinePosition(position, offset);
  }

  saveMagazinePosition(position, offset) {
    try {
      localStorage.setItem(position.key, JSON.stringify({ ...position.pointer, offset }));
      position.pointer.offset = offset;
      if (shared(position.handoffKey) != null) setShared(position.handoffKey, null);
    } catch { console.warn("[Wick Magazine] could not save the reading position"); }
  }

  captureMagazineScroll(position, handoff = false) {
    if (!position || this.magazinePosition !== position) return;
    if (position.wheelStart) {
      this.finishMagazineWheel(position, null, handoff);
      return;
    }
    if (!handoff && position.phase === "revealing") this.confirmMagazineScroll(position);
    if (position.phase !== "ready") return;
    const { y } = position.scroll.offset();
    if (validScrollOffset(y) && y !== position.observedOffset) {
      this.saveMeasuredMagazineScroll(position, y, handoff);
      position.observedOffset = y;
    }
  }

  saveMeasuredMagazineScroll(position, offset, handoff = false) {
    // A resize that fits the entire page can clamp the handle to zero
    // without the user having scrolled back to the top.
    const { scroll } = position;
    if (offset !== 0 || scroll.content_size().height > scroll.viewport_size().height) {
      if (handoff) setShared(position.handoffKey, { ...position.pointer, offset });
      else this.saveMagazinePosition(position, offset);
    }
  }

  queueMagazineWheelSave(cx) {
    const position = this.magazinePosition;
    if (!position) return;
    const { y } = position.scroll.offset();
    if (position.wheelStart) {
      position.wheelStart.moved ||= y !== position.wheelStart.offset;
      position.wheelStart.offset = y;
      return;
    }
    if (position.phase === "revealing") this.confirmMagazineScroll(position);
    const wheel = {
      offset: y,
      moved: position.phase === "ready" && y !== position.observedOffset,
      detach: position.phase === "revealing",
    };
    position.wheelStart = wheel;
    position.confirmTimer?.cancel();
    position.confirmTimer = null;
    position.phase = "wheel";
    const pending = () => this.magazinePosition === position && position.wheelStart === wheel;

    // Sample native movement after the event, before a queued reveal can
    // apply on the next frame. Keep a deferred sample if GPUI has not moved yet.
    cx.spawn(async cx => {
      await Promise.resolve();
      if (pending() && (wheel.moved || position.scroll.offset().y !== wheel.offset)) {
        this.finishMagazineWheel(position, cx);
      }
    });
    this.scrollSaveTimer = cx.timer.after(1, cx => {
      this.scrollSaveTimer = null;
      if (pending()) this.finishMagazineWheel(position, cx);
    });
  }

  finishMagazineWheel(position, cx, handoff = false) {
    const { offset, moved, detach } = position.wheelStart;
    position.wheelStart = null;
    if (!handoff) {
      this.scrollSaveTimer?.cancel();
      this.scrollSaveTimer = null;
    }
    const { y } = position.scroll.offset();
    if (!validScrollOffset(y)) return;
    if (moved || y !== offset) this.saveMeasuredMagazineScroll(position, y, handoff);
    position.phase = "ready";
    position.observedOffset = y;
    if (detach) {
      if (cx && this.mayAct()) {
        const viewport = position.scroll.viewport_size().height;
        this.replaceMagazineScroll(position);
        if (y > 0 && viewport > 0) this.startMagazineReveal(cx, position, y, 0, viewport);
        else cx.notify();
      } else {
        // The hidden handle may still receive the old reveal. Do not sample
        // it again before it is discarded on departure.
        position.phase = "leaving";
      }
    }
  }

  replaceMagazineScroll(position) {
    // A measured native reveal may still be queued on the old handle. Never
    // let that handle move the page after an explicit gesture takes over.
    const retired = position.scroll;
    position.scroll = ScrollHandle.new();
    position.marker = 0;
    retired.release?.();
  }

  restoreMagazineScroll(cx) {
    const position = this.magazinePosition;
    if (position?.phase !== "painted") return;
    const { height: viewport } = position.scroll.viewport_size();
    if (viewport <= 0) return;
    if (position.pointer.offset === 0) {
      position.phase = "ready";
      position.observedOffset = 0;
      this.captureMagazineScroll(position);
      return;
    }
    const max = Math.max(0, position.scroll.content_size().height - viewport);
    const target = Math.min(max, position.pointer.offset);
    const offset = position.scroll.offset().y;
    if (target === offset) {
      position.phase = "ready";
      position.observedOffset = offset;
      return;
    }

    this.startMagazineReveal(cx, position, target, offset, viewport);
  }

  startMagazineReveal(cx, position, target, offset, viewport, recordScroll = false) {
    position.phase = "revealing";
    position.restoreTarget = target;
    position.recordScroll = recordScroll;
    this.revealScrollOffset(target, offset, viewport, position);
    cx.notify();
    this.verifyMagazineScroll(cx, position, SCROLL_CONFIRM_ATTEMPTS);
  }

  confirmMagazineScroll(position) {
    const { y } = position.scroll.offset();
    const target = position.restoreTarget;
    if (!validScrollOffset(y) || (target === 0 ? y !== 0 : y === 0 || Math.abs(y - target) > 1)) return false;
    if (position.recordScroll) this.saveMagazinePosition(position, y);
    position.observedOffset = y;
    position.phase = "ready";
    return true;
  }

  verifyMagazineScroll(cx, position, attempts) {
    // Native prepaint measures the marker but applies the offset on a later
    // frame. Observe the handle without forcing a redraw or consuming the
    // saved offset if movement never completes before leaving this page.
    position.confirmTimer = cx.timer.after(SCROLL_CONFIRM_INTERVAL, cx => {
      position.confirmTimer = null;
      if (this.magazinePosition !== position || position.phase !== "revealing" || !this.mayAct()) return;
      if (!this.confirmMagazineScroll(position) && attempts > 1) this.verifyMagazineScroll(cx, position, attempts - 1);
    });
  }

  openMagazinePage(cx, magazine, address) {
    if (!this.mayAct() || this.magazine !== magazine) return;
    this.captureMagazineScroll(this.magazinePosition);
    this.cancelJob();
    this.clearPage();
    this.status = MAGAZINE_LOADING;
    this.start(cx, job => this.readMagazinePage(job, magazine, address));
    cx.notify();
  }

  magazineChoice(cx, magazine, failure, read) {
    if (!this.mayAct() || this.magazine !== magazine || !this.edition || this.job) return;
    magazine.notice = null;
    this.start(cx, async job => {
      try {
        await read(job);
      } catch (error) {
        if (!this.current(job)) return;
        if (magazineDenied(error)) this.failMagazine(error);
        else magazine.notice = failure;
        console.warn(`[Wick Magazine] ${job.operation ?? "issue lookup"} failed`, magazine.manifest.editionId);
      }
    });
    cx.notify();
  }

  checkLatestMagazine(cx, magazine) {
    this.magazineChoice(cx, magazine, "Couldn’t check for a newer issue.", async job => {
      magazine.offer = null;
      const reply = await this.ask(job, "manifest", {});
      if (!this.current(job)) return;
      const currentScope = magazine.manifest.scope;
      const expanded = currentScope.project === null && reply.scope.project === null &&
        reply.scope.projects.length > currentScope.projects.length &&
        currentScope.projects.every(project => reply.scope.projects.includes(project));
      if (!sameScope(reply.scope, currentScope) && !expanded) {
        this.failMagazine({ code: "edition_unavailable" });
        return;
      }
      const newer = magazineContents(reply, job.service.project);
      const editionId = magazine.manifest.editionId;
      // An empty or different head says nothing about whether the displayed
      // issue still belongs to the current authority, even after pure growth.
      let displayed = newer;
      if (newer?.manifest.editionId !== editionId) {
        const exact = await this.ask(job, "manifest", { editionId });
        if (!this.current(job)) return;
        displayed = exact.manifest === null ? null : magazineContents(exact, job.service.project, editionId);
      }
      if (!displayed || !sameScope(displayed.manifest.scope, magazine.manifest.scope) ||
          !displayed.addresses.some(address => matchesAddress(address, this.edition.magazineAddress))) {
        this.failMagazine({ code: "edition_unavailable" });
        return;
      }
      if (newer && newer.manifest.editionId !== editionId &&
          newer.manifest.publishedAt >= magazine.manifest.publishedAt) magazine.offer = newer;
      else magazine.notice = "No newer issue.";
    });
  }

  openLatestMagazine(cx, magazine, offer) {
    if (!offer || magazine.offer !== offer) return;
    this.magazineChoice(cx, magazine, "Couldn’t open the newer issue.", async job => {
      const address = offer.addresses[0];
      const reply = await this.ask(job, "page", address);
      if (!this.current(job)) return;
      // Validate the selected cover against its own sealed scope and address.
      const edition = magazinePage(reply, address, offer.manifest);
      this.captureMagazineScroll(this.magazinePosition);
      this.clearPage();
      offer.target = address;
      this.magazine = offer;
      this.adoptMagazinePage(edition, address);
    });
  }

  magazineHeader(t, magazine, status, configured, narrow, generation) {
    const title = narrow ? v_flex().gap(2) : h_flex().items_center().justify_between().gap(8);
    const actions = h_flex().gap(2).flex_wrap().items_center();
    const go = (id, label, address) => button(t, `wick-magazine-${id}`, label, cx => {
      if (this.mayAct(generation)) this.openMagazinePage(cx, magazine, address);
    });
    const index = magazine?.addresses.indexOf(magazine.target) ?? -1;
    if (index > 0) {
      actions.child(go("contents", "Contents", magazine.addresses[0]));
      if (index > 1) actions.child(go("previous", "Previous page", magazine.addresses[index - 1]));
      if (index + 1 < magazine.addresses.length) actions.child(go("next", "Next page", magazine.addresses[index + 1]));
    } else if (configured && !magazine && status !== MAGAZINE_LOADING) {
      actions.child(button(t, "wick-magazine-retry", "Check for a magazine", cx => {
        if (this.mayAct(generation)) this.readMagazine(cx, null);
      }, { disabled: Boolean(this.job) }));
    }
    if (magazine && this.edition) {
      const options = { disabled: Boolean(this.job) };
      const offer = magazine.offer;
      actions.child(button(t, "wick-magazine-check-latest", "Check for a newer issue", cx => {
        if (this.mayAct(generation)) this.checkLatestMagazine(cx, magazine);
      }, options));
      if (offer) actions.child(button(t, "wick-magazine-open-latest", "Open newer issue", cx => {
        if (this.mayAct(generation)) this.openLatestMagazine(cx, magazine, offer);
      }, options));
      if (magazine.notice) actions.child(copy(magazine.notice, 12, t.muted));
    }
    return v_flex().flex_none().gap(3).px(narrow ? 10 : 20).py(8).border_b(1).border_color(t.border)
      .child(title.child(heading(MAGAZINE_TITLE, 1)).child(actions));
  }

  renderContents(t, magazine, generation) {
    return v_flex().gap(8).items_start().child(heading("Contents")).children(magazine.manifest.stories.map(story => {
      const firstPage = magazine.addresses.find(address => address.storyId === story.storyId);
      return v_flex().min_w(0).items_start().gap(2)
        .child(Button.new(`wick-magazine-story-${story.storyId}`).min_w(0).p(4).text_size(15).font_semibold()
          .text_color(t.accent).border(1).border_color("#00000000").hover(s => s.bg(t.hover))
          .focus(s => s.border_color(t.accent)).tab_stop(true).accessibility_label(story.title)
          .child(copy(story.title)).on_click((_event, cx) => {
            if (this.mayAct(generation)) this.openMagazinePage(cx, magazine, firstPage);
          }))
        .child(copy(story.teaser, 13, t.muted));
    }));
  }

  scrollByKey(event, cx, position, generation) {
    if (!this.scrollFocus.is_focused()) return;
    if (this.magazinePosition !== position || !this.mayAct(generation)) return;
    const key = event.keystroke;
    const up = key === "up" || key === "pageup";
    if (!up && key !== "down" && key !== "pagedown" && key !== "home" && key !== "end") return;
    const { scroll } = position;
    const { height: viewport } = scroll.viewport_size();
    if (!viewport) return;
    const max = Math.max(0, scroll.content_size().height - viewport);
    const step = key.startsWith("page") ? viewport : 25;
    const offset = scroll.offset().y;
    const target = key === "home" ? 0 : key === "end" ? max :
      Math.max(0, Math.min(max, offset + (up ? -step : step)));
    if (target !== offset || key === "home") {
      this.moveMagazineByKey(cx, position, target, offset, viewport);
    }
    cx.stop_propagation();
  }

  moveMagazineByKey(cx, position, target, offset, viewport) {
    const revealing = position.phase === "revealing" && !this.confirmMagazineScroll(position);
    const detach = revealing || position.wheelStart?.detach;
    position.wheelStart = null;
    position.confirmTimer?.cancel();
    position.confirmTimer = null;
    if (detach) this.replaceMagazineScroll(position);
    const currentOffset = detach ? 0 : offset;
    if (target === currentOffset) {
      position.phase = "ready";
      position.observedOffset = currentOffset;
      this.saveMagazinePosition(position, currentOffset);
      cx.notify();
    } else this.startMagazineReveal(cx, position, target, currentOffset, viewport, true);
  }

  revealScrollOffset(target, offset, viewport, position) {
    // Reveal the leading or trailing edge with a one-unit direct child.
    // A plain ScrollHandle has no writable offset.
    position.marker = target < offset ? target : target + viewport - 1;
    position.scroll.scroll_to_item(0);
  }

  render(cx) {
    const live = !checking() && !this.closed;
    const selection = live ? sampleSelection() : null;
    if (this.observer) {
      if (selection) this.observe(selection, cx);
      return div().size_full();
    }
    if (selection) this.bindTab(selection);
    const selected = selection && this.selected(selection);
    const generation = this.generation;
    const currentSelection = selected && this.seenSelection && this.seenGeneration === generation;
    const t = theme();
    const latestService = layoutService();
    const visible = selected && window()?.visible !== false;
    const configured = !this.closed && this.service !== null && sameService(this.service, latestService);
    const reading = configured && visible && currentSelection;
    const edition = reading ? this.edition : null;
    const magazine = reading ? this.magazine : null;
    const graphics = visible && this.matchesGraphics(this.graphics, edition) ? this.graphics : null;
    const status = !profileLoaded ? MAGAZINE_LOADING :
      !latestService ? "Waystation magazine service is not configured." :
      !reading ? MAGAZINE_LOADING : this.status ?? "No magazine yet.";
    const zoom = settings()?.zoom;
    const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const width = this.widthPx === undefined ? 840 : this.widthPx / scale;
    const narrow = width < 570;
    const pageWidth = Math.max(0, Math.min(850, width - (narrow ? 20 : 52)));
    const content = v_flex().w_full().max_w(850).min_w(0).gap(16).flex_none();
    if (edition) {
      const inspection = {
        key: this.inspected,
        select: (key, cx) => {
          if (!this.mayAct(generation) || this.edition !== edition) return;
          this.inspected = this.inspected === key ? null : key;
          cx.notify();
        },
      };
      content.children(edition.document.children.map((item, i) =>
        renderPublication(t, edition, item, String(i), pageWidth, inspection, graphics)));
      if (edition.illustration) {
        content.child(publicationImage(t, v_flex().min_w(0).gap(5), edition.illustration, pageWidth,
          graphics?.illustrationPath, graphics?.unavailable).child(copy(edition.illustration.credit, 13, t.muted)));
      }
      const coverage = edition.evidence.coverage;
      if (coverage?.partial === true && Number.isSafeInteger(coverage.includedProjects) &&
          Number.isSafeInteger(coverage.totalProjects) && Number.isSafeInteger(coverage.includedIssues) &&
          Number.isSafeInteger(coverage.totalIssues)) {
        content.child(copy(`Evidence included ${coverage.includedProjects} of ${coverage.totalProjects} projects and ` +
          `${coverage.includedIssues} of ${coverage.totalIssues} issues.`, 12, t.muted));
      }
    } else content.child(copy(status, 14, t.muted));
    if (magazine?.target?.storyId === null) content.child(this.renderContents(t, magazine, generation));
    const position = edition ? this.magazinePosition : null;
    const scroll = position?.scroll ?? this.scroll;
    if (selected) {
      if (position?.phase === "unpainted") {
        // The native text can paint before an illustration adds to the scroll
        // extent. Measure a nonzero bookmark only after the matching graphics
        // or their fallback have been rendered, not against the interim layout.
        const waitingForGraphics = position.pointer.offset > 0 && hasGraphics(edition) &&
          !graphics?.paths && !graphics?.unavailable;
        if (!waitingForGraphics) position.phase = "painted";
      }
      const needsScrollVisit = position?.phase === "painted";
      const needsGraphics = hasGraphics(edition) && graphics === null;
      if ((!visible && this.seenSelection) || (visible && (
        !sameService(this.service, latestService) ||
        (configured && (!currentSelection || needsGraphics || needsScrollVisit))
      ))) this.queueVisit(cx);
    }
    return v_flex().id("wick-magazine-root").size_full().min_w(0).min_h(0).font_family("Source Sans 3")
      .bg(t.background).text_color(t.foreground)
      .on_size_change(({ width }, cx) => {
        if (this.widthPx !== width) {
          this.widthPx = width;
          cx.notify();
        }
      })
      .child(this.magazineHeader(t, magazine, status, configured, narrow, generation))
      .child(v_flex().id(position ? "wick-magazine-reading" : "wick-magazine-status").relative().flex_1().min_h(0).min_w(0)
        .items_center().px(narrow ? 10 : 20).py(14)
        .overflow_y_scrollbar().mode("hover").track_scroll(scroll)
        .role("scroll_view").accessibility_label(MAGAZINE_TITLE)
        .track_focus(this.scrollFocus).tab_stop(true)
        .on_key_down((event, cx) => {
          if (position?.scroll === scroll) this.scrollByKey(event, cx, position, generation);
        })
        .when(Boolean(position), el => el.on_scroll_wheel((event, cx) => {
          if ((event.delta?.y || event.delta_lines?.y) && this.magazinePosition === position &&
              position.scroll === scroll && this.mayAct(generation)) {
            this.queueMagazineWheelSave(cx);
          }
        }))
        .child(div().id("wick-scroll-target").absolute().left(0)
          .top(position?.marker ?? 0).size(1))
        .child(content));
  }

  close() {
    this.captureMagazineScroll(this.magazinePosition);
    this.closed = true;
    if (this.observer) {
      this.probeTimer?.cancel();
      return;
    }
    const copies = readerCopies.get(this.tab);
    copies?.delete(this);
    if (copies?.size === 0) readerCopies.delete(this.tab);
    this.visitTimer?.cancel();
    this.clearMagazinePosition();
    this.cancelJob();
    this.clearGraphics();
    this.scrollFocus.release?.();
    this.scroll.release?.();
  }
}
