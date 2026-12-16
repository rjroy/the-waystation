import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";
import { validateDashboardDocument } from "../src/dashboard-document.mjs";
import { page, prose, sourceId } from "./herdr-wick-publication-fixtures.mjs";
import {
  addMagazineIllustration, fixturePng, magazineBundle, privateSentinel, sealMagazinePage, sha256,
  unsupportedConnection,
} from "./herdr-wick-magazine-fixtures.mjs";

async function validator() {
  const path = new URL("../src/magazine-document.mjs", import.meta.url);
  try { await access(path); }
  catch (error) {
    if (error.code === "ENOENT") assert.fail("Magazine publication needs a bundle validator beside the existing V2 validator");
    throw error;
  }
  const { validateMagazineBundle } = await import(path);
  assert.equal(typeof validateMagazineBundle, "function", "export a synchronous magazine bundle validator");
  return validateMagazineBundle;
}

function replacePage(bundle, index, mutate) {
  const record = bundle.pages[index];
  mutate(record);
  sealMagazinePage(record);
  const address = index === 0 ? bundle.manifest.cover : bundle.manifest.stories
    .find(story => story.storyId === record.storyId).pages.find(page => page.pageId === record.pageId);
  address.digest = record.digest;
}

test("the controlled standalone treatment and collection use ordinary V2 pages and omit unpublished notes", () => {
  for (const standalone of [true, false]) {
    const bundle = magazineBundle({ standalone });
    for (const record of bundle.pages) {
      assert.deepEqual(validateDashboardDocument(record.document, record.evidence, {
        capturedProjects: bundle.manifest.scope.projects,
      }), record.document);
    }
    const serialized = JSON.stringify(bundle);
    assert.ok(!serialized.includes(privateSentinel) && !serialized.includes(unsupportedConnection));
  }
});

test("a magazine validates independently meaningful stories with colliding page-local evidence IDs", async () => {
  const validate = await validator();
  for (const standalone of [true, false]) assert.ok(validate(magazineBundle({ standalone })));
});

test("a magazine rejects ambiguous, incomplete or incompatible destinations before publication", async t => {
  const validate = await validator();
  for (const [name, mutate] of [
    ["duplicate story identifier", ({ manifest }) => { manifest.stories.push(manifest.stories[0]); }],
    ["duplicate destination", ({ manifest }) => { manifest.stories[1].pages.push(manifest.stories[1].pages[0]); }],
    ["story with no page", ({ manifest }) => { manifest.stories[1].pages = []; }],
    ["advertised page is missing", ({ pages }) => { pages.pop(); }],
    ["unreachable stored page", bundle => { bundle.manifest.stories.pop(); }],
    ["duplicate stored record", ({ pages }) => { pages.push(pages[1]); }],
    ["cover not present", ({ pages }) => { pages.shift(); }],
    ["separate payload on cover descriptor", ({ manifest }) => { manifest.cover.prose = privateSentinel; }],
    ["foreign edition record", ({ pages }) => { pages[1].editionId = magazineBundle({ number: 3 }).manifest.editionId; }],
    ["foreign story record", ({ pages }) => { pages[1].storyId = "restore"; }],
    ["changed scope on stored page", ({ pages }) => { pages[1].scope = { project: "alpha", projects: ["alpha"] }; }],
    ["unknown manifest version", ({ manifest }) => { manifest.version = 99; }],
    ["unknown page renderer", ({ manifest }) => { manifest.stories[1].pages[0].rendererVersion = 99; }],
    ["page contents do not match their digest", ({ pages }) => { pages[1].document.children[0].text = "Changed after sealing"; }],
  ]) {
    await t.test(name, () => {
      const bundle = magazineBundle();
      mutate(bundle);
      assert.throws(() => validate(bundle));
    });
  }
});

test("a sealed magazine page must pass V2 structure, provenance, evidence and geometry checks on its own", async t => {
  const validate = await validator();
  for (const [name, index, mutate] of [
    ["reference only resolves on a different page", 1, record => { delete record.evidence.sources[sourceId]; }],
    ["source outside the captured scope", 1, record => { record.evidence.sources[sourceId].project = "private"; }],
    ["source excerpt copied from a previous edition", 1, record => {
      record.evidence.sources[sourceId] = { tool: "wick_dashboard_prior_edition", excerpt: "Earlier unsupported prose." };
    }],
    ["unrecognized private evidence field", 1, record => { record.evidence.notes = privateSentinel; }],
    ["figure coordinate outside the viewport", 2, record => { record.document.children[3].marks[1].x2 = 101; }],
    ["V1 document in a V2 slot", 2, record => {
      record.document = { version: 1, brief: { text: "Legacy briefing", refs: [sourceId] }, blocks: [] };
    }],
    ["oversized cover document", 0, record => {
      record.document = page(prose("imagination", "é".repeat(33 * 1024), []));
    }],
  ]) {
    await t.test(name, () => {
      const bundle = magazineBundle();
      replacePage(bundle, index, mutate);
      assert.throws(() => validate(bundle));
    });
  }
});

test("the magazine budget counts serialized UTF-8 across manifest and pages", async () => {
  const validate = await validator();
  const bundle = magazineBundle();
  bundle.manifest.title = "Échos du jardin";
  replacePage(bundle, 0, record => { record.document.children[0].text = bundle.manifest.title; });
  const serialized = JSON.stringify(bundle);
  const bytes = Buffer.byteLength(serialized);
  assert.ok(bytes > serialized.length);
  assert.ok(validate(bundle, { maxBytes: bytes }));
  assert.throws(() => validate(bundle, { maxBytes: bytes - 1 }));
});

test("magazine bundles accept page-local raster illustrations alongside legacy pages and diagrams", async () => {
  const validate = await validator();
  const bundle = magazineBundle();
  const before = bundle.manifest.cover.digest;
  const width = 700, height = 700;
  const bytes = fixturePng({ width, height, level: 0 });
  assert.ok(bytes.length > 450 * 1024 && bytes.length <= 512 * 1024, "exercise an indexed derivative near the raster budget");
  const cover = addMagazineIllustration(bundle, 0, { bytes, width, height });
  addMagazineIllustration(bundle, 1, { bytes: fixturePng({ indexed: false }) });

  assert.notEqual(cover.digest, before);
  assert.ok(validate(bundle));
  assert.throws(() => validate(bundle, { maxBytes: Buffer.byteLength(JSON.stringify(bundle)) - 1 }),
    "embedded raster still counts toward the total serialized issue budget");
});

test("magazine bundles reject unbound, invalid, or unbounded raster illustrations", async t => {
  const validate = await validator();
  function replaceBytes(record, bytes) {
    record.illustration.digest = sha256(bytes);
    record.illustrationBytes = bytes.toString("base64");
  }
  for (const [name, mutate] of [
    ["changed credit without changing the page digest", ({ pages }) => { pages[0].illustration.credit = "Different credit"; }],
    ["different well-formed PNG under the same image digest", ({ pages }) => {
      pages[0].illustrationBytes = fixturePng({ tone: 37 }).toString("base64");
    }],
    ["noncanonical base64", bundle => replacePage(bundle, 0, record => { record.illustrationBytes += "\n"; })],
    ["raster bytes without a descriptor", bundle => replacePage(bundle, 0, record => { delete record.illustration; })],
    ["descriptor without raster bytes", bundle => replacePage(bundle, 0, record => { delete record.illustrationBytes; })],
    ["external source on the descriptor", bundle => replacePage(bundle, 0, record => {
      record.illustration.url = "https://images.fixture.invalid/image.png";
    })],
    ["missing text equivalent", bundle => replacePage(bundle, 0, record => { delete record.illustration.alt; })],
    ["mismatched dimensions with a new page digest", bundle => replacePage(bundle, 0, record => { record.illustration.width++; })],
    ["SVG bytes with matching digest and page seal", bundle => replacePage(bundle, 0, record => {
      replaceBytes(record, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1"/>'));
    })],
    ["corrupt PNG with matching digest and page seal", bundle => replacePage(bundle, 0, record => {
      const bytes = fixturePng();
      bytes[bytes.length - 1] ^= 1; // IEND CRC
      replaceBytes(record, bytes);
    })],
    ["invalid scanline filter despite correct chunk checksums", bundle => replacePage(bundle, 0, record => {
      replaceBytes(record, fixturePng({ filter: 5 }));
    })],
    ["unsanitized PNG with embedded text metadata", bundle => replacePage(bundle, 0, record => {
      replaceBytes(record, fixturePng({ comment: privateSentinel }));
    })],
    ["PNG with trailing bytes", bundle => replacePage(bundle, 0, record => {
      replaceBytes(record, Buffer.concat([fixturePng(), Buffer.from("trailing fixture payload")]));
    })],
    ["byte budget exceeded by a valid PNG", bundle => {
      const width = 730, height = 730;
      addMagazineIllustration(bundle, 0, { bytes: fixturePng({ width, height, level: 0 }), width, height });
    }],
    ["dimension budget exceeded by a small compressed PNG", bundle => {
      const width = 2049, height = 1;
      addMagazineIllustration(bundle, 0, { bytes: fixturePng({ width, height }), width, height });
    }],
  ]) {
    await t.test(name, () => {
      const bundle = magazineBundle();
      addMagazineIllustration(bundle, 0);
      mutate(bundle);
      assert.throws(() => validate(bundle));
    });
  }
});

test("the page limit includes the cover and rejects rather than trimming destinations", async () => {
  const validate = await validator();
  const bundle = magazineBundle();
  function append() {
    const record = { ...bundle.pages.at(-1), pageId: `appendix${bundle.pages.length}` };
    bundle.pages.push(record);
    bundle.manifest.stories.at(-1).pages.push({ pageId: record.pageId, digest: record.digest, rendererVersion: 2 });
  }
  while (bundle.pages.length < 32) append();
  assert.ok(validate(bundle));
  append();
  assert.throws(() => validate(bundle));
});
