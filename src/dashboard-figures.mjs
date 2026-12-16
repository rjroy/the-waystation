const invalid = () => { throw new Error("Invalid dashboard document"); };

const maxDocumentBytes = 64 * 1024;
const maxCompiledBytes = 512 * 1024;
const maxNodes = 128;
const maxGroupDepth = 4;
const maxFigures = 16;
const maxMarks = 512;
const maxPolylinePoints = 64;
const maxPoints = 2048;
const maxDimension = 4096;
const maxAspect = 8;

function exact(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !required.every(key => Object.hasOwn(value, key)) ||
      !Object.keys(value).every(key => required.includes(key) || optional.includes(key))) invalid();
}

const inBounds = (value, max) => Number.isFinite(value) && value >= 0 && value <= max;
const positive = (value, max) => inBounds(value, max) && value > 0;
const color = (value) => typeof value === "string" && /^#[0-9a-f]{6}(?![\s\S])/i.test(value);

function shape(mark, coordinates) {
  exact(mark, ["type", ...coordinates], ["fill", "stroke"]);
  const fill = Object.hasOwn(mark, "fill");
  const stroke = Object.hasOwn(mark, "stroke");
  if ((!fill && !stroke) || (fill && !color(mark.fill)) || (stroke && !color(mark.stroke))) invalid();
}

function paint(mark) {
  const fill = Object.hasOwn(mark, "fill") ? mark.fill.toLowerCase() : "none";
  const stroke = Object.hasOwn(mark, "stroke") ? ` stroke="${mark.stroke.toLowerCase()}"` : "";
  return `fill="${fill}"${stroke}`;
}

function compileMark(mark, width, height, budget) {
  const x = value => inBounds(value, width);
  const y = value => inBounds(value, height);
  switch (mark?.type) {
    case "line":
      exact(mark, ["type", "x1", "y1", "x2", "y2", "stroke"]);
      if (!x(mark.x1) || !x(mark.x2) || !y(mark.y1) || !y(mark.y2) || !color(mark.stroke)) invalid();
      return `<line x1="${mark.x1}" y1="${mark.y1}" x2="${mark.x2}" y2="${mark.y2}" ${paint(mark)}/>`;
    case "polyline": {
      exact(mark, ["type", "points", "stroke"]);
      if (!Array.isArray(mark.points) || mark.points.length < 2 || mark.points.length > maxPolylinePoints ||
          (budget.points += mark.points.length) > maxPoints || !color(mark.stroke)) invalid();
      const points = [];
      for (const point of mark.points) {
        if (!Array.isArray(point) || point.length !== 2 || !x(point[0]) || !y(point[1])) invalid();
        points.push(`${point[0]},${point[1]}`);
      }
      return `<polyline points="${points.join(" ")}" ${paint(mark)}/>`;
    }
    case "rect":
      shape(mark, ["x", "y", "width", "height"]);
      if (!x(mark.x) || !y(mark.y) || !positive(mark.width, width) || !positive(mark.height, height) ||
          mark.x + mark.width > width || mark.y + mark.height > height) invalid();
      return `<rect x="${mark.x}" y="${mark.y}" width="${mark.width}" height="${mark.height}" ${paint(mark)}/>`;
    case "ellipse":
      shape(mark, ["cx", "cy", "rx", "ry"]);
      if (!x(mark.cx) || !y(mark.cy) || !positive(mark.rx, width) || !positive(mark.ry, height) ||
          mark.cx - mark.rx < 0 || mark.cy - mark.ry < 0 ||
          mark.cx + mark.rx > width || mark.cy + mark.ry > height) invalid();
      return `<ellipse cx="${mark.cx}" cy="${mark.cy}" rx="${mark.rx}" ry="${mark.ry}" ${paint(mark)}/>`;
    default:
      invalid();
  }
}

function compileFigure(item, budget) {
  exact(item, ["type", "caption", "alt", "refs", "width", "height", "marks"]);
  const { width, height, marks } = item;
  if (!inBounds(width, maxDimension) || !inBounds(height, maxDimension) || width < 1 || height < 1 ||
      width > height * maxAspect || height > width * maxAspect ||
      !Array.isArray(marks) || !marks.length || (budget.marks += marks.length) > maxMarks) invalid();
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`];
  for (const mark of marks) parts.push(compileMark(mark, width, height, budget));
  parts.push("</svg>");
  const svg = parts.join("");
  // Fixed ASCII markup makes string length the exact encoded byte count.
  if ((budget.bytes += svg.length) > maxCompiledBytes) invalid();
  return svg;
}

// The publication validator supplies the native-node and evidence checks. The
// local adapter can compile the geometry again after verifying the edition.
export function inspectDashboardComposition(document, inspectNode) {
  exact(document, ["version", "children"]);
  if (document.version !== 2) invalid();
  const figures = [];
  const budget = { nodes: 0, marks: 0, points: 0, bytes: 0 };
  function visit(children, depth) {
    if (!Array.isArray(children) || !children.length || children.length > maxNodes - budget.nodes) invalid();
    for (const child of children) {
      if (++budget.nodes > maxNodes) invalid();
      switch (child?.type) {
        case "group":
          if (depth >= maxGroupDepth) invalid();
          inspectNode?.(child);
          visit(child.children, depth + 1);
          break;
        case "heading":
        case "text":
        case "metric":
          inspectNode?.(child);
          break;
        case "figure":
          if (figures.length >= maxFigures) invalid();
          inspectNode?.(child);
          figures.push(compileFigure(child, budget));
          break;
        default:
          invalid();
      }
    }
  }
  visit(document.children, 0);
  if (Buffer.byteLength(JSON.stringify(document)) > maxDocumentBytes) invalid();
  return figures;
}

export function compileDashboardFigures(document) {
  return document?.version === 1 ? [] : inspectDashboardComposition(document);
}
