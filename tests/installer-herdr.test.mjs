import assert from "node:assert/strict";
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

const plannerModule = new URL("../scripts/waystation-herdr.mjs", import.meta.url);
const { planHerdr } = await import(plannerModule.href).catch((error) => {
  if (error.code !== "ERR_MODULE_NOT_FOUND" || error.url !== plannerModule.href) throw error;
  // Before the helper exists, report missing actions against the same fixtures.
  return { planHerdr: () => ({ changes: [] }) };
});

const layoutPath = "layouts/waystation.json";
const modFiles = {
  "waystation-activity": ["activity.js"],
  "waystation-chrome": [
    "approved-a5.svg", "fonts/IMFellEnglishSC-Regular.ttf", "fonts/OFL-IMFellEnglishSC.txt",
    "fonts/OFL-SourceSans3.txt", "fonts/SourceSans3-Bold.ttf", "fonts/SourceSans3-Medium.ttf",
    "fonts/SourceSans3-Regular.ttf", "fonts/SourceSans3-SemiBold.ttf",
  ],
  "waystation-creations": [
    "LICENSE", "PROVENANCE.md", "agents.js", "creation-cli.js", "linked-projects.js", "menus.js",
    "observation-cli.js", "observation-sidebar.js", "observations.js", "sidebar.js", "spaces.js",
    "wick-cli.js", "wick-sidebar.js",
  ],
};
const wickModule = "mods/waystation-creations/wick-sidebar.js";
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

function layoutFixture() {
  return {
    id: "root", type: "row", title: "The Waystation", theme: "graphite",
    children: [{
      id: "sidebar", type: "column", size: { px: 268 },
      children: [{
        id: "sidebar-lists", type: "column",
        children: [
          { id: "spaces", type: "block", size: { weight: 1 }, min: 90,
            content: { mod: "waystation-creations", props: { part: "spaces" } } },
          { id: "agents", type: "block", size: { weight: 1 },
            content: { mod: "waystation-activity" } },
          { id: "observations", type: "block", size: { px: 168 }, min: 32, max: 340,
            content: { mod: "waystation-creations", props: { part: "observation-sidebar" } } },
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

function spaceProps(layout) {
  return sections(layout).find(({ id }) => id === "spaces").content.props;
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
  const wickSocket = join(root, "run/service.sock");
  const creationCli = join(root, "local cli/waystation");
  const creationStore = join(root, "authority");
  const localAuthority = { creationCli, creationStore };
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

  function installed(layout) {
    for (const [path, bytes] of managed) write(target(path), bytes);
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

  return { root, wickSocket, localAuthority, packaged, managed, source, target, installed, plan };
}

function bytes(image) {
  return Buffer.from(image.bytes, "base64");
}

test("plans a fresh profile from the packaged layout and approved mods without opting into Wick", (t) => {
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

test("opts a fresh profile into Wick only with an explicit local CLI and store", (t) => {
  const f = fixture(t);
  const requested = { wickSocket: f.wickSocket, ...f.localAuthority };
  const layout = f.plan(requested).find(({ path }) => path === f.target(layoutPath));
  const expected = structuredClone(f.packaged);
  Object.assign(spaceProps(expected), requested);
  assert.equal(layout.before, null);
  assert.deepEqual(JSON.parse(bytes(layout.after).toString("utf8")), expected);
});

test("rejects a requested Wick socket without both local authority paths", (t) => {
  const f = fixture(t);
  const { creationCli, creationStore } = f.localAuthority;
  assert.throws(() => f.plan({ wickSocket: f.wickSocket, creationCli }), /creationStore|local authority/i);
  assert.throws(() => f.plan({ wickSocket: f.wickSocket, creationStore }), /creationCli|local authority/i);

  const live = structuredClone(f.packaged);
  spaceProps(live).creationCli = creationCli;
  f.installed(live);
  assert.throws(() => f.plan({ wickSocket: f.wickSocket }), /creationStore|local authority/i);
});

test("upgrades only changed mod files and inserts the package Wick block beside the live Observations", (t) => {
  const f = fixture(t);
  const live = structuredClone(f.packaged);
  live.title = "Custom profile";
  live.theme = "custom";
  live.children[0].size.px = 303;
  const children = sections(live);
  const observations = children[2];
  observations.size.px = 200;
  Object.assign(spaceProps(live), {
    ...f.localAuthority,
    observationService: {
      command: "fixture-observation-cli", args: [], url: "https://observations.invalid", project: "fixture",
    },
    localOptions: { keep: ["this", "also"] },
    wickSocket: join(f.root, "existing/service.sock"),
  });
  const localBlock = { id: "local-notes", type: "block", content: { mod: "my-notes" } };
  children.splice(3, 1, localBlock);
  f.installed(live);
  const oldModule = Buffer.from("// Old installed Wick module\n");
  write(f.target(wickModule), oldModule);

  const changes = f.plan();
  assert.deepEqual(changes.map(({ path }) => path).sort(), [layoutPath, wickModule].map(f.target).sort());
  const layout = changes.find(({ path }) => path === f.target(layoutPath));
  assert.deepEqual(bytes(layout.before), Buffer.from(json(live)));
  const expected = structuredClone(live);
  sections(expected).splice(3, 0, sections(f.packaged)[3]);
  assert.deepEqual(JSON.parse(bytes(layout.after).toString("utf8")), expected);
  const mod = changes.find(({ path }) => path === f.target(wickModule));
  assert.deepEqual(bytes(mod.before), oldModule);
  assert.deepEqual(bytes(mod.after), readFileSync(f.source(wickModule)));
});

test("opts an existing local authority into Wick without rewriting a matching profile", (t) => {
  const f = fixture(t);
  const live = structuredClone(f.packaged);
  sections(live)[3].size.px = 96;
  Object.assign(spaceProps(live), f.localAuthority);
  f.installed(live);
  assert.deepEqual(f.plan(), []);

  const [change, ...rest] = f.plan({ wickSocket: f.wickSocket });
  assert.deepEqual(rest, []);
  assert.equal(change.path, f.target(layoutPath));
  assert.deepEqual(bytes(change.before), Buffer.from(json(live)));
  spaceProps(live).wickSocket = f.wickSocket;
  assert.deepEqual(JSON.parse(bytes(change.after).toString("utf8")), live);

  // Use different JSON formatting to distinguish correctness from byte equality for layouts.
  write(f.target(layoutPath), JSON.stringify(live));
  assert.deepEqual(f.plan({ wickSocket: f.wickSocket, ...f.localAuthority }), []);
});

test("rejects redirecting an explicitly configured Wick socket", (t) => {
  const f = fixture(t);
  const live = structuredClone(f.packaged);
  Object.assign(spaceProps(live), f.localAuthority, { wickSocket: join(f.root, "other-authority/service.sock") });
  f.installed(live);
  assert.throws(() => f.plan({ wickSocket: f.wickSocket }), /wickSocket|Wick socket/i);
});

test("rejects opting into Wick with a conflicting CLI or store", (t) => {
  const f = fixture(t);
  const live = structuredClone(f.packaged);
  Object.assign(spaceProps(live), f.localAuthority);
  f.installed(live);
  for (const field of ["creationCli", "creationStore"]) {
    const requested = { wickSocket: f.wickSocket, ...f.localAuthority, [field]: join(f.root, "other", field) };
    assert.throws(() => f.plan(requested), new RegExp(`${field}|local authority`, "i"));
  }
});

test("rejects a Wick opt-in when explicit remote Observations would take precedence", (t) => {
  const f = fixture(t);
  const live = structuredClone(f.packaged);
  Object.assign(spaceProps(live), f.localAuthority, {
    observationService: {
      command: "fixture-observation-cli", args: [], url: "https://observations.invalid", project: "fixture",
    },
  });
  f.installed(live);
  assert.throws(() => f.plan({ wickSocket: f.wickSocket }), /observationService|remote Observations/i);
});

test("rejects ambiguous or conflicting layout anchors instead of guessing", async (t) => {
  for (const [name, mutate] of [
    ["duplicate Observations in another branch", (layout) => {
      layout.children[1].children.push(structuredClone(sections(layout)[2]));
    }],
    ["unrelated mod with the Observations ID", (layout) => {
      sections(layout)[2].content.mod = "local-mod";
    }],
    ["unrelated block claiming the Wick ID", (layout) => {
      sections(layout)[3].content = { mod: "local-mod" };
    }],
    ["duplicate Wick", (layout) => {
      sections(layout).push(structuredClone(sections(layout)[3]));
    }],
    ["duplicate Spaces in another branch", (layout) => {
      layout.children[1].children.push(structuredClone(sections(layout)[0]));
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
