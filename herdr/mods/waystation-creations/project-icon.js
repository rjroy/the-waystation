import { createHash } from "crypto";
import { projectIconAsset } from "./cached-icons.js";
import { appHome, readTextFile, writeTextFile } from "herdr";

// Stage static SVG artwork without CSS, scripting, hyperlinking, animation,
// XML entity declarations, or external image/font/resource loading. A known
// exporter style and signature may be validated and discarded at the root.
const elements = new Set(`svg g defs title desc path rect circle ellipse line polygon polyline
  linearGradient radialGradient stop clipPath mask metadata recraft-signature`.split(/\s+/));
const attributes = new Set(`id version viewBox width height preserveAspectRatio x y x1 y1 x2 y2
  cx cy fx fy fr r rx ry d points transform fill fill-rule fill-opacity opacity color
  stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit
  stroke-dasharray stroke-dashoffset clip-path clip-rule clipPathUnits mask maskUnits
  maskContentUnits gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity`.split(/\s+/));
const paint = new Set(["fill", "stroke", "clip-path", "mask"]);
const shapes = new Set(["path", "rect", "circle", "ellipse", "line", "polygon", "polyline"]);
const xmlSpace = /^[ \t\r\n]*$/;
const rootDisplay = /^[ \t\r\n]*display[ \t\r\n]*:[ \t\r\n]*block[ \t\r\n]*(?:;[ \t\r\n]*)?$/;
const declaration = /^<\?xml[ \t\r\n]+version=(["'])1\.0\1(?:[ \t\r\n]+encoding=(["'])UTF-8\2)?(?:[ \t\r\n]+standalone=(["'])(?:yes|no)\3)?[ \t\r\n]*\?>/i;
const safeText = /^(?:[^&]|&(?:amp|lt|gt|quot|apos);)*$/;
const numeric = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`;
const number = new RegExp(`^${numeric}$`);
const pathArgs = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

const descriptive = name => name === "title" || name === "desc";

function safeLabel(value) {
  // XML predefined entities and valid numeric references remain plain text.
  for (const [token, code] of value.matchAll(/&(?:amp|lt|gt|quot|apos|#(x[0-9a-fA-F]+|[0-9]+));|[<&\uD800-\uDFFF]/gu)) {
    if (token.length === 1) return false;
    if (code) {
      const n = code.startsWith("x") ? Number.parseInt(code.slice(1), 16) : Number(code);
      if (!(n === 9 || n === 10 || n === 13 || (n >= 0x20 && n <= 0xd7ff) ||
          (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff))) return false;
    }
  }
  return true;
}

function allowsChild(parent, child) {
  if (!parent) return child === "svg";
  if (child === "metadata") return parent === "svg";
  if (parent === "metadata") return child === "recraft-signature";
  if (child === "recraft-signature" || parent === "recraft-signature") return false;
  if (child === "svg" || descriptive(parent) || parent === "stop") return false;
  if (descriptive(child)) return true;
  if (parent === "linearGradient" || parent === "radialGradient") return child === "stop";
  if (child === "stop") return false;
  if (parent === "clipPath") return shapes.has(child);
  return parent === "svg" || parent === "g" || parent === "defs" || parent === "mask";
}

function validPath(data) {
  if (!data) return false;
  const value = new RegExp(numeric, "y");
  const flag = /[01]/y;
  let at = 0;
  let command;
  let drawn = false;
  const space = () => { while (at < data.length && /[ \t\r\n]/.test(data[at])) at++; };
  for (;;) {
    space();
    if (at === data.length) return drawn;
    const next = data[at].toUpperCase();
    const explicit = Object.hasOwn(pathArgs, next);
    if (explicit) {
      if (!command && next !== "M") return false;
      command = next;
      at++;
    } else if (!command || command === "Z") {
      return false;
    }
    if (command === "Z") continue;
    for (let arg = 0; arg < pathArgs[command]; arg++) {
      space();
      if ((!explicit || arg > 0) && data[at] === ",") { at++; space(); }
      const token = command === "A" && (arg === 3 || arg === 4) ? flag : value;
      token.lastIndex = at;
      const match = token.exec(data);
      if (!match || !Number.isFinite(+match[0]) || (command === "A" && arg < 2 && +match[0] < 0)) return false;
      at = token.lastIndex;
    }
    // A moveto with extra coordinate pairs implies lineto commands.
    if (command === "M") command = "L";
    else drawn = true;
  }
}

function validPoints(value, minimumPairs) {
  const points = value?.trim();
  if (!points) return false;
  const coordinate = new RegExp(numeric, "y");
  const separator = /(?:[ \t\r\n]+(?:,[ \t\r\n]*)?|,[ \t\r\n]*|(?=[+-]))/y;
  for (let count = 1;; count++) {
    const match = coordinate.exec(points);
    if (!match || !Number.isFinite(+match[0])) return false;
    if (coordinate.lastIndex === points.length) return count % 2 === 0 && count >= minimumPairs * 2;
    separator.lastIndex = coordinate.lastIndex;
    if (!separator.test(points)) return false;
    coordinate.lastIndex = separator.lastIndex;
  }
}

function validGeometry(name, attrs) {
  const length = key => {
    const value = attrs.get(key)?.trim().replace(/(?:px|%|cm|mm|in|pt|pc|em|ex)$/, "");
    return number.test(value ?? "") && Number.isFinite(+value) ? +value : NaN;
  };
  const optionalLengths = (...keys) => keys.every(key => !attrs.has(key) || Number.isFinite(length(key)));
  switch (name) {
    case "path": return validPath(attrs.get("d"));
    case "polygon": return validPoints(attrs.get("points"), 3);
    case "polyline": return validPoints(attrs.get("points"), 2);
    case "line": return optionalLengths("x1", "y1", "x2", "y2");
    case "rect": return length("width") > 0 && length("height") > 0 && optionalLengths("x", "y") &&
      ["rx", "ry"].every(key => !attrs.has(key) || length(key) >= 0);
    case "circle": return length("r") > 0 && optionalLengths("cx", "cy");
    case "ellipse": return length("rx") > 0 && length("ry") > 0 && optionalLengths("cx", "cy");
    default: return false;
  }
}

function viewBoxDimensions(value) {
  const parts = value.trim().split(/[\s,]+/);
  return parts.length === 4 && parts.every(part => number.test(part) && Number.isFinite(+part))
    && +parts[2] > 0 && +parts[3] > 0 ? parts.slice(2).map(Number) : null;
}

function viewportSize(value) {
  const size = value.replace(/px$/, "");
  return number.test(size) && +size > 0 && +size <= 4096 ? +size : null;
}

function squareSvg(source) {
  if (typeof source !== "string" || source.length > 128 * 1024 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\uFFFD\uFFFE\uFFFF]/u.test(source)) return false;
  const xml = source.replace(/^\uFEFF/, "").replace(declaration, "");
  const tag = /<([a-zA-Z][\w-]*)/y;
  const close = /<\/([a-zA-Z][\w-]*)[ \t\r\n]*>/y;
  const attr = /[ \t\r\n]+([a-zA-Z][\w-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')/y;
  const end = /[ \t\r\n]*(\/?)>/y;
  const stack = [];
  const unresolvedReferences = new Set();
  let viewport;
  let drawable = false;
  let exportMetadata;
  let kept = "";
  let keepFrom = 0;
  function omit(start, stop) {
    kept += xml.slice(keepFrom, start);
    keepFrom = stop;
  }
  for (let at = 0; at < xml.length;) {
    if (xml.startsWith("<!--", at)) {
      const stop = xml.indexOf("--", at + 4);
      if (stop === -1 || xml[stop + 2] !== ">") return false;
      at = stop + 3;
      continue;
    }
    const parent = stack.at(-1);
    const textOnly = descriptive(parent) || parent === "recraft-signature";
    if (xml[at] !== "<") {
      const next = xml.indexOf("<", at);
      const stop = next < 0 ? xml.length : next;
      const text = xml.slice(at, stop);
      if (textOnly ? !safeText.test(text) || text.includes("]]>") : !xmlSpace.test(text)) return false;
      at = stop;
      continue;
    }
    if (xml.startsWith("</", at)) {
      close.lastIndex = at;
      const match = close.exec(xml);
      if (!match || match[1] !== parent) return false;
      if (parent === "metadata") {
        if (!exportMetadata.hasSignature) return false;
        omit(exportMetadata.start, close.lastIndex);
      }
      stack.pop();
      at = close.lastIndex;
      continue;
    }
    const start = at;
    tag.lastIndex = at;
    const name = tag.exec(xml)?.[1];
    if (!elements.has(name) || (!parent && viewport) || !allowsChild(parent, name)) return false;
    const exportTag = name === "metadata" || name === "recraft-signature";
    const attrs = new Map();
    at = tag.lastIndex;
    for (;;) {
      attr.lastIndex = at;
      const match = attr.exec(xml);
      if (!match) break;
      const [, key, doubleQuoted, singleQuoted] = match;
      const value = doubleQuoted ?? singleQuoted;
      if (exportTag || attrs.has(key)) return false;
      if (key === "xmlns") {
        if (parent || value !== "http://www.w3.org/2000/svg") return false;
      } else if (!parent && key === "style") {
        if (!rootDisplay.test(value)) return false;
        omit(at, attr.lastIndex);
      } else if (!parent && key === "role") {
        if (value !== "img") return false;
      } else if (!parent && key === "aria-label") {
        if (!safeLabel(value)) return false;
      } else if (!parent && (key === "aria-labelledby" || key === "aria-describedby")) {
        const refs = value.split(/[ \t\r\n]+/).filter(Boolean);
        if (!refs.length || !refs.every(id => /^[a-zA-Z0-9_.-]+$/.test(id))) return false;
        for (const id of refs) unresolvedReferences.add(id);
      } else if (!attributes.has(key) || !/^[a-zA-Z0-9#%.,()+ \t\r\n_-]*$/.test(value) ||
          (/url/i.test(value) && !(paint.has(key) && /^url\(#[\w-]+\)$/.test(value)))) {
        return false;
      }
      attrs.set(key, value);
      at = attr.lastIndex;
    }
    end.lastIndex = at;
    const match = end.exec(xml);
    if (!match) return false;
    if (exportTag) {
      if (match[1]) return false;
      if (name === "metadata") {
        if (exportMetadata) return false;
        exportMetadata = { start, hasSignature: false };
      } else {
        if (exportMetadata.hasSignature) return false;
        exportMetadata.hasSignature = true;
      }
    }
    if (attrs.has("id")) unresolvedReferences.delete(attrs.get("id"));
    if (!parent) {
      const intrinsic = attrs.has("viewBox") ? viewBoxDimensions(attrs.get("viewBox")) : [];
      if (!attrs.has("xmlns") || intrinsic === null) return false;
      viewport = ["width", "height"].map((key, index) =>
        attrs.has(key) ? viewportSize(attrs.get(key)) : intrinsic[index]);
      if (!viewport.every(size => size > 0 && size <= 4096)) return false;
    }
    if (shapes.has(name)) {
      if (!validGeometry(name, attrs)) return false;
      // Definitions, paint servers, and clipping/masking geometry do not
      // paint on their own. Require a shape in the visible tree.
      if (stack.every(tag => tag === "svg" || tag === "g")) drawable = true;
    }
    if (!match[1]) {
      if (stack.length >= 32) return false;
      stack.push(name);
    }
    at = end.lastIndex;
  }
  if (!viewport || stack.length || !drawable || unresolvedReferences.size) return false;
  // Match XML line ending normalization so equivalent checkouts share a cache asset.
  const artwork = (kept + xml.slice(keepFrom)).replace(/\r\n?/g, "\n");
  // The native image loader uses the source's aspect ratio for its raster.
  // A square outer viewport contains the artwork without forcing
  // its own viewBox (or nondefault preserveAspectRatio) to stretch.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 ${viewport.join(" ")}" preserveAspectRatio="xMidYMid meet">${artwork}</svg>`;
}

export async function readProjectIcon(folder, machine) {
  const iconFile = /^[A-Za-z]:[\\/]/.test(folder)
    ? `${folder.replace(/[\\/]+$/, "")}\\.waystation\\icon.svg`
    : `${folder.replace(/\/+$/, "")}/.waystation/icon.svg`;
  const source = await readTextFile(iconFile, { on: machine });
  if (source === null) return {};
  const artwork = squareSvg(source);
  if (!artwork) return { problem: "unsupported or invalid SVG" };
  // GPUI loads only profile-relative assets and caches by path. Never hand it
  // a checkout path that could change after validation.
  const digest = createHash("sha256").update(artwork).digest("hex");
  return { candidate: { artwork, path: projectIconAsset(digest) } };
}

export async function stageProjectIcon({ artwork, path }, current) {
  if (!current()) return { path: null };
  const target = `${appHome().replace(/[\\/]+$/, "")}/${path}`;
  const staged = await readTextFile(target);
  if (!current()) return { path: null };
  if (staged === artwork) return { path };
  try {
    await writeTextFile(target, artwork, null);
  } catch {
    // Another sidebar copy may have staged these same bytes first.
    if (await readTextFile(target) !== artwork) return { transient: true, problem: "asset staging failed" };
  }
  return { path };
}
