import assert from "node:assert/strict";
import test from "node:test";

import { installedHerdrRouting, planHerdrLayout } from "../scripts/waystation-herdr.mjs";

const sourcePath = "/release/herdr/layouts/waystation.json";
const targetPath = "/profile/layouts/waystation.json";
const waystationService = {
  command: "/usr/bin/node",
  args: ["/release/app/bin/waystation-herdr.mjs"],
  url: "https://waystation.fixture.invalid:8443",
};

function layoutFixture({ flat = false } = {}) {
  const upper = [
    { id: "spaces", type: "block", size: { weight: 1 }, min: 90,
      content: { mod: "waystation-creations", props: { part: "spaces" } } },
    { id: "agents", type: "block", size: { weight: 1 },
      content: { mod: "waystation-activity" } },
    { id: "observations", type: "block", size: { px: 168 }, min: 32, max: 340,
      content: { mod: "waystation-creations", props: { part: "observation-sidebar" } } },
  ];
  return {
    id: "root", type: "row", title: "The Waystation", theme: "graphite",
    children: [{
      id: "sidebar", type: "column", size: { px: 268 },
      children: [{
        id: "sidebar-lists", type: "column",
        children: [
          ...(flat ? upper : [{ id: "sidebar-upper", type: "column", size: { weight: 1 }, children: upper }]),
          { id: "wick", type: "block", size: { px: 32 }, min: 32, max: 340,
            content: { mod: "waystation-creations", props: { part: "wick-sidebar" } } },
        ],
      }],
    }, {
      id: "work", type: "column",
      children: [{ id: "tabs", type: "block", content: { mod: "sheet-tabs" } }],
    }],
  };
}

function sections(layout) {
  return layout.children[0].children[0].children;
}

function findNode(node, id) {
  return node.id === id ? node : node.children?.map((child) => findNode(child, id)).find(Boolean);
}

function spaceProps(layout) {
  return findNode(layout, "spaces").content.props;
}

function encode(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`).toString("base64");
}

function decode(bytes) {
  return JSON.parse(Buffer.from(bytes, "base64").toString("utf8"));
}

// planHerdrLayout takes base64 source/before and returns base64 bytes.
function plan({ packaged = layoutFixture(), before, service } = {}) {
  return planHerdrLayout({
    source: encode(packaged), sourcePath,
    before: before === undefined ? undefined : encode(before),
    path: targetPath, waystationService: service,
  });
}

test("a fresh packaged layout receives the waystationService routing on Spaces", () => {
  const packaged = layoutFixture();
  const planned = plan({ packaged, service: waystationService });
  assert.deepEqual(spaceProps(decode(planned)).waystationService, waystationService);
  assert.deepEqual(installedHerdrRouting(planned, targetPath), waystationService);
});

test("a fresh packaged layout without a service is returned unchanged and has no routing", () => {
  const packaged = layoutFixture();
  const planned = plan({ packaged });
  assert.equal(planned, encode(packaged));
  assert.equal(installedHerdrRouting(planned, targetPath), undefined);
});

test("legacy routing keys are removed and unrelated local Spaces properties are preserved", () => {
  const live = layoutFixture({ flat: true });
  live.title = "Custom profile";
  Object.assign(spaceProps(live), {
    creationCli: "/profile/local cli/waystation",
    creationStore: "/profile/authority",
    observationService: {
      command: "fixture-observation-cli", args: [], url: "https://observations.invalid", project: "fixture",
    },
    wickSocket: "/profile/existing/service.sock",
    localOptions: { keep: ["this", "also"] },
  });
  const service = { ...waystationService, project: "fixture" };
  const planned = plan({ before: live, service });
  const props = spaceProps(decode(planned));
  assert.deepEqual(props, {
    part: "spaces", localOptions: { keep: ["this", "also"] }, waystationService: service,
  });
  for (const key of ["wickSocket", "creationCli", "creationStore", "observationService"]) {
    assert.equal(Object.hasOwn(props, key), false, `${key} must be removed`);
  }
  assert.deepEqual(installedHerdrRouting(planned, targetPath), service);
  // The legacy flat layout is migrated into the nested upper column.
  const migrated = sections(decode(planned));
  assert.equal(migrated[0].id, "sidebar-upper");
  assert.deepEqual(migrated[0].children.map(({ id }) => id), ["spaces", "agents", "observations"]);
  assert.equal(migrated[1].id, "wick");
});

test("upgrading legacy routing without an explicit waystationService is refused", () => {
  const live = layoutFixture({ flat: true });
  spaceProps(live).wickSocket = "/profile/existing/service.sock";
  assert.throws(() => plan({ before: live }), /waystationService|HTTPS/);
});

test("a matching configured profile is returned byte-for-byte unchanged", () => {
  const live = structuredClone(layoutFixture());
  findNode(live, "wick").size.px = 96;
  spaceProps(live).waystationService = waystationService;
  // Use different JSON formatting to distinguish correctness from byte equality for layouts.
  const before = Buffer.from(JSON.stringify(live)).toString("base64");
  const planned = planHerdrLayout({
    source: encode(layoutFixture()), sourcePath, before, path: targetPath,
    waystationService,
  });
  assert.equal(planned, before);
  assert.deepEqual(installedHerdrRouting(planned, targetPath), waystationService);
});

test("a previously configured client is repointed to the new service", () => {
  const live = structuredClone(layoutFixture());
  spaceProps(live).waystationService = {
    ...waystationService, args: ["/previous/app/bin/waystation-herdr.mjs"], project: "old",
  };
  const planned = plan({ before: live, service: waystationService });
  assert.deepEqual(spaceProps(decode(planned)).waystationService, waystationService);
  assert.deepEqual(installedHerdrRouting(planned, targetPath), waystationService);
});

test("Wick is inserted as the nested upper column's sibling and local choices are preserved", () => {
  const packaged = layoutFixture();
  const live = structuredClone(packaged);
  const localBlock = { id: "local-notes", type: "block", content: { mod: "my-notes" } };
  sections(live).splice(1, 1, localBlock);
  findNode(live, "observations").size.px = 212;
  spaceProps(live).localOptions = { keep: true };
  const planned = plan({ packaged, before: live, service: waystationService });
  const decoded = decode(planned);
  assert.deepEqual(sections(decoded).map(({ id }) => id), ["sidebar-upper", "wick", "local-notes"]);
  assert.deepEqual(findNode(decoded, "wick"), findNode(packaged, "wick"));
  assert.equal(findNode(decoded, "observations").size.px, 212);
  assert.deepEqual(spaceProps(decoded).localOptions, { keep: true });
  assert.deepEqual(spaceProps(decoded).waystationService, waystationService);
});

test("the Space marks schema is upgraded without rewriting local layout customizations", () => {
  const legacyMarks = {
    kind: "choice", label: "Space marks", default: "letter",
    choices: [{ value: "color", label: "Color" }, { value: "letter", label: "Letter" }],
  };
  const packagedMarks = { ...legacyMarks, default: "icon",
    choices: [...legacyMarks.choices, { value: "icon", label: "Icon" }] };
  const packaged = { ...layoutFixture(), options: { space_marks: packagedMarks } };
  const live = structuredClone(layoutFixture());
  live.options = { space_marks: legacyMarks, local_toggle: { kind: "toggle", label: "Mine", default: true } };
  live.title = "Custom profile";
  findNode(live, "wick").size.px = 94;
  const planned = plan({ packaged, before: live });
  const decoded = decode(planned);
  assert.deepEqual(decoded.options, { ...live.options, space_marks: packagedMarks });
  assert.equal(decoded.title, "Custom profile");
  assert.equal(findNode(decoded, "wick").size.px, 94);
  assert.equal(plan({ packaged, before: decoded }), planned,
    "an already upgraded schema does not need a second rewrite");
});

test("a flat packaged layout is rejected even though legacy installed layouts can be migrated", () => {
  assert.throws(() => plan({ packaged: layoutFixture({ flat: true }) }), /sidebar-upper|sidebar-lists/);
});

test("a packaged layout must not seed host-specific routing", () => {
  const packaged = layoutFixture();
  spaceProps(packaged).waystationService = waystationService;
  assert.throws(() => plan({ packaged, service: waystationService }), /must not seed|routing/);
});

test("ambiguous or conflicting layout anchors are refused instead of guessing", async (t) => {
  for (const [name, mutate] of [
    ["duplicate Observations in another branch", (layout) => {
      layout.children[1].children.push(structuredClone(findNode(layout, "observations")));
    }],
    ["unrelated mod with the Observations ID", (layout) => {
      findNode(layout, "observations").content.mod = "local-mod";
    }],
    ["unrelated block claiming the Wick ID", (layout) => {
      findNode(layout, "wick").content = { mod: "local-mod" };
    }],
    ["duplicate Wick", (layout) => {
      sections(layout).push(structuredClone(findNode(layout, "wick")));
    }],
    ["duplicate Spaces in another branch", (layout) => {
      layout.children[1].children.push(structuredClone(findNode(layout, "spaces")));
    }],
  ]) {
    await t.test(name, () => {
      const live = structuredClone(layoutFixture());
      mutate(live);
      assert.throws(() => plan({ before: live, service: waystationService }), /spaces|observations|wick/i);
      assert.throws(() => installedHerdrRouting(encode(live), targetPath), /spaces|observations|wick/i);
    });
  }
});

test("noncontiguous legacy sections are rejected rather than moving unrelated blocks", () => {
  const live = layoutFixture({ flat: true });
  sections(live).splice(2, 0, { id: "local-notes", type: "block", content: { mod: "my-notes" } });
  assert.throws(() => plan({ before: live }), /spaces|agents|observations|contiguous|sidebar/i);
});
