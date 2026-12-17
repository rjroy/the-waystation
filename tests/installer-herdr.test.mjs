import assert from "node:assert/strict";
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { planHerdr } from "../scripts/waystation-herdr.mjs";

const layoutPath = "layouts/waystation.json";
const modFiles = {
  "waystation-activity": ["activity.js", "cached-icons.js", "icons/inbox.svg", "icons/play.svg"],
  "waystation-chrome": [
    "approved-a5.svg", "fonts/IMFellEnglishSC-Regular.ttf", "fonts/OFL-IMFellEnglishSC.txt",
    "fonts/OFL-SourceSans3.txt", "fonts/SourceSans3-Bold.ttf", "fonts/SourceSans3-Medium.ttf",
    "fonts/SourceSans3-Regular.ttf", "fonts/SourceSans3-SemiBold.ttf",
  ],
  "waystation-creations": [
    "LICENSE", "PROVENANCE.md", "agents.js", "cached-icons.js", "creation-cli.js", "linked-projects.js", "menus.js",
    "observation-cli.js", "observation-sidebar.js", "observations.js", "project-icon.js", "sidebar.js", "spaces.js",
    "wick-cli.js", "wick-sidebar.js", "icons/cube.svg", "icons/binoculars.svg", "icons/compass-star.svg",
    "icons/book-open.svg",
  ],
  "wick-dashboard": [],
};
const wickModule = "mods/waystation-creations/wick-sidebar.js";
const wickModFiles = ["mods/wick-dashboard/mod.json", "mods/wick-dashboard/main.js"];
const wickIcon = "mods/waystation-creations/icons/book-open.svg";
const oldWickIcon = "mods/waystation-creations/icons/wick-dashboard.svg";
const stockFiles = [
  "settings.json", "layouts/main.json", "layouts/.state/waystation.json",
  "mods/sheet-side/main.js", "mods/waystation-creations/local-note.txt", "sounds/notification.wav",
];

function write(path, bytes) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, bytes, { mode: 0o600 });
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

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

function snapshot(path) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  // Reading may update atime. Record changes to identity, contents, and write metadata instead.
  const metadata = [stat.ino, stat.mode, stat.uid, stat.gid, stat.mtimeNs, stat.ctimeNs];
  if (stat.isDirectory()) {
    return [metadata, readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))])];
  }
  return [metadata, stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)];
}

function fixture(t) {
  const root = mkdtempSync("/tmp/opencode/ws-herdr-plan-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifact = join(root, "release");
  const herdrHome = join(root, "profile");
  const waystationService = {
    command: process.execPath,
    args: [join(artifact, "app/bin/waystation-herdr.mjs")],
    url: "https://waystation.fixture.invalid:8443",
  };
  const packaged = layoutFixture();
  const managed = new Map([[layoutPath, json(packaged)]]);
  for (const [name, assets] of Object.entries(modFiles)) {
    const path = `mods/${name}`;
    managed.set(`${path}/mod.json`, json({ place: "none" }));
    managed.set(`${path}/main.js`, `// Package entry for ${name}\nexport {};\n`);
    for (const file of assets) {
      managed.set(`${path}/${file}`, file.endsWith(".ttf")
        ? Buffer.from([0, 1, 0, 0, 0xff, 0x80])
        : `// Package fixture: ${file}\n`);
    }
  }
  const source = (path) => join(artifact, "herdr", path);
  const target = (path) => join(herdrHome, path);
  for (const [path, bytes] of managed) write(source(path), bytes);
  for (const path of stockFiles) write(source(path), `Unmanaged release file: ${path}\n`);

  function installed(layout, { legacyMods = false } = {}) {
    for (const [path, bytes] of managed) {
      if (!legacyMods || ![...wickModFiles, wickIcon].includes(path)) write(target(path), bytes);
    }
    if (legacyMods) write(target(oldWickIcon), "<svg/>\n");
    for (const path of stockFiles) write(target(path), `Keep local contents: ${path}\n`);
    write(target(layoutPath), json(layout));
  }

  function plan(options = {}) {
    const before = snapshot(root);
    try {
      return planHerdr({ artifact, herdrHome, ...options }).changes;
    } finally {
      assert.deepEqual(snapshot(root), before, "planning must not write to the profile or release");
    }
  }

  return { root, waystationService, packaged, managed, source, target, installed, plan };
}

function bytes(image) {
  return Buffer.from(image.bytes, "base64");
}

test("plans the packaged profile and approved mods without introducing a client by default", (t) => {
  const f = fixture(t);
  const expectedFiles = new Map([...f.managed].map(([path, bytes]) => [f.target(path), bytes]));
  const changes = f.plan();
  assert.deepEqual(changes.map(({ path }) => path).sort(), [...expectedFiles.keys()].sort());
  for (const { path, before, after } of changes) {
    assert.equal(before, null);
    if (path === f.target(layoutPath)) {
      assert.deepEqual(JSON.parse(bytes(after).toString("utf8")), f.packaged);
    } else {
      assert.deepEqual(bytes(after), Buffer.from(expectedFiles.get(path)));
    }
  }
});

test("rejects a flat packaged layout even though legacy installed layouts can be migrated", (t) => {
  const f = fixture(t);
  write(f.source(layoutPath), json(layoutFixture({ flat: true })));
  assert.throws(() => f.plan(), /sidebar-upper|nested|sidebar-lists/i);
});

test("configures one shared HTTPS client in a fresh profile, with optional project", (t) => {
  const f = fixture(t);
  const layout = f.plan({ waystationService: f.waystationService }).find(({ path }) => path === f.target(layoutPath));
  const expected = structuredClone(f.packaged);
  spaceProps(expected).waystationService = f.waystationService;
  assert.equal(layout.before, null);
  assert.deepEqual(JSON.parse(bytes(layout.after).toString("utf8")), expected);
});

test("migrates a legacy flat layout and client together, preserving unrelated local properties", (t) => {
  const f = fixture(t);
  const live = layoutFixture({ flat: true });
  live.title = "Custom profile";
  live.theme = "custom";
  live.children[0].size.px = 303;
  const children = sections(live);
  const list = live.children[0].children[0];
  list.divider = { width: 3, color: "custom" };
  children[0].size.weight = 2;
  const observations = findNode(live, "observations");
  observations.size.px = 200;
  Object.assign(spaceProps(live), {
    creationCli: join(f.root, "local cli/waystation"),
    creationStore: join(f.root, "authority"),
    observationService: {
      command: "fixture-observation-cli", args: [], url: "https://observations.invalid", project: "fixture",
    },
    localOptions: { keep: ["this", "also"] },
    wickSocket: join(f.root, "existing/service.sock"),
  });
  const localBlock = { id: "local-notes", type: "block", content: { mod: "my-notes" } };
  children.splice(3, 1, localBlock);
  f.installed(live, { legacyMods: true });
  const oldModule = Buffer.from("// Old installed Wick module\n");
  write(f.target(wickModule), oldModule);

  const waystationService = { ...f.waystationService, project: "fixture" };
  const changes = f.plan({ waystationService });
  assert.deepEqual(changes.map(({ path }) => path).sort(),
    [layoutPath, wickModule, wickIcon, ...wickModFiles].map(f.target).sort());
  const layout = changes.find(({ path }) => path === f.target(layoutPath));
  assert.deepEqual(bytes(layout.before), Buffer.from(json(live)));
  const expected = structuredClone(live);
  findNode(expected, "spaces").content.props = {
    part: "spaces", localOptions: { keep: ["this", "also"] }, waystationService,
  };
  const legacyChildren = sections(expected);
  legacyChildren.splice(0, 3, {
    ...findNode(f.packaged, "sidebar-upper"), children: legacyChildren.slice(0, 3),
  }, findNode(f.packaged, "wick"));
  assert.deepEqual(JSON.parse(bytes(layout.after).toString("utf8")), expected);
  const mod = changes.find(({ path }) => path === f.target(wickModule));
  assert.deepEqual(bytes(mod.before), oldModule);
  assert.deepEqual(bytes(mod.after), readFileSync(f.source(wickModule)));
  for (const file of [wickIcon, ...wickModFiles]) {
    const change = changes.find(({ path }) => path === f.target(file));
    assert.equal(change.before, null);
    assert.deepEqual(bytes(change.after), readFileSync(f.source(file)));
  }
});

test("legacy flat migration preserves an existing Wick block and becomes a no-op", (t) => {
  const f = fixture(t);
  const live = layoutFixture({ flat: true });
  const wick = findNode(live, "wick");
  wick.size.px = 113;
  wick.content.props.localOption = "keep";
  f.installed(live);

  const [change, ...rest] = f.plan();
  assert.deepEqual(rest, []);
  assert.equal(change.path, f.target(layoutPath));
  const expected = structuredClone(f.packaged);
  Object.assign(findNode(expected, "wick"), wick);
  assert.deepEqual(JSON.parse(bytes(change.after).toString("utf8")), expected);
  f.installed(expected);
  assert.deepEqual(f.plan(), []);
});

test("installs Wick as the nested upper column's sibling and puts the client on Spaces", (t) => {
  const f = fixture(t);
  const live = structuredClone(f.packaged);
  const localBlock = { id: "local-notes", type: "block", content: { mod: "my-notes" } };
  sections(live).splice(1, 1, localBlock);
  findNode(live, "observations").size.px = 212;
  spaceProps(live).localOptions = { keep: true };
  f.installed(live);

  const changes = f.plan({ waystationService: f.waystationService });
  assert.deepEqual(changes.map(({ path }) => path), [f.target(layoutPath)]);
  const [change] = changes;
  assert.deepEqual(bytes(change.before), Buffer.from(json(live)));
  const expected = structuredClone(live);
  sections(expected).splice(1, 0, findNode(f.packaged, "wick"));
  spaceProps(expected).waystationService = f.waystationService;
  assert.deepEqual(JSON.parse(bytes(change.after).toString("utf8")), expected);
});

test("leaves a matching configured profile byte-for-byte unchanged", (t) => {
  const f = fixture(t);
  const live = structuredClone(f.packaged);
  findNode(live, "wick").size.px = 96;
  spaceProps(live).waystationService = f.waystationService;
  f.installed(live);
  // Use different JSON formatting to distinguish correctness from byte equality for layouts.
  write(f.target(layoutPath), JSON.stringify(live));
  assert.deepEqual(f.plan({ waystationService: f.waystationService }), []);
});

test("upgrades the Space marks schema without rewriting saved preferences or layout customizations", (t) => {
  const f = fixture(t);
  const legacyMarks = {
    kind: "choice", label: "Space marks", default: "letter",
    choices: [{ value: "color", label: "Color" }, { value: "letter", label: "Letter" }],
  };
  const packagedMarks = { ...legacyMarks, default: "icon",
    choices: [...legacyMarks.choices, { value: "icon", label: "Icon" }] };
  write(f.source(layoutPath), json({ ...f.packaged, options: { space_marks: packagedMarks } }));
  const live = structuredClone(f.packaged);
  live.options = { space_marks: legacyMarks, local_toggle: { kind: "toggle", label: "Mine", default: true } };
  live.title = "Custom profile";
  findNode(live, "wick").size.px = 94;
  f.installed(live);
  const settings = {
    layouts: { waystation: { space_marks: "color" }, main: { space_marks: "letter" } },
  };
  write(f.target("settings.json"), json(settings));

  const changes = f.plan();
  assert.deepEqual(changes.map(({ path }) => path), [f.target(layoutPath)]);
  const expected = { ...live, options: { ...live.options, space_marks: packagedMarks } };
  assert.deepEqual(JSON.parse(bytes(changes[0].after)), expected);
  assert.deepEqual(JSON.parse(readFileSync(f.target("settings.json"))), settings);
  write(f.target(layoutPath), json(expected));
  assert.deepEqual(f.plan(), [], "an already upgraded schema does not need a second rewrite");
});

test("repoints a previously configured client to the approved release without retaining stale authority", (t) => {
  const f = fixture(t);
  const live = structuredClone(f.packaged);
  spaceProps(live).waystationService = {
    ...f.waystationService, args: [join(f.root, "previous/app/bin/waystation-herdr.mjs")], project: "old",
  };
  f.installed(live);
  const [change] = f.plan({ waystationService: f.waystationService });
  spaceProps(live).waystationService = f.waystationService;
  assert.deepEqual(JSON.parse(bytes(change.after).toString("utf8")), live);
});

test("rejects ambiguous or conflicting layout anchors instead of guessing", async (t) => {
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
    await t.test(name, (subtest) => {
      const f = fixture(subtest);
      const live = structuredClone(f.packaged);
      mutate(live);
      f.installed(live);
      assert.throws(() => f.plan(), /spaces|observations|wick/i);
    });
  }
});

test("rejects noncontiguous legacy sections rather than moving unrelated blocks", (t) => {
  const f = fixture(t);
  const live = layoutFixture({ flat: true });
  sections(live).splice(2, 0, { id: "local-notes", type: "block", content: { mod: "my-notes" } });
  f.installed(live);
  assert.throws(() => f.plan(), /spaces|agents|observations|contiguous|sidebar/i);
});

test("rejects unsafe managed files and parent paths without touching their referents", async (t) => {
  for (const [name, prepare] of [
    ["linked target layout", (f) => {
      const path = f.target(layoutPath);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      symlinkSync(f.source(layoutPath), path);
    }],
    ["linked target mod parent", (f) => {
      const path = f.target("mods/waystation-creations");
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      symlinkSync(f.source("mods/waystation-creations"), path);
    }],
    ["directory in place of a target mod file", (f) => {
      mkdirSync(f.target(wickModule), { recursive: true, mode: 0o700 });
    }],
    ["linked package mod file", (f) => {
      const path = f.source(wickModule);
      const outside = join(f.root, "not-in-release.js");
      write(outside, readFileSync(path));
      unlinkSync(path);
      symlinkSync(outside, path);
    }],
  ]) {
    await t.test(name, (subtest) => {
      const f = fixture(subtest);
      prepare(f);
      assert.throws(() => f.plan(), /link|file|directory/i);
    });
  }
});
