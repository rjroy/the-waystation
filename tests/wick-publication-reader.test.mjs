import assert from "node:assert/strict";
import test from "node:test";
import { projectDashboardEdition, validDashboardInput, validDashboardResult } from "../src/dashboard-client.mjs";
import { validateDashboardDocument } from "../src/dashboard-document.mjs";
import {
  archiveSource, editionId, evidence, factText, figure, group, invalidPublications, line, notebook, page, prose, scope,
} from "./herdr-wick-publication-fixtures.mjs";

const validate = (document, captured = evidence) =>
  validateDashboardDocument(document, captured, { capturedProjects: scope.projects });
const archived = (document, captured = evidence) => ({
  scope,
  edition: {
    id: editionId, scope, capturedAt: 10, publishedAt: 20, document, evidence: captured,
    schemaVersion: document.version, rendererVersion: document.version, promptVersion: document.version === 2 ? 3 : document.version,
  },
});
const latest = ({ scope, edition }) => ({ scope, edition, run: null, outcome: null, available: false });
const valid = (operation, input, response) => validDashboardResult(operation, input, response, "alpha", id => id);
const params = { editionId };
const withArchiveSource = { ...evidence, sources: { ...evidence.sources, ...archiveSource } };

test("the client validates and projects committed V1 and V2 editions without changing their reading order", async t => {
  const v1 = {
    version: 1, brief: { text: factText, refs: ["source-archive"] },
    blocks: [{ type: "text", text: "The previous survey followed a different route.", refs: [] }],
  };
  for (const document of [v1, notebook(), page(prose("imagination", "A nursery behind the wall.", []))]) {
    await t.test(`V${document.version} ${document.children?.[0]?.type ?? "brief"}`, () => {
      const reply = archived(document, document.version === 1 ? withArchiveSource : evidence);
      assert.deepEqual(validateDashboardDocument(document, reply.edition.evidence), document);
      assert.equal(valid("edition", params, reply), true);
      assert.equal(valid("latest", {}, latest(reply)), true);
      const projected = projectDashboardEdition({ ...reply.edition, unknownEnvelopeField: true });
      assert.deepEqual(projected, reply.edition);
    });
  }
});

test("the client accepts a V2 edition with prompt version 3 and rejects prompt version 2", () => {
  const matching = archived(notebook());
  const contradictory = { ...matching, edition: { ...matching.edition, promptVersion: 2 } };
  for (const [operation, input, shape] of [
    ["edition", params, reply => reply],
    ["latest", {}, latest],
  ]) {
    assert.equal(valid(operation, input, shape(matching)), true, `${operation}: matched V2 versions`);
    assert.equal(valid(operation, input, shape(contradictory)), false, `${operation}: contradictory prompt version`);
  }
});

test("untrusted V2 records are declined by the document validator and exact-edition client", async t => {
  for (const [name, fixture] of invalidPublications) {
    await t.test(name, () => {
      const document = fixture();
      const captured = name === "prior-edition fact" ? withArchiveSource : evidence;
      assert.throws(() => validate(document, captured));
      assert.equal(valid("edition", params, archived(document, captured)), false);
    });
  }
  const v1WithChildren = { version: 1, brief: { text: factText, refs: [] }, blocks: [], children: [] };
  assert.throws(() => validate(v1WithChildren), "dual reading does not relax V1");
});

test("publication accepts exact tree/geometry budgets and rejects the next item", async t => {
  const repeat = (count, item) => Array.from({ length: count }, () => item);
  const leaf = prose("imagination", "A path.", []);
  const nested = count => page(Array.from({ length: count }).reduce(node => group("column", [node]), leaf));
  const marks = count => page(figure(undefined, repeat(count, line)));
  const polyline = count => ({
    type: "polyline", points: Array.from({ length: count }, (_, x) => [x, 10 + x % 3]), stroke: "#2468ac",
  });
  const points = extra => page(figure(undefined, [
    ...repeat(31, polyline(64)), polyline(62), polyline(2 + extra),
  ]));
  const bytes = size => {
    const children = Array.from({ length: 120 }, () => ({ ...leaf, text: "" }));
    const overhead = Buffer.byteLength(JSON.stringify(page(...children)));
    const available = size - overhead;
    for (const [i, child] of children.entries()) {
      const contribution = Math.floor(available / children.length) + Number(i < available % children.length);
      child.text = "é".repeat(Math.floor(contribution / 2)) + "x".repeat(contribution % 2);
    }
    return page(...children);
  };
  for (const [name, allowed, rejected] of [
    ["four nested groups", nested(4), nested(5)],
    ["128 flow nodes including groups", page(group("column", repeat(127, leaf))), page(group("column", repeat(128, leaf)))],
    ["512 marks across figures", page(...repeat(2, figure(undefined, repeat(256, line)))),
      page(...marks(256).children, ...marks(257).children)],
    ["2048 polyline vertices", points(0), points(1)],
    ["16 figures", page(...repeat(16, figure())), page(...repeat(17, figure()))],
    ["64 KiB UTF-8", bytes(64 * 1024), bytes(64 * 1024 + 1)],
  ]) {
    await t.test(name, () => {
      assert.throws(() => validate(rejected));
      assert.deepEqual(validate(allowed), allowed);
    });
  }
});

test("the local graphics operation accepts only a committed edition ID", () => {
  for (const input of [
    {}, { editionId: "https://fixture.invalid/x" }, { editionId: "../edition.json" },
    { editionId, root: "/tmp" }, { editionId, path: "some.svg" }, { editionId, figures: [] },
    { editionId, scope }, { editionId, url: "https://fixture.invalid" },
  ]) assert.equal(validDashboardInput("graphics", input), false, JSON.stringify(input));
  assert.equal(validDashboardInput("graphics", params), true);
});
