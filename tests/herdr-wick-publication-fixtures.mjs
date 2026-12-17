export const editionId = "33333333-3333-4333-8333-333333333333";
export const scope = { project: "alpha", projects: ["alpha"] };
export const sourceId = "source-orchard";
export const excerpt = "The frost survey recorded eight surviving saplings in the north bed.";
export const evidence = {
  projects: [{ project: "alpha", name: "Orchard" }],
  issues: [],
  series: [{ id: "survivors", unit: "saplings", values: [{ label: "North bed", value: 8 }] }],
  sources: {
    [sourceId]: { tool: "wick_dashboard_read", project: "alpha", path: "survey.txt", excerpt },
  },
};
export const archiveSource = {
  "source-archive": { tool: "wick_dashboard_prior_edition", excerpt: "Unverified earlier prose." },
};

export const factText = "The northern planting survived the frost.";
export const interpretationText = "The wall may have buffered the cold.";
export const imaginationText = "Imagine moving the nursery behind a windbreak.";
export const metric = { type: "metric", series: "survivors", point: 0, refs: [sourceId] };
export const prose = (role, text, refs = [sourceId]) => ({ type: "text", role, text, refs });
export const page = (...children) => ({ version: 2, children });
export const group = (layout, children, weights) => ({
  type: "group", layout, gap: "medium", children, ...(weights === undefined ? {} : { weights }),
});
export const line = { type: "line", x1: 12, y1: 12, x2: 74, y2: 30, stroke: "#2468ac" };
export const figure = (caption = "Two routes converge", marks = [
  line,
  { type: "polyline", points: [[12, 50], [42, 42], [74, 30]], stroke: "#963458" },
  { type: "rect", x: 8, y: 8, width: 8, height: 8, fill: "#2468ac" },
  { type: "ellipse", cx: 74, cy: 30, rx: 4, ry: 4, fill: "#963458" },
]) => ({
  type: "figure", caption, alt: "The square and bent paths meet at the oval.", refs: [sourceId],
  width: 100, height: 60, marks,
});
export const notebook = () => page(group("row", [
  group("column", [prose("fact", factText), metric]),
  group("column", [
    { ...prose("interpretation", interpretationText), emphasis: "strong", scale: "large", palette: "accent" },
    figure(), prose("imagination", imaginationText, []),
  ]),
], [1, 2]));

export const invalidPublications = [
  ["unknown version", () => ({ ...notebook(), version: 99 })],
  ["V1 fields grafted onto V2", () => ({ ...notebook(), brief: { text: factText, refs: [sourceId] } })],
  ["unresolved fact", () => page(prose("fact", factText, ["source-forged"]))],
  ["unanchored fact", () => page(prose("fact", factText, []))],
  ["prior-edition fact", () => page(prose("fact", factText, ["source-archive"]))],
  ["unanchored interpretation", () => page(prose("interpretation", interpretationText, []))],
  ["unsafe prose", () => page(prose("imagination", "Preview data:text/plain,unsafe", []))],
  ["unknown role", () => page(prose("measurement", factText))],
  ["forged series", () => page({ ...metric, series: "invented" })],
  ["out-of-range binding", () => page({ ...metric, point: 1 })],
  ["model-supplied number", () => page({ ...metric, value: 99 })],
  ["model-supplied scale", () => page({ ...metric, scale: [0, 99] })],
  ["zero relative weight", () => page(group("row", [prose("fact", factText), prose("fact", factText)], [0, 1]))],
  ["misaligned relative widths", () => page(group("row", [prose("fact", factText), prose("fact", factText)], [1]))],
  ["arbitrary group styling", () => page({ ...group("column", [prose("fact", factText)]), style: "position:absolute" })],
  ["arbitrary text color", () => page({ ...prose("fact", factText), palette: "#abcdef" })],
  ["unbounded type scale", () => page({ type: "heading", text: "The survey", scale: 9999 })],
  ["arbitrary emphasis", () => page({ type: "heading", text: "The survey", emphasis: "blink" })],
  ["blank text equivalent", () => page({ ...figure(), alt: " " })],
  ["markup in native caption", () => page(figure("<image>"))],
  ["unattributed figure", () => page({ ...figure(), refs: [] })],
  ["unbounded aspect", () => page({
    ...figure(undefined, [{ ...line, y1: 0, y2: 1 }]), width: 4096, height: 1,
  })],
  ["non-finite coordinate", () => page(figure(undefined, [{ ...line, y2: Infinity }]))],
  ["coordinate outside the figure", () => page(figure(undefined, [{ ...line, x2: 101 }]))],
  ["paint server", () => page(figure(undefined, [{ ...line, stroke: "url(https://fixture.invalid/a)" }]))],
  ["event attribute", () => page(figure(undefined, [{ ...line, onload: "fixture" }]))],
  ["arbitrary path", () => page(figure(undefined, [{ type: "path", d: "M 0 0 L 20 20" }]))],
  ["inline SVG", () => page({ ...figure(), svg: "<svg/>" })],
];
