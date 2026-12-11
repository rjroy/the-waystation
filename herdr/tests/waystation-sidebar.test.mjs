// Run with: node --experimental-vm-modules --test herdr/tests/waystation-sidebar.test.mjs
// This is a description-level mod host, not a replacement for a native render.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const layout = JSON.parse(await readFile(resolve(root, "layouts/waystation.json"), "utf8"));
function find(node, id) {
  return node.id === id ? node : node.children?.map(n => find(n, id)).find(Boolean);
}
const block = find(layout, "agents");
const mod = block?.content?.mod;
const custom = mod && mod !== "sheet-side" && mod !== "agents";

test("the Waystation layout binds its own header and activity mods", () => {
  assert.equal(layout.id, "root");
  assert.equal(layout.title, "The Waystation");
  assert.equal(find(layout, "waystation-header")?.content?.mod, "waystation-chrome");
  assert.equal(mod, "waystation-activity");
  assert.equal(find(layout, "sidebar-top")?.content?.mod, "sheet-side");
  assert.equal(find(layout, "spaces")?.content?.mod, "waystation-creations");
  assert.equal(find(layout, "spaces")?.content?.props?.part, "spaces");
  assert.equal(find(layout, "sidebar-footer")?.content?.mod, "sheet-side");
});

test("the agent area is replaced rather than retaining the generic Agents list", () => {
  assert.ok(custom, "the agents area must render Ready for you and Possibilities, not the generic Agents list");
});

function makeElement() {
  const node = { items: [], click: null, label: null, tip: null };
  let proxy;
  proxy = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "child") return child => (target.items.push(child), proxy);
      if (key === "children") return children => (target.items.push(...children), proxy);
      return (...args) => {
        if (key === "on_click") target.click = args[0];
        if (key === "accessibility_label") target.label = args[0];
        if (key === "tooltip") target.tip = args[0];
        if (key === "when" && args[0]) args[1](proxy);
        return proxy;
      };
    },
  });
  return proxy;
}

const program = { key: "opencode", name: "OpenCode", icon: null, tint: false,
  tile: null, color: null, shell: false, agent: true };
function agent(address, status, title, space = "Studio") {
  return { address, status, title, space_name: space, space: "space", tab: "tab",
    pane: address, tab_name: "1", tab_index: 0, program, app: "opencode",
    since: null, seq: 1, pinned: false, focused: false };
}
function text(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node?.items?.map(text).join(" ") ?? "";
}
function clickable(node, label) {
  if (!node?.items) return null;
  for (const child of node.items) {
    const found = clickable(child, label);
    if (found) return found;
  }
  return node.click && (text(node).includes(label) || node.label?.includes(label)) ? node : null;
}

async function host(state, target = mod) {
  const calls = [];
  const context = vm.createContext({ console, Math, JSON, Date });
  const api = {
    agents: () => state.agents,
    machines: () => state.machines,
    spaces: () => state.spaces,
    terminals: () => state.terminals,
    panes: () => [],
    props: () => target === "waystation-creations" ? { part: "spaces" } : block.content.props ?? {},
    layout: () => state.layout ?? layout,
    layoutOptions: () => ({}),
    theme: () => new Proxy({}, { get: (_, key) => String(key) }),
    checking: () => target === "waystation-creations",
    focused: () => state.focused ?? null,
    shared: key => state.shared?.[key] ?? null,
    window: () => ({ platform: "linux" }),
    run: (command, args) => calls.push({ command, args }),
    setAgentOrder: () => null,
    setShared: () => null,
    closeOverlay: () => null,
    openOverlay: args => calls.push({ command: "overlay", args }),
    exec: () => null,
    hc: () => null,
    keys: () => [],
    updates: () => ({ app: {}, mode: "" }),
    watchFolder: () => null,
  };
  const ui = { View: class {}, div: makeElement, h_flex: makeElement,
    v_flex: makeElement, image: makeElement, svg: makeElement,
    Button: { new: makeElement },
    ScrollHandle: { new: () => ({}) } };
  const cache = new Map();
  async function load(path) {
    if (cache.has(path)) return cache.get(path);
    const source = await readFile(path, "utf8");
    const module = new vm.SourceTextModule(source, { context, identifier: path });
    cache.set(path, module);
    await module.link(async (specifier, referencing) => {
      if (specifier.startsWith(".")) return load(resolve(dirname(referencing.identifier), specifier));
      const exports = specifier === "herdr" ? api : ui;
      return new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      }, { context });
    });
    return module;
  }
  const module = await load(resolve(root, "mods", target, "main.js"));
  await module.evaluate();
  const view = new module.namespace.default();
  view.init?.({}, { notify() {} });
  return { view, calls };
}

test("Creations retains native space creation and routes menus to its own copy", async () => {
  const state = { agents: [], terminals: [], spaces: [], machines: [] };
  const { view, calls } = await host(state, "waystation-creations");
  view.spaces.rows = () => [];
  const expanded = view.render();
  assert.match(text(expanded), /Creations/);
  const add = clickable(expanded, "New creation");
  assert.ok(add);
  assert.equal(add.label, "New creation");
  assert.equal(add.tip, "New creation");
  add.click();
  assert.equal(calls.at(-1)?.command, "space.new");
  view.spaces.menu({ id: "space-1" });
  assert.equal(calls.at(-1)?.args?.mod, "waystation-creations");
  assert.equal(calls.at(-1)?.args?.props?.space, "space-1");
  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  state.layout = rail;
  assert.ok(clickable(view.render(), "New creation"), "add control remains accessible on the rail");
});

test("live rows classify native status, use titles, and focus the exact address", { skip: !custom }, async () => {
  const state = {
    agents: [
      agent("t1", "blocked", "Choose a direction"),
      agent("remote/t1", "done", "Finished the draft", "Remote studio"),
      agent("t2", "working", "Explore the garden"),
      { ...agent("t3", "idle", "Idle is not done"), pinned: true },
    ],
    machines: [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }],
    spaces: [], terminals: [],
  };
  const { view, calls } = await host(state);
  const tree = view.render();
  const output = text(tree);
  const ready = output.indexOf("Ready for you");
  const possibilities = output.indexOf("Possibilities");
  assert.ok(ready >= 0 && possibilities > ready, output);
  const attention = output.slice(ready, possibilities);
  const working = output.slice(possibilities);
  for (const title of ["Choose a direction", "Finished the draft"]) {
    assert.equal(attention.split(title).length - 1, 1, output);
    assert.ok(!working.includes(title), output);
  }
  assert.equal(working.split("Explore the garden").length - 1, 1, output);
  assert.ok(!output.includes("Idle is not done"), output);
  assert.match(attention, /blocked|question/i);
  assert.match(attention, /unread/i);
  const row = clickable(tree, "Finished the draft");
  assert.ok(row, "the remote row must be clickable");
  row.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.at(-1)?.command, "pane.focus");
  assert.equal(calls.at(-1)?.args?.terminal, "remote/t1");
  state.agents = state.agents.filter(a => a.address !== "remote/t1");
  const count = calls.length;
  row.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.length, count, "a stale row must not focus a gone agent");
  const after = text(view.render());
  assert.ok(!after.includes("Finished the draft"), after);
  state.agents = [agent("t2", "done", "Explore the garden")];
  const moved = text(view.render());
  assert.ok(moved.slice(moved.indexOf("Ready for you"), moved.indexOf("Possibilities")).includes("Explore the garden"), moved);
  assert.ok(!moved.slice(moved.indexOf("Possibilities")).includes("Explore the garden"), moved);
});

test("pane-less live helpers peek at their exact address", { skip: !custom }, async () => {
  const state = {
    agents: [agent("remote/t1", "working", "Parent work", "Remote studio")],
    terminals: [{
      address: "remote/t2", parent: "remote/t1", state: "live", status: "blocked",
      title: "Helper question", program, app: "opencode", seq: 1, since: null,
    }],
    machines: [{ name: "remote", layout: "ready" }],
    spaces: [],
  };
  const { view, calls } = await host(state);
  const output = text(view.render());
  assert.equal(output.split("Helper question").length - 1, 1, output);
  const row = clickable(view.render(), "Helper question");
  assert.ok(row);
  row.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.at(-1)?.command, "terminal.peek");
  assert.equal(calls.at(-1)?.args?.terminal, "remote/t2");
  state.terminals = [];
  const count = calls.length;
  row.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.length, count);
});

test("raw helper error is blocked attention, while raw helper done stays hidden", { skip: !custom }, async () => {
  const state = {
    agents: [agent("remote/t1", "working", "Parent work", "Remote studio")],
    terminals: [
      { address: "remote/t2", parent: "remote/t1", state: "live", status: "error",
        title: "Helper failed", program, app: "opencode", seq: 1, since: null },
      { address: "remote/t3", parent: "remote/t1", state: "live", status: "done",
        title: "Helper raw done", program, app: "opencode", seq: 2, since: null },
    ],
    machines: [{ name: "remote", layout: "ready" }], spaces: [],
  };
  const { view, calls } = await host(state);
  const tree = view.render();
  const output = text(tree);
  const ready = output.indexOf("Ready for you");
  const possibilities = output.indexOf("Possibilities");
  assert.ok(ready >= 0 && possibilities > ready, output);
  const attention = output.slice(ready, possibilities);
  assert.equal(attention.split("Helper failed").length - 1, 1, output);
  assert.match(attention, /blocked/i);
  assert.ok(!output.slice(possibilities).includes("Helper failed"), output);
  assert.ok(!output.includes("Helper raw done"), output);
  assert.ok(output.slice(possibilities).includes("Parent work"), output);
  const row = clickable(tree, "Helper failed");
  assert.ok(row);
  row.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.at(-1)?.command, "terminal.peek");
  assert.equal(calls.at(-1)?.args?.terminal, "remote/t2");
});

test("idle pane agents stay out of expanded sections but remain actionable on the rail", { skip: !custom }, async () => {
  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  const state = {
    agents: [
      { ...agent("remote/t1", "idle", "Idle pinned", "Remote studio"), pinned: true },
      agent("t1", "idle", "Idle unpinned"),
    ],
    terminals: [], spaces: [],
    machines: [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }],
  };
  const { view, calls } = await host(state);
  const expanded = text(view.render());
  assert.ok(!expanded.includes("Idle pinned") && !expanded.includes("Idle unpinned"), expanded);
  state.layout = rail;
  const tree = view.render();
  const pinned = clickable(tree, "Idle pinned");
  const unpinned = clickable(tree, "Idle unpinned");
  assert.ok(pinned, "pinned idle agent remains visible on the rail");
  assert.ok(unpinned, "unpinned idle agent remains visible on the rail");
  pinned.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.at(-1)?.command, "pane.focus");
  assert.equal(calls.at(-1)?.args?.terminal, "remote/t1");
  unpinned.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.at(-1)?.command, "pane.focus");
  assert.equal(calls.at(-1)?.args?.terminal, "t1");
  const unpin = clickable(tree, "Unpin");
  assert.ok(unpin, "the pinned idle agent can be unpinned from the rail");
  unpin.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.at(-1)?.command, "terminal.pin");
  assert.equal(calls.at(-1)?.args?.terminal, "remote/t1");
  assert.equal(calls.at(-1)?.args?.pinned, false);
});

test("collapsed sidebar can restore its saved width", { skip: !custom }, async () => {
  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  const state = {
    agents: [], terminals: [], spaces: [], machines: [],
    layout: rail,
    shared: { layout: "waystation", '[\"sidebar.width\",\"waystation\"]': 310 },
  };
  const { view, calls } = await host(state);
  const expand = clickable(view.render(), "Expand sidebar");
  assert.ok(expand, "rail exposes the expansion control");
  expand.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.at(-1)?.command, "layout.resize");
  assert.equal(calls.at(-1)?.args?.id, "sidebar");
  assert.equal(calls.at(-1)?.args?.px, 310);
});

test("collapsed sidebar uses the Waystation width when no layout name is shared", { skip: !custom }, async () => {
  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  const state = {
    agents: [], terminals: [], spaces: [], machines: [],
    layout: rail,
    shared: { '["sidebar.width","waystation"]': 325 },
  };
  const { view, calls } = await host(state);
  const expand = clickable(view.render(), "Expand sidebar");
  assert.ok(expand);
  expand.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.at(-1)?.command, "layout.resize");
  assert.equal(calls.at(-1)?.args?.id, "sidebar");
  assert.equal(calls.at(-1)?.args?.px, 325);
});

test("a disconnected machine cannot trigger a stale focus", { skip: !custom }, async () => {
  const state = {
    agents: [agent("remote/t1", "blocked", "Remote question", "Remote studio")],
    machines: [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }],
    spaces: [], terminals: [],
  };
  const { view, calls } = await host(state);
  const row = clickable(view.render(), "Remote question");
  assert.ok(row);
  state.machines[1].layout = "unavailable";
  row.click({}, { stop_propagation() {}, notify() {} });
  assert.equal(calls.length, 0, "a disconnected target must not be focused");
  assert.doesNotThrow(() => view.render());
});
