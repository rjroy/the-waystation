import assert from "node:assert/strict";
import test from "node:test";
import { validateDashboardDocument } from "../src/dashboard-document.mjs";
import { validMagazineInput, validateMagazineResult } from "../src/magazine-document.mjs";
import { magazineAddress, sealMagazinePage } from "./herdr-wick-magazine-fixtures.mjs";
import {
  archiveSource, editionId, evidence, factText, figure, group, invalidPublications, line, notebook, page, prose, scope,
} from "./herdr-wick-publication-fixtures.mjs";

const validate = (document, captured = evidence) =>
  validateDashboardDocument(document, captured, { capturedProjects: scope.projects });
const pageResult = (document, captured = evidence) => sealMagazinePage({
  editionId, storyId: "field-notes", pageId: "orchard", scope, document, evidence: captured,
});
const validatePage = (result, address = magazineAddress(result)) =>
  validateMagazineResult("page", address, result, scope.project);
const withArchiveSource = { ...evidence, sources: { ...evidence.sources, ...archiveSource } };

test("the Magazine reader validates sealed V2 pages without changing their reading order", () => {
  for (const document of [notebook(), page(prose("imagination", "A nursery behind the wall.", []))]) {
    const reply = pageResult(document);
    const expected = structuredClone(reply);
    assert.doesNotThrow(() => validatePage(reply));
    assert.deepEqual(reply, expected);
  }
});

test("the Magazine reader rejects a different page address, a mismatched seal or a non-V2 page", () => {
  const matching = pageResult(notebook());
  const address = magazineAddress(matching);
  for (const other of [
    { ...address, storyId: null },
    { ...address, pageId: "another-page" },
    { ...address, digest: "f".repeat(64) },
  ]) {
    assert.throws(() => validatePage(matching, other), /page identity/);
  }
  const changed = { ...matching, document: page(prose("imagination", "A substituted page.", [])) };
  assert.throws(() => validatePage(changed, address), /page digest mismatch/);
  const v1 = pageResult({ version: 1, brief: { text: factText, refs: [] }, blocks: [] });
  assert.throws(() => validatePage(v1), /page version/);
});

test("untrusted V2 records are declined by the document validator and exact-page reader", async t => {
  for (const [name, fixture] of invalidPublications) {
    await t.test(name, () => {
      const document = fixture();
      const captured = name === "prior-edition fact" ? withArchiveSource : evidence;
      assert.throws(() => validate(document, captured));
      assert.throws(() => validatePage(pageResult(document, captured)));
    });
  }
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

test("the Magazine page request accepts only an exact address", () => {
  const address = magazineAddress(pageResult(notebook()));
  for (const input of [
    {}, { editionId }, { ...address, editionId: "https://fixture.invalid/x" }, { ...address, pageId: "../edition.json" },
    { ...address, root: "/tmp" }, { ...address, path: "some.svg" }, { ...address, figures: [] },
    { ...address, scope }, { ...address, url: "https://fixture.invalid" },
  ]) assert.equal(validMagazineInput("page", input), false, JSON.stringify(input));
  assert.equal(validMagazineInput("page", address), true);
});
