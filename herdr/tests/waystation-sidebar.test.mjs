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
function findParent(node, id) {
  if (node.children?.some(child => child.id === id)) return node;
  return node.children?.map(child => findParent(child, id)).find(Boolean);
}
function layoutBlocks(node) {
  return node.type === "block" ? [node] : node.children?.flatMap(layoutBlocks) ?? [];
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
  const sections = layoutBlocks(find(layout, "sidebar-lists"));
  const agentsIndex = sections.findIndex(node => node.id === "agents");
  assert.ok(agentsIndex >= 0);
  assert.deepEqual(sections.slice(agentsIndex + 1, agentsIndex + 3).map(node => node.id), ["observations", "wick"]);
  assert.equal(find(layout, "observations")?.content?.mod, "waystation-creations");
  assert.equal(find(layout, "observations")?.content?.props?.part, "observation-sidebar");
  assert.equal(find(layout, "wick")?.content?.mod, "waystation-creations");
  assert.equal(find(layout, "wick")?.content?.props?.part, "wick-sidebar");
  assert.equal(find(layout, "sidebar-footer")?.content?.mod, "sheet-side");
});

test("the dividers above Observations and What's next? resize their fixed panels", () => {
  for (const id of ["observations", "wick"]) {
    const parent = findParent(layout, id);
    assert.equal(parent?.type, "column", `${id}: the divider changes height`);
    assert.notEqual(parent.resizable, false, `${id}: the divider's parent allows resizing`);
    const index = parent.children.findIndex(child => child.id === id);
    const preceding = parent.children[index - 1];
    const panel = parent.children[index];
    assert.ok(Number.isFinite(panel.size?.px) && panel.size.px > 0, `${id}: the panel has fixed pixel height`);
    // Herdr resizes the first fixed child at a divider, so the preceding child must be weighted.
    assert.ok(preceding?.size?.weight > 0 && preceding.size.px === undefined,
      `${id}: the preceding sibling must yield to the fixed panel`);
  }
});

test("the agent area is replaced rather than retaining the generic Agents list", () => {
  assert.ok(custom, "the agents area must render Ready for you and Possibilities, not the generic Agents list");
});

function makeElement() {
  const node = { items: [], click: null, outside: null, down: {}, up: {}, label: null, tip: null, fill: null,
    tabStop: false, focusHandle: null, keyDown: null, isDisabled: false };
  let proxy;
  proxy = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      // Returning a rendered element from an async helper must not make it a thenable.
      if (key === "then") return undefined;
      if (key === "child") return child => (target.items.push(child), proxy);
      if (key === "children") return children => (target.items.push(...children), proxy);
      return (...args) => {
        if (key === "on_click") target.click = args[0];
        if (key === "on_mouse_down") target.down[args[0]] = args[1];
        if (key === "on_mouse_down_out") target.outside = args[0];
        if (key === "on_mouse_up") target.up[args[0]] = args[1];
        if (key === "accessibility_label") target.label = args[0];
        if (key === "tooltip") target.tip = args[0];
        if (key === "bg") target.fill = args[0];
        if (key === "selectable") target.isSelectable = args[0] ?? true;
        if (key === "overflow_y_scrollbar") target.hasScrollbar = true;
        if (key === "tab_stop") target.tabStop = args[0];
        if (key === "track_focus") target.focusHandle = args[0];
        if (key === "on_key_down") target.keyDown = args[0];
        if (key === "disabled") target.isDisabled = args[0];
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
function elements(node, match) {
  if (!node?.items) return [];
  return [...(match(node) ? [node] : []), ...node.items.flatMap(child => elements(child, match))];
}
function clickable(node, label) {
  if (!node?.items) return null;
  for (const child of node.items) {
    const found = clickable(child, label);
    if (found) return found;
  }
  return node.click && (text(node).includes(label) || node.label?.includes(label)) ? node : null;
}

function actionableRows(node, label) {
  if (!node?.items) return [];
  const isAction = node.click || (node.down.left && node.up.left);
  const matches = text(node).includes(label) || node.label?.includes(label);
  return [...node.items.flatMap(child => actionableRows(child, label)), ...(isAction && matches ? [node] : [])];
}

function glyphFill(node, glyph) {
  if (!node?.items) return null;
  if (node.fill && node.items.includes(glyph)) return node.fill;
  return node.items.map(child => glyphFill(child, glyph)).find(Boolean) ?? null;
}

async function host(state, target = mod) {
  const calls = [];
  const clipboard = [];
  const pending = [];
  const timers = new Set();
  let elapsed = 0;
  const epoch = Date.now();
  function timer(ms, task, repeat) {
    const entry = { at: elapsed + ms, ms, task, repeat };
    timers.add(entry);
    return { cancel: () => timers.delete(entry) };
  }
  const storage = state.storage ?? new Map();
  const context = vm.createContext({
    console, Math, JSON,
    Date: class extends Date { static now() { return state.now?.() ?? epoch + elapsed; } },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  });
  const isCreations = target === "waystation-creations";
  let rendering = false;
  let focusedHandle = null;
  const cx = {
    notify() { if (rendering) throw new Error("cx.notify() is not allowed during the render phase"); },
    stop_propagation() {},
    write_to_clipboard: value => clipboard.push(value),
    focus_handle() {
      const handle = { focus: () => { focusedHandle = handle; }, is_focused: () => focusedHandle === handle };
      return handle;
    },
    // Native spawn enters the callback synchronously, up to its first await.
    spawn: task => pending.push((async () => task(cx))()),
    timer: { after: (ms, task) => timer(ms, task, false), every: (ms, task) => timer(ms, task, true) },
  };
  async function settle() {
    while (pending.length) await Promise.all(pending.splice(0));
  }
  async function tick(ms = 150) {
    elapsed += ms;
    for (const entry of [...timers]) {
      if (!timers.has(entry) || entry.at > elapsed) continue;
      if (entry.repeat) entry.at = elapsed + entry.ms;
      else timers.delete(entry);
      pending.push((async () => entry.task(cx))());
    }
    await settle();
  }
  const api = {
    agents: () => state.agents,
    machines: () => state.machines,
    spaces: () => state.spaces,
    terminals: () => state.terminals,
    panes: () => state.panes ?? [],
    props: () => isCreations ? { part: "spaces", ...state.creationProps } : block.content.props ?? {},
    layout: () => state.layout ?? layout,
    layoutOptions: () => state.layoutOptions ?? {},
    theme: () => new Proxy({}, { get: (_, key) => String(key) }),
    checking: () => isCreations && !state.liveCreations,
    focused: () => state.focused ?? null,
    shared: key => state.shared?.[key] ?? null,
    window: () => state.window === undefined ? { platform: "linux", active: true, visible: true } : state.window,
    run: (command, args) => calls.push({ command, args }),
    setAgentOrder: order => state.onAgentOrder?.([...order]),
    setShared: (key, value) => state.onSharedWrite?.(key, value) ?? null,
    closeOverlay: id => state.onCloseOverlay?.(id) ?? null,
    openOverlay: args => calls.push({ command: "overlay", args }),
    exec: (file, args, options) => state.exec?.(file, args, options) ?? null,
    hc: args => state.hc?.(args) ?? null,
    keys: () => [],
    updates: () => ({ app: {}, mode: "" }),
    watchFolder: () => null,
  };
  const ui = { View: class {}, div: makeElement, h_flex: makeElement,
    v_flex: makeElement, image: makeElement,
    svg: path => { const element = makeElement(); element.svgPath = path; return element; },
    Button: { new: makeElement },
    TextView: {
      html: (_id, source) => makeElement().child(source.replace(/<[^>]*>/g, "")),
      markdown: (_id, source) => makeElement().child(source),
    },
    InputState: { new: (options = {}) => {
      let value = options.value ?? "";
      const handlers = new Map();
      return {
        value: () => value,
        set_value: next => { value = next; },
        on: (event, handler) => { handlers.set(event, handler); return true; },
        focus() {}, blur() {}, release: () => true,
        // Simulate native typing separately from programmatic set_value.
        type(next) { value = next; handlers.get("change")?.({}, cx); },
      };
    } },
    Input: { new: input => { const element = makeElement(); element.input = input; return element; } },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) } };
  const sources = new Map();
  function sourceModule(path) {
    if (!sources.has(path)) {
      // Concurrent imports share the same construction, even before the file read finishes.
      sources.set(path, readFile(path, "utf8")
        .then(source => new vm.SourceTextModule(source, { context, identifier: path })));
    }
    return sources.get(path);
  }
  const builtins = new Map(Object.entries({ herdr: api, "gpui-kit": ui, "gpui-base": ui }).map(([name, exports]) =>
    [name, new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context, identifier: name })]));
  const module = await sourceModule(resolve(root, "mods", target, "main.js"));
  await module.link((specifier, referencing) => {
    if (specifier.startsWith(".")) return sourceModule(resolve(dirname(referencing.identifier), specifier));
    if (!builtins.has(specifier)) throw new Error(`Unexpected mod import: ${specifier}`);
    return builtins.get(specifier);
  });
  await module.evaluate();
  const view = new module.namespace.default();
  view.init?.({}, cx);
  const render = view.render.bind(view);
  view.render = () => {
    rendering = true;
    try { return render(cx); }
    finally { rendering = false; }
  };
  return { view, calls, clipboard, cx, settle, tick };
}

test("expanded Waystation sidebar headings show five distinct section icons", async () => {
  const state = { liveCreations: true, agents: [], terminals: [], spaces: [], machines: [] };
  const [creations, activity, observations, wick] = await Promise.all(
    ["spaces", "agents", "observations", "wick"].map(id => {
      const { mod, props } = find(layout, id).content;
      return host({ ...state, creationProps: props }, mod);
    }),
  );
  const activityTree = activity.view.render();
  const sections = [
    [creations.view.render(), "Creations", "New creation"],
    [activityTree, "Ready for you", "Ready for you"],
    [activityTree, "Possibilities", "Possibilities"],
    [observations.view.render(), "Observations", "observations"],
    [wick.view.render(), "What's next?", "What's next?"],
  ];
  const normalize = text => text.replaceAll("’", "'");
  const icons = sections.map(([tree, title, control]) => {
    // A row icon or a section's fold/add affordance cannot stand in for its heading icon.
    const heading = elements(tree, node => normalize(text(node)).includes(title)
      && elements(node, child => typeof child.click === "function"
        && normalize(child.label ?? "").toLowerCase().includes(control.toLowerCase())).length > 0).at(-1);
    assert.ok(heading, `expected ${title} beside its heading control`);
    const paths = elements(heading, node => typeof node.svgPath === "string")
      .map(node => node.svgPath)
      .filter(path => !/(?:^|\/)(?:plus|chevron-[^/]+)\.svg$/.test(path));
    assert.equal(paths.length, 1, `expected a section icon for ${title}`);
    return paths[0];
  });
  assert.equal(new Set(icons).size, sections.length, "each visible heading uses its own icon");
});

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
  const sidebar = find(rail, "sidebar");
  sidebar.size.px = sidebar.min;
  state.layout = rail;
  const railAdd = clickable(view.render(), "New creation");
  assert.equal(railAdd?.label, "New creation", "add control remains accessible on the rail");
  const before = calls.length;
  railAdd.click();
  assert.deepEqual(calls.slice(before).map(call => call.command), ["space.new"]);
});

const repo = { project: "orchard", systemId: "linux-core", folder: "/checkout/orchard" };
const windowsRepo = { project: repo.project, systemId: "windows-core", folder: "C:\\Work Area\\orchard" };
const nativeSpace = (id, folder, machine = null, fields = {}) => ({
  id, folder, machine, name: id, active: false, tabs: [], ...fields,
});
const json = value => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });

// Observation integration uses the same description-level host as Creations.
// It records argument vectors, so literal input is never interpreted by a shell.
async function observationHost({ platform = "linux", options = {
  creationCli: "/opt/Waystation Tools/waystation", creationStore: "/tmp/store with spaces",
} } = {}) {
  const invocations = [];
  const issue = { id: "obs-1", project: "orchard", name: "A fallen branch",
    status: "observation", revision: "rev:original" };
  const second = { id: "obs-2", project: "mill", name: "A loose hinge",
    status: "observation", revision: "rev:second" };
  const configuredLayout = structuredClone(layout);
  find(configuredLayout, "spaces").content.props = { part: "spaces", ...options };
  const state = {
    liveCreations: true, creationProps: { part: "observation-sidebar" }, layout: configuredLayout,
    window: { platform, active: true, visible: true },
    agents: [], terminals: [], panes: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    hc: args => [...args].includes("status")
      ? json({ core: { id: "linux-core", name: "workstation" } }) : json({ machines: [] }),
    exec: (file, args, execOptions) => {
      const argv = [...args];
      invocations.push({ file, args: argv, on: execOptions?.on ?? null });
      if (file === "git") return { code: 128, stdout: "", stderr: "not a repository" };
      if (argv[0] === "creation") return json({ checkouts: [] });
      if (argv[0] === "observation") {
        if (argv.includes("overview")) return json({ observations: [issue, second], total: 2 });
        if (argv.includes("projects")) return json({ projects: ["orchard", "mill"] });
        if (argv.includes("list")) return json({ observations: argv.includes("mill") ? [second] : [issue] });
        if (argv.includes("get")) return json(argv.includes("obs-2") ? second : issue);
      }
      throw new Error(`Unexpected exec: ${file} ${argv.join(" ")}`);
    },
  };
  const h = await host(state, "waystation-creations");
  h.view.render();
  await h.tick();
  return { ...h, state, issue, second, invocations };
}

test("Observation opens an accessible dialog from its expanded and folded sidebar without terminal actions", async t => {
  for (const folded of [false, true]) {
    await t.test(folded ? "folded" : "expanded", async () => {
      const h = await observationHost();
      if (folded) {
        const rail = structuredClone(h.state.layout);
        find(rail, "sidebar").size.px = 44;
        h.state.layout = rail;
      }
      const action = clickable(h.view.render(), "+ Observation");
      assert.ok(action, "Observation must be an accessible actionable control");
      assert.match(action.label ?? "", /observation/i);
      await action.click({}, h.cx);
      await h.settle();
      const overlay = h.calls.find(call => call.command === "overlay");
      assert.equal(overlay?.args?.kind, "dialog");
      assert.deepEqual(h.calls.filter(call => call.command !== "overlay"), [],
        "opening observations must not write to a terminal or launch an agent");
    });
  }
});

test("the visible Observations heading folds its rows without taking over capture", async () => {
  const h = await observationHost();
  const section = find(h.state.layout, "observations");
  const expanded = h.view.render();
  assert.ok(clickable(expanded, h.issue.name), "start with a visible preview");
  const fold = elements(expanded, node => node.click && /^collapse observations$/i.test(node.label ?? ""))[0];
  assert.ok(fold?.tabStop && !fold.isDisabled, "the heading is an accessible fold control");
  assert.match(text(fold), /\bObservations\b/, "the visible title belongs to the fold control");
  const expandedAdd = clickable(expanded, "+ Observation");
  assert.ok(expandedAdd && !elements(fold, node => node === expandedAdd).length,
    "capture is not nested in the heading control");
  await clickRow(h, fold);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id, args?.px]),
    [["layout.resize", section.id, section.min]], "the heading folds without opening capture");

  section.size.px = section.min;
  const folded = h.view.render();
  assert.equal(clickable(folded, h.issue.name), null);
  const add = clickable(folded, "+ Observation");
  assert.ok(add, "capture stays available when the section is folded");
  await clickRow(h, add);
  assert.deepEqual(h.calls.slice(1).map(call => [call.command, call.args?.kind, call.args?.props?.observationDialog]),
    [["overlay", "dialog", true]], "capture opens only its own dialog");
});

test("Observation does not grant CLI authority without trusted Linux opt-in", async t => {
  for (const [name, platform, options] of [
    ["Windows", "windows", { creationCli: "/opt/waystation", creationStore: "/tmp/store" }],
    ["unknown platform", null, { creationCli: "/opt/waystation", creationStore: "/tmp/store" }],
    ["not configured", "linux", {}],
  ]) {
    await t.test(name, async () => {
      const h = await observationHost({ platform, options });
      await h.tick(1_000);
      const action = clickable(h.view.render(), "+ Observation");
      if (action) {
        await action.click({}, h.cx);
        await h.settle();
      }
      assert.ok(!h.invocations.some(call => call.args[0] === "observation"));
      assert.ok(!h.calls.some(call => call.command !== "overlay"));
    });
  }
});

const windowsObservationService = {
  command: "C:\\Program Files\\nodejs\\node.exe",
  args: ["C:\\Waystation Tools\\waystation.mjs"],
  url: "https://waystation.example.test",
  project: "orchard",
};

test("Windows observation capture uses the configured local service command and literal argv", async () => {
  const service = windowsObservationService;
  const configuredLayout = structuredClone(layout);
  find(configuredLayout, "spaces").content.props = { part: "spaces", observationService: service };
  const invocations = [];
  const state = {
    liveCreations: true, creationProps: { part: "observation-sidebar" }, layout: configuredLayout,
    window: { platform: "windows", active: true, visible: true },
    agents: [], terminals: [], panes: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    exec: (file, args, options) => {
      const argv = [...args];
      invocations.push({ file, args: argv, options });
      if (argv.includes("overview")) return json({ observations: [], total: 0 });
      if (argv.includes("projects")) return json({ projects: ["orchard", "mill"] });
      if (argv.includes("list")) return json({ observations: [] });
      if (argv.includes("create")) return json({ id: "obs-1", project: "orchard",
        name: argv[argv.indexOf("--text") + 1], status: "observation", revision: "rev:created" });
      throw new Error(`Unexpected exec: ${file} ${argv.join(" ")}`);
    },
  };
  const sidebar = await host(state, "waystation-creations");
  await sidebar.settle();
  const add = clickable(sidebar.view.render(), "+ Observation");
  assert.ok(add, "configured Windows service enables observation capture");
  await add.click({}, sidebar.cx);
  await sidebar.settle();
  const overlay = sidebar.calls.find(call => call.command === "overlay");
  assert.ok(overlay, "capture opens the observation dialog");
  const dialog = await host({ ...state, creationProps: overlay.args.props }, "waystation-creations");
  await dialog.settle();
  let tree = dialog.view.render();
  assert.equal(clickable(tree, "mill"), null, "other service projects cannot be selected");
  const choice = clickable(tree, "orchard");
  if (choice) {
    await choice.click({}, dialog.cx);
    await dialog.settle();
    tree = dialog.view.render();
  }
  const input = findInput(tree, "Observation text");
  assert.ok(input, "the configured project can capture an observation");
  const draft = `  A "literal" $note & $(not a command)  `;
  input.type(draft);
  const save = clickable(dialog.view.render(), "Save observation");
  assert.ok(save);
  await save.click({}, dialog.cx);
  await dialog.settle();
  const create = invocations.find(call => call.args.includes("create"));
  assert.ok(create, "capture invokes observation create");
  assertFlag(create.args, "--project", "orchard");
  assertFlag(create.args, "--text", draft);
  for (const call of invocations) {
    assert.equal(call.file, service.command);
    assert.equal(call.options?.on, null, "service runs on the local Windows host");
    assert.equal(Object.hasOwn(call.options, "env"), false, "Herdr exec does not support env injection");
    assert.deepEqual(call.args.slice(0, 2), [...service.args, "observation"]);
    assertFlag(call.args, "--service-url", service.url);
    assertFlag(call.args, "--service-project", service.project);
    assert.ok(!call.args.includes("--store"));
  }
  assert.deepEqual([...sidebar.calls, ...dialog.calls].filter(call => call.command !== "overlay"), [],
    "capture does not use a terminal or launch an agent");
});

test("Invalid configured observation service never falls back to local authority", async t => {
  for (const [name, service] of [
    ["insecure URL", { ...windowsObservationService, url: "http://waystation.example.test" }],
    ["URL path", { ...windowsObservationService, url: "https://waystation.example.test/base" }],
    ["URL query", { ...windowsObservationService, url: "https://waystation.example.test?tenant=orchard" }],
    ["numeric final hostname label", { ...windowsObservationService, url: "https://waystation.123" }],
    ["missing project", { ...windowsObservationService, project: "" }],
    ["invalid project", { ...windowsObservationService, project: "global" }],
    ["invalid args", { ...windowsObservationService, args: "waystation.mjs" }],
  ]) {
    for (const platform of ["windows", "linux"]) {
      await t.test(`${name} on ${platform}`, async () => {
        const h = await observationHost({ platform, options: {
          creationCli: "/opt/waystation", creationStore: "/tmp/store", observationService: service,
        } });
        await h.tick(1_000);
        const add = clickable(h.view.render(), "+ Observation");
        assert.equal(add, null, "invalid service must not expose capture");
        assert.equal(h.calls.some(call => call.command === "overlay"), false);
        assert.deepEqual(h.invocations, [], "invalid service config must not invoke local or remote authority");
      });
    }
  }
});

test("Windows accepts a bracketed IPv6 HTTPS origin with a port", async () => {
  const service = { ...windowsObservationService, url: "https://[2001:db8::1]:8443" };
  const h = await observationHost({ platform: "windows", options: { observationService: service } });
  assert.ok(clickable(h.view.render(), "+ Observation"), "valid IPv6 origin enables capture");
  const read = h.invocations.find(call => call.args.includes("observation"));
  assert.ok(read, "valid IPv6 origin reaches the configured service adapter");
  assert.equal(read.file, service.command);
  assertFlag(read.args, "--service-url", service.url);
  assert.equal(read.on, null);
});

test("A confirmed create is not retried after observation authority changes and returns", async () => {
  const serviceA = windowsObservationService;
  const serviceB = { ...serviceA, url: "https://other.example.test" };
  const configuredLayout = structuredClone(layout);
  const spacesProps = find(configuredLayout, "spaces").content.props;
  spacesProps.observationService = serviceA;
  const draft = "A note saved while changing authority";
  const previous = { id: "obs-1", project: "orchard", name: "Only in authority A",
    status: "observation", revision: "rev:previous" };
  const writes = [];
  let resolveCreate;
  const pendingCreate = new Promise(resolve => { resolveCreate = resolve; });
  const state = {
    liveCreations: true, creationProps: { observationDialog: true, observationBound: true,
      observationService: serviceA }, layout: configuredLayout,
    window: { platform: "windows", active: true, visible: true },
    agents: [], terminals: [], panes: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    exec: (_file, args) => {
      const argv = [...args];
      if (argv.includes("projects")) return json({ projects: ["orchard"] });
      if (argv.includes("list")) return json({ observations: [previous] });
      if (argv.includes("create")) {
        writes.push(argv);
        return writes.length === 1 ? pendingCreate : json({ ...previous, id: "obs-2", name: draft });
      }
      throw new Error(`Unexpected exec: ${argv.join(" ")}`);
    },
  };
  const dialog = await host(state, "waystation-creations");
  await dialog.settle();
  const choice = clickable(dialog.view.render(), "orchard");
  if (choice && !findInput(dialog.view.render(), "Observation text")) {
    await choice.click({}, dialog.cx);
    await dialog.settle();
  }
  assert.match(text(dialog.view.render()), /Only in authority A/);
  const input = findInput(dialog.view.render(), "Observation text");
  assert.ok(input);
  input.type(draft);
  const save = clickable(dialog.view.render(), "Save observation");
  assert.ok(save);
  await save.click({}, dialog.cx);
  assert.equal(writes.length, 1, "first create was dispatched before the authority change");
  spacesProps.observationService = serviceB;
  resolveCreate(json({ ...previous, id: "obs-2", name: draft, revision: "rev:created" }));
  await dialog.settle();
  const changedTree = dialog.view.render();
  const staleRowVisible = text(changedTree).includes("Only in authority A");
  spacesProps.observationService = serviceA;
  const restoredTree = dialog.view.render();
  const confirmedShownAsFailure = /can.t save|failed|retry/i.test(`${text(changedTree)} ${text(restoredTree)}`);
  const retry = clickable(restoredTree, "Save observation");
  if (retry) {
    await retry.click({}, dialog.cx);
    await dialog.settle();
  }
  assert.deepEqual({ writes: writes.length, staleRowVisible, confirmedShownAsFailure },
    { writes: 1, staleRowVisible: false, confirmedShownAsFailure: false },
    "confirmed A create must not become a retryable failure or leak A rows while B is current");
});

test("Unknown create outcome remains visible after the observation authority changes", async () => {
  const serviceA = windowsObservationService;
  const serviceB = { ...serviceA, url: "https://other.example.test" };
  const configuredLayout = structuredClone(layout);
  const spacesProps = find(configuredLayout, "spaces").content.props;
  spacesProps.observationService = serviceA;
  const draft = "Private pending observation";
  const previous = { id: "obs-1", project: "orchard", name: "Only in authority A",
    status: "observation", revision: "rev:previous" };
  let resolveCreate;
  const pendingCreate = new Promise(resolve => { resolveCreate = resolve; });
  const writes = [];
  const state = {
    liveCreations: true, creationProps: { observationDialog: true, observationBound: true,
      observationService: serviceA }, layout: configuredLayout,
    window: { platform: "windows", active: true, visible: true },
    agents: [], terminals: [], panes: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    exec: (_file, args) => {
      const argv = [...args];
      if (argv.includes("projects")) return json({ projects: ["orchard"] });
      if (argv.includes("list")) return json({ observations: [previous] });
      if (argv.includes("create")) {
        writes.push(argv);
        return pendingCreate;
      }
      throw new Error(`Unexpected exec: ${argv.join(" ")}`);
    },
  };
  const dialog = await host(state, "waystation-creations");
  await dialog.settle();
  const choice = clickable(dialog.view.render(), "orchard");
  if (choice && !findInput(dialog.view.render(), "Observation text")) {
    await choice.click({}, dialog.cx);
    await dialog.settle();
  }
  assert.match(text(dialog.view.render()), /Only in authority A/);
  const input = findInput(dialog.view.render(), "Observation text");
  assert.ok(input);
  input.type(draft);
  const save = clickable(dialog.view.render(), "Save observation");
  assert.ok(save);
  await save.click({}, dialog.cx);
  assert.equal(writes.length, 1, "A create was dispatched before the configuration changed");
  spacesProps.observationService = serviceB;
  resolveCreate({ code: 1, stdout: "", stderr: "observation write outcome unknown" });
  await dialog.settle();
  await dialog.tick(1_000);
  const changedTree = dialog.view.render();
  const message = text(changedTree);
  assert.equal(writes.length, 1, "unknown outcome must not trigger an automatic second create");
  assert.doesNotMatch(message, /Only in authority A|Private pending observation|waystation\.example\.test/,
    "the changed-authority view must not expose old rows or draft");
  assert.match(message, /unknown|uncertain|may (?:have|not have)/i,
    "the dialog must disclose the uncertain outcome before closing");
  assert.match(message, /check|review|verify/i, "tell the user to check before trying again");
  assert.match(message, /before|again/i, "make the check-before-retry guidance explicit");
  assert.ok(clickable(changedTree, "Done"), "the warning is visible before the user closes the dialog");
});

test("Observation dialog obtains registered projects and loads selected observation details through CLI", async () => {
  const h = await observationHost();
  const action = clickable(h.view.render(), "+ Observation");
  assert.ok(action, "expected Observation action");
  await action.click({}, h.cx);
  await h.settle();
  const overlay = h.calls.find(call => call.command === "overlay");
  assert.equal(overlay?.args?.kind, "dialog");
  assert.equal(overlay.args.modal, true, "native backdrop dismissal must not bypass the draft guard");
  assert.ok(overlay.args.props, "dialog must receive its configuration");
  const dialogState = { ...h.state, creationProps: overlay.args.props };
  const dialog = await host(dialogState, overlay.args.mod);
  dialog.view.render();
  await dialog.tick();
  const projects = h.invocations.find(call => call.args[0] === "observation" && call.args.includes("projects"));
  assert.ok(projects, "project choices come from the registered-project CLI");
  assert.equal(projects.file, "/opt/Waystation Tools/waystation");
  assert.equal(projects.on, null);
  assert.ok(projects.args.includes("/tmp/store with spaces"));
  const project = clickable(dialog.view.render(), "orchard");
  assert.ok(project, "a registered project must be selectable");
  await project.click({}, dialog.cx);
  await dialog.settle();
  const list = h.invocations.find(call => call.args[0] === "observation" && call.args.includes("list"));
  assert.ok(list?.args.includes("orchard"), "listing is scoped to the selected project");
  assertSummary(list.args, "list");
  const row = clickable(dialog.view.render(), "A fallen branch");
  assert.ok(row, "the selected Creation's observation is actionable");
  await row.click({}, dialog.cx);
  await dialog.settle();
  const get = h.invocations.find(call => call.args[0] === "observation" && call.args.includes("get"));
  assert.ok(get?.args.includes("orchard") && get.args.includes("obs-1"),
    "opening a row fetches that observation in its project");
  assertSummary(get.args, "get");
  assert.deepEqual([...h.calls, ...dialog.calls].filter(call => call.command !== "overlay"), []);
});

test("Observation sidebar shows overview rows with Creation and opens a row directly without terminal effects", async () => {
  const h = await observationHost();
  await h.tick(1_000);
  const overview = h.invocations.find(call => call.args[0] === "observation" && call.args.includes("overview"));
  assert.ok(overview, "sidebar reads one cross-project overview snapshot");
  assert.equal(overview.file, "/opt/Waystation Tools/waystation");
  assert.equal(overview.on, null);
  assert.ok(overview.args.includes("/tmp/store with spaces"));
  const tree = h.view.render();
  assert.match(text(tree), /Observations/);
  const row = clickable(tree, "A loose hinge");
  assert.ok(row, "overview note is actionable");
  assert.match(text(row), /mill/, "the row identifies its Creation");
  await row.click({}, h.cx);
  await h.settle();
  const overlay = h.calls.find(call => call.command === "overlay");
  assert.equal(overlay?.args?.kind, "dialog");
  assert.equal(overlay.args.props?.observationDialog, true);
  assert.equal(overlay.args.props?.project, "mill");
  assert.equal(overlay.args.props?.id, "obs-2");
  assert.equal(overlay.args.props?.creationCli, "/opt/Waystation Tools/waystation");
  assert.equal(overlay.args.props?.creationStore, "/tmp/store with spaces");
  const dialog = await host({ ...h.state, creationProps: overlay.args.props }, overlay.args.mod);
  dialog.view.render();
  await dialog.tick();
  const get = h.invocations.find(call => call.args[0] === "observation" && call.args.includes("get"));
  assert.ok(get, "opening a sidebar row fetches its current detail");
  assertFlag(get.args, "--project", "mill");
  assertFlag(get.args, "--id", "obs-2");
  assertSummary(get.args, "get");
  assert.deepEqual([...h.calls, ...dialog.calls].filter(call => call.command !== "overlay"), [],
    "row selection must not change focus, write a terminal, or launch an agent");
});

test("Observation row menu copies its reference without opening detail", async () => {
  const h = await observationHost();
  const row = clickable(h.view.render(), "A loose hinge");
  assert.ok(row?.down.right, "an observation row must have a right-click menu");
  const before = h.invocations.length;

  await row.down.right({}, h.cx);
  await h.settle();
  const [popup] = h.calls;
  assert.equal(popup?.command, "overlay");
  assert.equal(popup.args?.kind, "popup");
  assert.deepEqual(h.clipboard, [], "opening the menu must not copy anything");

  const menu = await host({ ...h.state, creationProps: popup.args.props }, popup.args.mod);
  await menu.settle();
  const copy = clickable(menu.view.render(), "Copy reference");
  assert.ok(copy, "the row menu must offer Copy reference");
  await copy.click({}, menu.cx);
  await menu.settle();
  await h.settle();

  assert.deepEqual([...h.clipboard, ...menu.clipboard], ["Read Waystation observation obs-2"]);
  assert.equal(h.invocations.length, before, "copying from the list must not fetch detail or write the store");
  assert.deepEqual([...h.calls, ...menu.calls], [popup], "only the menu overlay may open");
});

test("The Creations section no longer contains an Observation action", async () => {
  const h = await observationHost();
  const spaces = await host({ ...h.state, creationProps: { part: "spaces",
    creationCli: "/opt/Waystation Tools/waystation", creationStore: "/tmp/store with spaces" } }, "waystation-creations");
  spaces.view.render();
  await spaces.tick();
  assert.equal(clickable(spaces.view.render(), "+ Observation"), null);
});

function findInput(node, label) {
  if (!node?.items) return null;
  if (node.input && node.label === label) return node.input;
  return node.items.map(child => findInput(child, label)).find(Boolean) ?? null;
}

async function observationDialog({ conflict = false, listFailsOnce = false, title = "A fallen branch",
  failedDetail = false, onCloseOverlay, beforeCreate } = {}) {
  const invocations = [];
  let row = { id: "obs-1", project: "orchard", name: title,
    status: "observation", revision: "opaque:before" };
  let created = null;
  let failList = listFailsOnce;
  let rejectPatch = conflict;
  const state = {
    liveCreations: true, agents: [], terminals: [], panes: [], spaces: [],
    machines: [{ name: null, layout: "ready" }],
    onCloseOverlay,
    creationProps: { observationDialog: true, creationCli: "/opt/Waystation Tools/waystation",
      creationStore: "/tmp/store with spaces", overlay: "observation-dialog" },
    exec: async (file, args, options) => {
      const argv = [...args];
      invocations.push({ file, args: argv, on: options?.on ?? null });
      const flag = name => argv[argv.indexOf(name) + 1];
      if (argv.includes("projects")) return json({ projects: ["orchard", "mill"] });
      if (argv.includes("list")) {
        if (failList) {
          failList = false;
          return { code: 1, stdout: "", stderr: "Temporary list failure" };
        }
        const unavailable = failedDetail ? { ...row, id: "obs-unavailable", name: "A missing note",
          revision: "opaque:missing" } : null;
        return json({ observations: [row, unavailable, created].filter(item => item?.status === "observation") });
      }
      if (argv.includes("get")) {
        if (failedDetail && flag("--id") === "obs-unavailable") {
          return { code: 1, stdout: "", stderr: "Observation temporarily unavailable" };
        }
        return json(row);
      }
      if (argv.includes("create")) {
        if (beforeCreate) await beforeCreate;
        created = { ...row, id: "obs-2", name: flag("--text"), revision: "opaque:created" };
        return json(created);
      }
      if (argv.includes("patch")) {
        if (rejectPatch) {
          rejectPatch = false;
          row = { ...row, name: "Changed elsewhere", revision: "opaque:remote" };
          return { code: 1, stdout: "", stderr: "Revision conflict: current revision opaque:remote" };
        }
        if (flag("--revision") !== row.revision) return { code: 1, stdout: "", stderr: "Revision conflict" };
        row = { ...row, name: argv.includes("--text") ? flag("--text") : row.name,
          status: argv.includes("--status") ? flag("--status") : row.status, revision: "opaque:after" };
        return json(row);
      }
      throw new Error(`Unexpected exec: ${file} ${argv.join(" ")}`);
    },
  };
  const h = await host(state, "waystation-creations");
  async function click(label) {
    const control = clickable(h.view.render(), label);
    assert.ok(control, `Expected ${label}: ${text(h.view.render())}`);
    await control.click({}, h.cx);
    await h.settle();
  }
  function input() {
    const result = findInput(h.view.render(), "Observation text");
    assert.ok(result, "retained input must have the Observation text accessibility label");
    return result;
  }
  h.view.render();
  await h.tick();
  await click("orchard");
  return { ...h, invocations, click, input };
}

function observationCommand(h, command) {
  const call = h.invocations.filter(entry => entry.args[0] === "observation" && entry.args.includes(command)).at(-1);
  assert.ok(call, `Expected observation ${command}`);
  assert.equal(call.file, "/opt/Waystation Tools/waystation");
  assert.equal(call.on, null);
  assert.ok(call.args.includes("/tmp/store with spaces"));
  assertSummary(call.args, command);
  return call.args;
}

function assertSummary(args, command) {
  const format = args.indexOf("--format");
  assert.ok(format > 0 && format < args.indexOf(command), `Expected summary prefix before ${command}`);
  assert.equal(args[format + 1], "summary");
}

function assertFlag(args, name, value) {
  const index = args.indexOf(name);
  assert.ok(index >= 0, `Expected ${name} in ${args.join(" ")}`);
  assert.equal(args[index + 1], value);
}

test("Observation capture sends literal text to the selected project without terminal effects", async () => {
  const h = await observationDialog();
  const draft = `  Maybe "retry" hides $error; $(literal) & [details]?  `;
  h.input().type(draft);
  await h.click("Save observation");
  const args = observationCommand(h, "create");
  assertFlag(args, "--project", "orchard");
  assertFlag(args, "--text", draft);
  assert.deepEqual(h.invocations.filter(call => call.file !== "/opt/Waystation Tools/waystation"), []);
  assert.deepEqual(h.invocations.filter(call => call.on !== null), []);
  assert.deepEqual(h.calls, [], "capture must not invoke terminal or agent commands");
});

test("Observation backdrop closes a clean dialog but preserves a draft and waits for an active save", async () => {
  const closed = [];
  let finishCreate;
  const beforeCreate = new Promise(resolve => { finishCreate = resolve; });
  const h = await observationDialog({ onCloseOverlay: id => closed.push(id), beforeCreate });
  const pressOutside = () => {
    const tree = h.view.render();
    assert.equal(typeof tree.outside, "function", "the dialog root must handle outside presses");
    tree.outside({ button: "left" }, h.cx);
  };
  const draft = "Keep this draft";
  h.input().type(draft);
  pressOutside();
  assert.deepEqual(closed, []);
  assert.equal(h.input().value(), draft);
  assert.match(text(h.view.render()), /Save or discard your changes before leaving/);
  assert.ok(h.invocations.every(call => !call.args.includes("create")), "dismissal must not save");

  clickable(h.view.render(), "Save observation").click({}, h.cx);
  observationCommand(h, "create");
  pressOutside();
  assert.deepEqual(closed, [], "stay open until the write outcome is known");
  finishCreate();
  await h.settle();
  assert.match(text(h.view.render()), /Observation saved/);
  pressOutside();
  assert.deepEqual(closed, ["observation-dialog"]);
});

test("Saved observation detail exposes its ID and copies only a reference", async () => {
  const h = await observationDialog();
  assert.equal(clickable(h.view.render(), "Copy reference"), null,
    "a new unsaved draft has no observation reference");
  await h.click("A fallen branch");
  assert.match(text(h.view.render()), /\bobs-1\b/, "saved detail visibly identifies the observation");
  const before = h.invocations.length;
  await h.click("Copy reference");
  assert.deepEqual(h.clipboard, ["Read Waystation observation obs-1"]);
  assert.equal(h.invocations.length, before, "copying must not read or write the store");
  assert.deepEqual(h.calls, [], "copying must not send, route, focus, or launch anything");
});

test("Observation sidebar rejects an in-flight overview invalidated by a modal save", async () => {
  let resolveOverview;
  const delayedOverview = new Promise(resolve => { resolveOverview = resolve; });
  const sharedState = {};
  const win = { platform: "linux", active: true, visible: true };
  const configuredLayout = structuredClone(layout);
  const authority = { creationCli: "/opt/Waystation Tools/waystation", creationStore: "/tmp/store with spaces" };
  find(configuredLayout, "spaces").content.props = { part: "spaces", ...authority };
  const stale = { id: "obs-1", project: "orchard", name: "Stale snapshot",
    status: "observation", revision: "opaque:old" };
  let saved;
  let overviewReads = 0;
  const invocations = [];
  const state = {
    liveCreations: true, agents: [], terminals: [], panes: [], spaces: [],
    machines: [{ name: null, layout: "ready" }], layout: configuredLayout,
    window: win, shared: sharedState,
    onSharedWrite: (key, value) => { sharedState[key] = value; },
    exec: (file, args, options) => {
      const argv = [...args];
      invocations.push({ file, args: argv, on: options?.on ?? null });
      if (argv.includes("overview")) {
        overviewReads++;
        return overviewReads === 1 ? delayedOverview : json({ observations: [saved], total: 1 });
      }
      if (argv.includes("projects")) return json({ projects: ["orchard"] });
      if (argv.includes("list")) return json({ observations: saved ? [saved] : [] });
      if (argv.includes("create")) {
        saved = { id: "obs-2", project: "orchard", name: argv[argv.indexOf("--text") + 1],
          status: "observation", revision: "opaque:new" };
        return json(saved);
      }
      throw new Error(`Unexpected exec: ${file} ${argv.join(" ")}`);
    },
  };
  const sidebar = await host({ ...state, creationProps: { part: "observation-sidebar" } }, "waystation-creations");
  sidebar.view.render();
  assert.equal(overviewReads, 1, "the initial snapshot is in flight");

  const dialog = await host({ ...state, creationProps: { observationDialog: true, ...authority } }, "waystation-creations");
  dialog.view.render();
  await dialog.tick();
  const project = clickable(dialog.view.render(), "orchard");
  assert.ok(project);
  await project.click({}, dialog.cx);
  await dialog.settle();
  const input = findInput(dialog.view.render(), "Observation text");
  assert.ok(input);
  input.type("Freshly saved note");
  const save = clickable(dialog.view.render(), "Save observation");
  assert.ok(save);
  await save.click({}, dialog.cx);
  await dialog.settle();
  assert.ok(saved, "the other view saved before the older snapshot completed");
  assert.ok(Object.keys(sharedState).length, "the successful save publishes an invalidation marker");

  resolveOverview(json({ observations: [stale], total: 1 }));
  await sidebar.settle();
  assert.ok(overviewReads >= 2, "the sidebar rereads after the in-flight snapshot becomes stale");
  const output = text(sidebar.view.render());
  assert.match(output, /Freshly saved note/);
  assert.doesNotMatch(output, /Stale snapshot/);
  assert.deepEqual(sidebar.calls, []);
  assert.deepEqual(dialog.calls, []);
  assert.ok(invocations.every(call => call.on === null));
});

test("Observation edit, promotion and closure use the loaded opaque revision", async t => {
  for (const [action, flag, value] of [
    ["Save observation", "--text", "Edited $literally"],
    ["Promote to issue", "--status", "open"],
    ["Close observation", "--status", "closed"],
  ]) {
    await t.test(action, async () => {
      const h = await observationDialog();
      await h.click("A fallen branch");
      if (flag === "--text") h.input().type(value);
      await h.click(action);
      const args = observationCommand(h, "patch");
      assertFlag(args, "--project", "orchard");
      assertFlag(args, "--id", "obs-1");
      assertFlag(args, "--revision", "opaque:before");
      assertFlag(args, flag, value);
      assert.ok(h.invocations.every(call => call.on === null));
      assert.deepEqual(h.calls, [], "editing and transitions must not invoke terminal or agent commands");
    });
  }
});

test("Observation revision conflict preserves the unsaved draft until the user reviews the latest", async () => {
  const h = await observationDialog({ conflict: true });
  await h.click("A fallen branch");
  const draft = "My unsaved draft $without overwrite";
  h.input().type(draft);
  await h.click("Save observation");
  const args = observationCommand(h, "patch");
  assertFlag(args, "--revision", "opaque:before");
  assert.equal(h.input().value(), draft);
  const patches = h.invocations.filter(call => call.args.includes("patch")).length;
  await h.click("Review latest");
  assert.ok(h.invocations.filter(call => call.args.includes("get")).length >= 2,
    "review must reread the current observation");
  assert.equal(h.invocations.filter(call => call.args.includes("patch")).length, patches,
    "review does not silently overwrite the latest observation");
});

test("A failed target detail load does not trap a clean observation draft", async () => {
  const h = await observationDialog({ failedDetail: true });
  await h.click("A fallen branch");
  assert.equal(h.input().value(), "A fallen branch", "the original detail begins clean");
  await h.click("A missing note");
  const reads = () => h.invocations.filter(call => call.args.includes("get"));
  assertFlag(reads().at(-1).args, "--id", "obs-unavailable");

  const original = clickable(h.view.render(), "A fallen branch");
  assert.ok(original && !original.isDisabled,
    "a failed load from a clean detail must leave the original row available without retry or discard");
  await original.click({}, h.cx);
  await h.settle();
  assertFlag(reads().at(-1).args, "--id", "obs-1");
  assert.equal(reads().filter(call => call.args.includes("obs-unavailable")).length, 1,
    "returning to the original row must not require a successful retry of the failed target");
  assert.equal(h.input().value(), "A fallen branch");
  assert.ok(!h.invocations.some(call => call.args.includes("create") || call.args.includes("patch")),
    "navigation after a failed read must not write an observation");
  assert.deepEqual(h.calls, [], "navigation must not invoke terminal or agent actions");
});

test("Observation capture remains available when the selected project's list fails", async () => {
  const h = await observationDialog({ listFailsOnce: true });
  const initial = text(h.view.render());
  assert.doesNotMatch(initial, /\bno observations\b|\bno notes\b/i,
    "a failed read must not claim that existing observations are absent");
  assert.equal(h.invocations.filter(call => call.args.includes("list")).length, 1);
  const draft = `Literal "$value" and $(not a shell)`;
  h.input().type(draft);
  await h.click("Save observation");
  const args = observationCommand(h, "create");
  assertFlag(args, "--project", "orchard");
  assertFlag(args, "--text", draft);
  let output = text(h.view.render());
  const retry = clickable(h.view.render(), "Retry");
  if (retry) {
    await retry.click({}, h.cx);
    await h.settle();
    output = text(h.view.render());
  }
  const lists = h.invocations.filter(call => call.args.includes("list"));
  for (const call of lists) assertSummary(call.args, "list");
  assert.ok(lists.length >= 2 || /\b(saved|created|captured)\b/i.test(output),
    "after a successful capture, retry the list or confirm the save");
  assert.doesNotMatch(output, /\bno observations\b|\bno notes\b/i,
    "existing observations must not be represented as an empty list");
  assert.deepEqual(h.calls, []);
});

test("Multiline core observation opens read-only and can be closed without rewriting text", async () => {
  const title = "First line\nSecond line";
  const h = await observationDialog({ title });
  await h.click("First line");
  const get = observationCommand(h, "get");
  assertFlag(get, "--id", "obs-1");
  assert.match(text(h.view.render()), /First line\s+Second line/,
    "detail must show the whole existing title");
  const save = clickable(h.view.render(), "Save observation");
  assert.ok(!save || save.isDisabled, "unsupported multiline text must not be offered as an editable save");
  await h.click("Close observation");
  const args = observationCommand(h, "patch");
  assertFlag(args, "--project", "orchard");
  assertFlag(args, "--id", "obs-1");
  assertFlag(args, "--revision", "opaque:before");
  assertFlag(args, "--status", "closed");
  assert.ok(!args.includes("--text"), "a status-only transition must preserve the original title");
  assert.deepEqual(h.calls, []);
});

async function creationsHost({
  cli = "waystation", checkouts = [], remote = [], known, resolveCheckout, linkCheckout, window, now, onMachineList, storage,
} = {}) {
  const invocations = [];
  const state = {
    liveCreations: true,
    creationProps: cli ? { creationCli: cli } : {},
    agents: [], terminals: [], panes: [],
    spaces: [nativeSpace("Ordinary shell", "/scratch")],
    machines: [{ name: null, layout: "ready" }, ...remote.map(({ name }) => ({ name, layout: "ready" }))],
    remote, window, now, storage,
    hc: args => {
      switch ([...args].filter(arg => arg !== "--json").join(" ")) {
        case "server status": return json({ core: { id: "linux-core", name: "workstation" } });
        case "machine ls": {
          onMachineList?.();
          return json({ machines: state.remote });
        }
        default: throw new Error(`Unexpected hc command: ${args.join(" ")}`);
      }
    },
    exec: (file, args, options) => {
      if (file === "git") return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
      invocations.push({ file, args: [...args], on: options?.on ?? null });
      if (file === cli && args[0] === "observation" && args.includes("overview")) {
        return json({ observations: [], total: 0 });
      }
      if (file !== cli || args[0] !== "creation") throw new Error(`Unexpected exec: ${file} ${args.join(" ")}`);
      if (args[1] === "list") return json({ checkouts: known?.() ?? checkouts });
      if (args[1] === "resolve" && resolveCheckout) return resolveCheckout(args[2], args[3]);
      if (args[1] === "link" && linkCheckout) return linkCheckout([...args]);
      throw new Error(`Unexpected creation command: ${args.join(" ")}`);
    },
  };
  const hostResult = await host(state, "waystation-creations");
  hostResult.view.render();
  await hostResult.tick();
  return {
    ...hostResult, state, invocations,
    async click(label, button = "left") {
      const row = actionableRows(hostResult.view.render(), label)[0];
      assert.ok(row, `Expected clickable ${label}: ${text(hostResult.view.render())}`);
      if (button === "right") {
        assert.ok(row.down.right, `${label} should expose the native Space menu`);
        await row.down.right({}, hostResult.cx);
      } else if (row.click) await row.click({}, hostResult.cx);
      else {
        await row.down.left({}, hostResult.cx);
        await row.up.left({}, hostResult.cx);
      }
      await hostResult.settle();
    },
  };
}

test("Creations without creationCli still shows native Spaces and does not call the CLI", async () => {
  const { view, invocations } = await creationsHost({ cli: null });
  const tree = view.render();
  assert.match(text(tree), /Ordinary shell/);
  assert.ok(clickable(tree, "New creation"));
  assert.ok(!clickable(tree, "Link current Space"));
  assert.deepEqual(invocations, []);
});

async function visit(h, turns = 5) {
  for (let turn = 0; turn < turns; turn++) {
    h.view.render();
    await h.tick(1_000);
  }
  return h.view.render();
}

const wickIssue = "orchard-1";
const wickUnresolved = "orchard-missing";
const wickOpening = "Inspect the grafts before the next harvest.";
const wickEnding = "Finally, record what the grafts need next season.";
const wickProse = "Compare the two grain samples before making any changes.";
const wickProseEnding = "Finally, keep the comparison for the next milling session.";
const wickIssueDetail = {
  id: wickIssue, name: "Check the young branches", priority: "P2", blocked: true, status: "closed",
  description: "Inspect the graft points with the orchard crew.", notes: "Keep the old reading for comparison.",
};
const unmappedWick = {
  project: "nursery",
  opening: "Check the starter trays before moving the seedlings.",
  issue: {
    id: "nursery-1", name: "Count the healthy seedlings", priority: "P3", blocked: false, status: "open",
    description: "Count the seedlings that survived the cold night.", notes: "",
  },
};

async function wickHost({ configured = true, includeUnmappedProject = false } = {}) {
  const configuredLayout = structuredClone(layout);
  const spaces = find(configuredLayout, "spaces");
  const cli = "/opt/Waystation Tools/waystation";
  const store = "/tmp/store with spaces";
  const socket = "/tmp/waystation fixture.sock";
  spaces.content.props = { ...spaces.content.props, creationCli: cli, creationStore: store };
  if (configured) spaces.content.props.wickSocket = socket;
  const observations = find(configuredLayout, "observations");
  assert.ok(observations, "the sidebar includes Observations");
  const section = find(configuredLayout, "wick");
  assert.equal(section?.content?.mod, "waystation-creations", "What's next? must be a Creations section");
  assert.notEqual(section.content.props?.part, observations.content.props.part,
    "What's next? is independent from the Observations section");
  // Configured scenarios start with a previously expanded section.
  if (configured && section.size.px <= section.min) section.size.px = section.min + 100;

  const checkouts = [repo, ...["mill", "press"].map(project => ({
    ...repo, project, folder: `/checkout/${project}`,
  }))];
  const registered = checkouts.map(row => row.project);
  const answers = new Map([
    [repo.project, {
      text: [wickOpening, `Start with ${wickIssue}. The old reference ${wickUnresolved} is not needed.`,
        ...Array.from({ length: 24 }, (_, i) => `Inspection point ${i + 1}: Check the young branches for signs of damage.`),
        wickEnding].join("\n\n"),
      issueIds: [wickIssue],
    }],
    ["mill", {
      text: [wickProse, ...Array(24).fill("Set aside a sample and compare its color and texture."),
        wickProseEnding].join("\n\n"),
      issueIds: [],
    }],
  ]);
  const issueDetails = new Map([[repo.project, wickIssueDetail]]);
  if (includeUnmappedProject) {
    const { project, opening, issue } = unmappedWick;
    registered.push(project);
    answers.set(project, { text: `${opening}\n\nStart with ${issue.id}.`, issueIds: [issue.id] });
    issueDetails.set(project, issue);
  }
  const invocations = [];
  const state = {
    liveCreations: true, layout: configuredLayout, creationProps: section.content.props,
    agents: [], terminals: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    hc: args => {
      const command = [...args].filter(arg => arg !== "--json").join(" ");
      if (command === "server status") return json({ core: { id: repo.systemId, name: "workstation" } });
      if (command === "machine ls") return json({ machines: [] });
      throw new Error(`Unexpected hc command: ${command}`);
    },
    exec(file, args, options) {
      const argv = [...args];
      const call = { file, argv, on: options?.on ?? null };
      invocations.push(call);
      if (file === cli && call.on === null) {
        if (argv[0] === "creation") {
          assert.deepEqual(argv, ["creation", "--store", store, "list"]);
          call.read = "inventory";
          return json({ checkouts });
        }
        if (argv[0] === "observation") {
          assert.deepEqual(argv, ["observation", "--store", store, "--format", "summary", "projects"]);
          call.read = "inventory";
          return json({ projects: [...registered].sort() });
        }
        if (argv[0] === "service" && argv[1] === "wick") {
          const operation = argv[2];
          const project = argv[argv.indexOf("--project") + 1];
          assert.ok(registered.includes(project), "Wick reads use registered project scope");
          assertFlag(argv, "--service-socket", socket);
          if (operation === "latest") {
            assert.equal(argv.length, 7, "latest takes only project and socket options");
            call.read = "latest";
            const answer = answers.get(project) ?? null;
            return json({ project, answer, status: answer ? "ready" : "pending" });
          }
          if (operation === "issue") {
            assert.equal(argv.length, 9, "issue takes only project, socket and ID options");
            const issue = issueDetails.get(project);
            assert.ok(issue, "details are only available for approved issues in scope");
            assertFlag(argv, "--id", issue.id);
            call.read = "issue";
            return json(issue);
          }
        }
      }
      throw new Error(`Unexpected exec: ${file} ${argv.join(" ")}`);
    },
  };
  const sidebar = await host(state, section.content.mod);
  const first = await visit(sidebar);
  const heading = tree => actionableRows(tree, "What's next?")[0] ?? actionableRows(tree, "What’s next?")[0];
  assert.ok(heading(first), "What's next? has its own collapsible heading");
  if (configured && !text(first).includes(wickOpening) && !text(first).includes(wickProse)) {
    await clickRow(sidebar, heading(first));
    await visit(sidebar);
  }
  return { sidebar, state, heading, invocations, section, answers };
}

async function clickRow(h, row) {
  if (row.click) await row.click({}, h.cx);
  else {
    await row.down.left({}, h.cx);
    await row.up.left({}, h.cx);
  }
  await h.settle();
}

async function openWickAnswer({ sidebar, state }, preview) {
  const row = actionableRows(sidebar.view.render(), preview)[0];
  assert.ok(row, `expected an actionable preview for ${preview}`);
  const before = sidebar.calls.length;
  await clickRow(sidebar, row);
  const overlay = sidebar.calls.slice(before).find(call => call.command === "overlay");
  assert.equal(overlay?.args.kind, "dialog", "the preview opens an answer detail dialog");
  const detail = await host({ ...state, creationProps: overlay.args.props }, overlay.args.mod);
  return { detail, tree: await visit(detail) };
}

function assertWickReadsOnly(h, { resizes = [], details = [] } = {}) {
  assert.deepEqual(h.invocations.filter(call => !call.read), [],
    "viewing recommendations may only read inventory, persisted answers and approved issue details");
  const resizeCalls = h.sidebar.calls.filter(call => call.command === "layout.resize");
  assert.deepEqual(resizeCalls.map(({ args }) => ({ ...args })),
    resizes.map(px => ({ id: h.section.id, px })), "only folding this section may resize the native layout");
  assert.deepEqual(h.sidebar.calls.filter(call => !["overlay", "layout.resize"].includes(call.command)), [],
    "viewing recommendations must not launch an agent or run terminal actions");
  for (const view of details) {
    assert.deepEqual(view.calls.filter(call => call.command !== "overlay"), [],
      "viewing recommendation details must not launch an agent or run terminal actions");
  }
}

test("What's next? below Observations collapses and restores its project previews", async () => {
  const h = await wickHost();
  const { sidebar, heading, invocations, section, answers } = h;
  function assertPreviews(tree, orchardOpening = wickOpening) {
    for (const [project, opening] of [[repo.project, orchardOpening], ["mill", wickProse]]) {
      const rows = actionableRows(tree, opening);
      assert.equal(rows.length, 1, `${project} has one actionable preview`);
      assert.match(`${text(rows[0])} ${rows[0].label ?? ""}`, new RegExp(`\\b${project}\\b`),
        "the preview identifies its project");
    }
    assert.doesNotMatch(text(tree), /\bpress\b/, "projects without an answer do not get a preview");
    assert.ok(!text(tree).includes(wickEnding), "the preview does not render the full long answer");
  }
  const expandedHeight = section.size.px;
  const expanded = sidebar.view.render();
  assertPreviews(expanded);
  await clickRow(sidebar, heading(expanded));
  section.size.px = section.min;
  const collapsed = sidebar.view.render();
  assert.ok(heading(collapsed), "the heading remains actionable when collapsed");
  assert.ok(!text(collapsed).includes(wickOpening) && !text(collapsed).includes(wickProse),
    "collapsing the section hides both previews");
  const fresh = "Review the nursery inventory before ordering more grafts.";
  answers.set(repo.project, { text: fresh, issueIds: [] });
  await clickRow(sidebar, heading(collapsed));
  section.size.px = expandedHeight;
  await sidebar.tick(0);
  const reopened = sidebar.view.render();
  assert.ok(text(reopened).includes(fresh), "reopening reads the newly saved answer before the next poll");
  assert.ok(!text(reopened).includes(wickOpening), "the old cached preview does not survive reopening");
  assertPreviews(reopened, fresh);
  assert.ok(invocations.some(call => call.read === "inventory"), "previews use the local project inventory");
  assertWickReadsOnly(h, { resizes: [section.min, expandedHeight] });
});

test("What's next? keeps its fold control and preview navigation on the sidebar rail", async () => {
  const h = await wickHost();
  const { sidebar, state, heading, section } = h;
  const rail = find(state.layout, "sidebar");
  rail.size.px = rail.min;

  const expandedHeight = section.size.px;
  const collapse = heading(sidebar.view.render());
  assert.ok(collapse?.tabStop && !collapse.isDisabled, "the rail fold control is keyboard reachable");
  await clickRow(sidebar, collapse);
  section.size.px = section.min;
  const folded = sidebar.view.render();
  assert.equal(actionableRows(folded, wickOpening).length, 0, "folding hides the rail preview");

  const expand = heading(folded);
  assert.ok(expand?.tabStop && !expand.isDisabled, "the rail can reopen the section");
  await clickRow(sidebar, expand);
  section.size.px = expandedHeight;
  await sidebar.settle();
  const preview = actionableRows(sidebar.view.render(), wickOpening)[0];
  assert.ok(preview?.tabStop && !preview.isDisabled, "the reopened rail preview is keyboard reachable");
  await clickRow(sidebar, preview);
  const opened = sidebar.calls.at(-1);
  assert.equal(opened?.command, "overlay");
  assert.equal(opened.args.kind, "dialog");
  assert.equal(opened.args.props?.project, repo.project);
  assertWickReadsOnly(h, { resizes: [section.min, expandedHeight] });
});

test("Observations and What's next? restore resized heights across folded remounts per layout", async () => {
  const observations = await observationHost();
  const wick = await wickHost();
  const sections = [
    { id: "observations", state: observations.state, heights: [221, 263] },
    { id: "wick", state: wick.state, heights: [239, 281] },
  ];
  const profiles = [
    { name: "waystation", divider: false },
    { name: "another-profile", divider: true },
  ];
  const shared = {};
  const storage = new Map();
  const mount = async (state, name, layout, id) => {
    shared.layout = name;
    const mounted = { ...state, layout, shared, storage, onSharedWrite: (key, value) => { shared[key] = value; } };
    return { ...await host(mounted, find(layout, id).content.mod), mounted };
  };
  const nativeResize = (h, id, height) => {
    const snapshot = structuredClone(h.mounted.layout);
    find(snapshot, id).size.px = height;
    h.mounted.layout = snapshot;
    return visit(h, 1);
  };
  const toggle = (tree, verb) => elements(tree, node => node.click && node.label?.startsWith(`${verb} `))[0];
  const resizeCalls = h => h.calls.filter(call => call.command === "layout.resize")
    .map(({ args }) => [args.id, args.px]);
  const folded = [];

  for (const [index, { name, divider }] of profiles.entries()) {
    for (const { id, state, heights } of sections) {
      const section = find(state.layout, id);
      const first = await mount(state, name, state.layout, id);
      await visit(first, 1);
      const height = heights[index];
      const resized = await nativeResize(first, id, height);
      if (!divider) {
        const collapse = toggle(resized, "Collapse");
        assert.ok(collapse, `${id}: the user-resized section can be folded`);
        await clickRow(first, collapse);
      }
      // Native divider dragging updates layout directly without clicking the heading.
      await nativeResize(first, id, section.min);
      assert.deepEqual(resizeCalls(first), divider ? [] : [[id, section.min]], `${id}: ${name} fold path`);
      first.view.close?.();
      folded.push({ id, state, name, snapshot: first.mounted.layout, height });
    }
  }

  for (const { id, state, name, snapshot, height } of folded) {
    const remounted = await mount(state, name, structuredClone(snapshot), id);
    const expand = toggle(await visit(remounted, 1), "Expand");
    assert.ok(expand?.tabStop && !expand.isDisabled, `${id}: ${name} remount keeps the section folded and usable`);
    await clickRow(remounted, expand);
    assert.deepEqual(resizeCalls(remounted), [[id, height]], `${id}: ${name} restores its user-resized height`);
  }
});

test("both panels remember a native resize and divider collapse before the next timer poll", async t => {
  const observations = await observationHost();
  const wick = await wickHost();
  for (const [id, h, state] of [["observations", observations, observations.state], ["wick", wick.sidebar, wick.state]]) {
    await t.test(id, async () => {
      const resized = structuredClone(state.layout);
      find(resized, id).size.px = 221;
      state.layout = resized;
      h.view.render();

      // Deliver both native layout snapshots without advancing the mock clock.
      const folded = structuredClone(resized);
      const panel = find(folded, id);
      panel.size.px = panel.min;
      state.layout = folded;
      const expand = elements(h.view.render(), node => node.click && node.label?.startsWith("Expand "))[0];
      assert.ok(expand?.tabStop && !expand.isDisabled, "the divider collapse leaves the heading usable");
      const before = h.calls.length;
      await clickRow(h, expand);
      assert.deepEqual(h.calls.slice(before).map(({ command, args }) => [command, args?.id, args?.px]),
        [["layout.resize", id, 221]], "reopening restores the resize observed before the collapse");
    });
  }
});

test("near-closed divider releases snap to header height once and keep the usable height", async t => {
  const observations = await observationHost();
  const wick = await wickHost();
  for (const [id, h, state, sliver, preview] of [
    ["observations", observations, observations.state, 60, observations.issue.name],
    ["wick", wick.sidebar, wick.state, 67, wickOpening],
  ]) {
    await t.test(id, async () => {
      const nativeHeight = px => {
        const snapshot = structuredClone(state.layout);
        find(snapshot, id).size.px = px;
        state.layout = snapshot;
      };
      const resizes = () => h.calls.filter(call => call.command === "layout.resize")
        .map(({ args }) => [args.id, args.px]);
      nativeHeight(221);
      assert.ok(clickable(await visit(h, 1), preview), "the prior usable height displays the preview");

      nativeHeight(sliver);
      assert.equal(clickable(await visit(h, 2), preview), null, "the divider release hides the preview");
      assert.deepEqual(resizes(), [[id, 32]], "polls must request just one snap before native applies it");

      nativeHeight(32);
      h.view.render();
      nativeHeight(sliver);
      await visit(h, 2);
      assert.deepEqual(resizes(), [[id, 32], [id, 32]],
        "a second identical release after a rendered commit snaps once, even before the next poll");

      nativeHeight(32);
      const folded = await visit(h, 1);
      assert.deepEqual(resizes(), [[id, 32], [id, 32]], "a settled header height needs no more writes");
      const expand = elements(folded, node => node.click && node.label?.startsWith("Expand "))[0];
      assert.ok(expand, "the snapped panel remains expandable");
      await clickRow(h, expand);
      assert.deepEqual(resizes(), [[id, 32], [id, 32], [id, 221]], "the slivers do not overwrite the prior usable height");
    });
  }
});

test("What's next? reopens to a usable height when a custom minimum makes the default too short", async () => {
  const wick = await wickHost();
  const custom = structuredClone(wick.state.layout);
  const panel = find(custom, "wick");
  panel.min = panel.size.px = 100;
  panel.max = 160;
  // Mount directly into the folded layout, with no remembered expanded height.
  const h = await host({ ...wick.state, layout: custom, storage: new Map() }, panel.content.mod);
  const expand = wick.heading(await visit(h, 1));
  assert.ok(expand?.tabStop && !expand.isDisabled && expand.label.startsWith("Expand "));
  await clickRow(h, expand);
  const resize = h.calls.find(call => call.command === "layout.resize");
  assert.equal(resize?.args?.id, panel.id);
  const height = resize.args.px;
  assert.ok(height >= 146 && height <= panel.max, `expected a usable Wick height, got ${height}`);

  panel.size.px = height;
  const preview = actionableRows(h.view.render(), wickOpening)[0];
  assert.ok(preview?.tabStop && !preview.isDisabled, "the reopened panel displays a usable preview");
});

test("What's next? opens and folds inside a tight custom height range when a preview fits", async () => {
  const wick = await wickHost();
  const custom = structuredClone(wick.state.layout);
  const panel = find(custom, "wick");
  panel.min = panel.size.px = 100;
  panel.max = 120;
  const h = await host({ ...wick.state, layout: custom, storage: new Map() }, panel.content.mod);
  const folded = await visit(h, 1);
  assert.equal(clickable(folded, wickOpening), null, "the native minimum starts folded");
  const expand = wick.heading(folded);
  assert.ok(expand?.tabStop && !expand.isDisabled && expand.label.startsWith("Expand "));
  await clickRow(h, expand);
  const opened = h.calls.at(-1);
  assert.equal(opened?.command, "layout.resize");
  assert.equal(opened.args.id, panel.id);
  const height = opened.args.px;
  assert.ok(height > panel.min && height <= panel.max, `expected a usable Wick height, got ${height}`);

  panel.size.px = height;
  const expanded = h.view.render();
  const preview = clickable(expanded, wickOpening);
  assert.ok(preview?.tabStop && !preview.isDisabled, "there is room for a usable preview");
  const collapse = wick.heading(expanded);
  assert.ok(collapse?.label.startsWith("Collapse "), "the reopened heading offers to fold");
  await clickRow(h, collapse);
  const closed = h.calls.at(-1);
  assert.deepEqual([closed?.command, closed?.args?.id, closed?.args?.px], ["layout.resize", panel.id, panel.min]);
  panel.size.px = panel.min;
  assert.equal(clickable(h.view.render(), wickOpening), null, "folding hides the preview again");
});

test("What's next? uses only the header footprint by default without a configured socket", async () => {
  const h = await wickHost({ configured: false });
  assert.ok(h.heading(h.sidebar.view.render()), "the unconfigured layout retains the section heading");
  assert.equal(h.section.size.px, h.section.min, "the unconfigured layout reserves only the collapsed header height");
  assert.deepEqual(h.invocations, [], "an unconfigured section does not read local authority");
  assertWickReadsOnly(h);
});

test("What's next? opens a scrollable full answer, including plain prose without issue links", async () => {
  const h = await wickHost();
  const linked = await openWickAnswer(h, wickOpening);
  const answer = elements(linked.tree, node => node.hasScrollbar === true)
    .find(node => text(node).includes(wickOpening) && text(node).includes(wickEnding));
  assert.ok(answer, "the scrollable answer shows the opening and end of the long recommendation");
  const link = actionableRows(answer, wickIssue)[0];
  assert.ok(link, "the resolved issue reference is actionable");
  assert.ok(text(answer).includes(wickUnresolved), "unresolved issue references remain visible");
  assert.equal(actionableRows(answer, wickUnresolved).length, 0, "unresolved references are not links");
  assert.ok(!h.invocations.some(call => call.read === "issue"), "showing the answer does not fetch issue detail");
  await clickRow(linked.detail, link);
  const issueTree = linked.detail.view.render();
  assert.ok(text(issueTree).includes(wickIssueDetail.description), "the link opens real scoped issue details");
  assert.match(text(issueTree), /\bclosed\b/i, "a closed issue stays closed in detail");
  assert.equal(h.invocations.filter(call => call.read === "issue").length, 1);
  const back = actionableRows(issueTree, "Back to recommendation")[0];
  assert.ok(back, "issue detail can return to the recommendation");
  await clickRow(linked.detail, back);
  assert.ok(text(linked.detail.view.render()).includes(wickEnding), "returning shows the original full answer");

  const prose = await openWickAnswer(h, wickProse);
  const proseBody = elements(prose.tree, node => node.hasScrollbar === true)
    .find(node => text(node).includes(wickProse) && text(node).includes(wickProseEnding));
  assert.ok(proseBody, "long no-ID prose appears in the full detail's scroll area");
  // The description host can verify the affordance and focus request, not native focus arbitration or scrolling.
  assert.ok(elements(prose.tree, node => node.tabStop === true || (node.focusHandle && node.keyDown))
    .some(node => elements(node, child => child === proseBody).length),
    "long no-ID prose has a keyboard-focusable scroll region");
  assert.equal(proseBody.focusHandle?.is_focused(), true,
    "opening the answer dialog requests initial focus on the scroll region without a click");
  assert.equal(actionableRows(prose.tree, "Open issue").length, 0, "no-ID prose is not an issue link");
  assertWickReadsOnly(h, { details: [linked.detail, prose.detail] });
});

test("What's next? copies only the reference for each linked issue", async () => {
  const h = await wickHost();
  // Moved issues retain their original slug, which need not match the recommendation project.
  const movedIssue = "nursery-4.2";
  const ids = [wickIssue, movedIssue];
  const fixture = h.answers.get(repo.project);
  fixture.issueIds = ids;
  fixture.text += `\n\nAlso consider ${movedIssue}.`;

  const { detail, tree } = await openWickAnswer(h, wickOpening);
  const copies = elements(tree, node => node.click && text(node).trim() === "Copy reference");
  assert.equal(copies.length, ids.length, "each linked issue, and only linked issues, has a copy button");
  assert.deepEqual(detail.clipboard, [], "opening the recommendation does not copy anything");
  const before = {
    invocations: h.invocations.length,
    sidebarCalls: h.sidebar.calls.length,
    detailCalls: detail.calls.length,
  };
  for (const [index, id] of ids.entries()) {
    const rendered = detail.view.render();
    const link = elements(rendered, node => node.click && node.label === `Open issue ${id}`)[0];
    assert.ok(link, `the link still offers to open ${id}`);
    const pair = elements(rendered, node => node.items.includes(link))[0];
    const copy = pair?.items.find(node => node?.click && text(node).trim() === "Copy reference");
    assert.ok(copy?.tabStop && !copy.isDisabled, `${id} has a separate, keyboard-reachable copy button`);
    await clickRow(detail, copy);
    assert.deepEqual(detail.clipboard, ids.slice(0, index + 1).map(ref => `Read Waystation issue ${ref}`));
    assert.ok(text(detail.view.render()).includes(wickEnding), "copying leaves the recommendation open");
  }
  assert.deepEqual(h.invocations.slice(before.invocations), [], "copying neither reads issue details nor reruns Wick");
  assert.deepEqual(h.sidebar.calls.slice(before.sidebarCalls), [], "copying does not send to an agent");
  assert.deepEqual(detail.calls.slice(before.detailCalls), [], "copying does not run a Herdr command");
});

test("What's next? exposes the reason as selectable text, separate from issue actions", async () => {
  const h = await wickHost();
  for (const [opening, ending] of [[wickOpening, wickEnding], [wickProse, wickProseEnding]]) {
    const { detail, tree } = await openWickAnswer(h, opening);
    const reason = elements(tree, node => node.isSelectable === true)
      .find(node => text(node).includes(opening) && text(node).includes(ending));
    // The description host checks the native selection affordance, not native drag or Copy handling.
    assert.ok(reason, "the whole reason supports a native text selection, including across paragraphs");
    assert.equal(actionableRows(reason, "Open issue").length, 0, "issue links are outside the reason selection");
    assert.equal(actionableRows(reason, "Copy reference").length, 0, "copy buttons are outside the reason selection");
    assert.equal(actionableRows(tree, opening).length, 0, "selecting the reason is not an issue action");
    assert.deepEqual(detail.clipboard, [], "displaying selectable text does not copy it");
  }
});

test("What's next? presents a registered project without a Creations checkout mapping", async () => {
  const h = await wickHost({ includeUnmappedProject: true });
  assert.ok(actionableRows(h.sidebar.view.render(), unmappedWick.opening).length,
    "registered projects with saved answers have a preview even without a Creations checkout mapping");
  assert.ok(h.invocations.some(call => call.read === "inventory" && call.argv[0] === "observation"),
    "the unmapped project comes from the registered-project list");
  assert.ok(h.invocations.some(({ read, argv }) => read === "latest" &&
    argv[argv.indexOf("--project") + 1] === unmappedWick.project),
    "the unmapped project uses the same scoped latest read");
  const { detail, tree } = await openWickAnswer(h, unmappedWick.opening);
  const link = actionableRows(tree, unmappedWick.issue.id)[0];
  assert.ok(link, "the unmapped project's approved issue is actionable in the full answer");
  assert.ok(!h.invocations.some(call => call.read === "issue"), "issue detail is not fetched before opening the link");
  await clickRow(detail, link);
  assert.ok(text(detail.view.render()).includes(unmappedWick.issue.description),
    "the link reads detail in the unmapped project's own scope");
  const issueReads = h.invocations.filter(call => call.read === "issue");
  assert.equal(issueReads.length, 1);
  assertFlag(issueReads[0].argv, "--project", unmappedWick.project);
  assertWickReadsOnly(h, { details: [detail] });
});

test("What's next? drops cached local previews when a distinct remote authority is configured", async () => {
  const h = await wickHost();
  assert.ok(text(h.sidebar.view.render()).includes(wickOpening), "the local authority supplies the opening preview");
  const before = h.invocations.length;
  find(h.state.layout, "spaces").content.props.observationService = windowsObservationService;
  assert.ok(!text(h.sidebar.view.render()).includes(wickOpening), "old authority data is hidden immediately");
  assert.ok(!text(await visit(h.sidebar)).includes(wickProse), "no local previews return after polling");
  assert.equal(h.invocations.length, before, "an explicit remote authority does not fall back to local Wick reads");
  assertWickReadsOnly(h);
});

test("Creations section headings independently collapse and restore rows in one scroll area", async () => {
  const h = await creationsHost({ checkouts: [repo] });
  await visit(h);

  function sharedList() {
    const lists = elements(h.view.render(), node => node.hasScrollbar === true);
    assert.equal(lists.length, 1, "both sections use the same scroll area");
    return lists[0];
  }
  function heading(list, label) {
    return elements(list, node => text(node).trim() === label && node.click)[0];
  }
  function assertSections(open, closed) {
    const list = sharedList();
    assert.equal(text(list).includes("Ordinary shell"), open, "open row visibility");
    assert.equal(Boolean(clickable(list, repo.project)), closed, "closed row visibility");
    return ["Open", "Closed"].map((label, index) => {
      const control = heading(list, label);
      assert.ok(control, `${label} heading remains visible and clickable`);
      const direction = [open, closed][index] ? "down" : "right";
      assert.ok(elements(control, node => typeof node.svgPath === "string" &&
        node.svgPath.endsWith(`chevron-${direction}.svg`)).length, `${label} has a ${direction} chevron`);
      return control;
    });
  }

  let [open, closed] = assertSections(true, true);
  await open.click({}, h.cx);
  [, closed] = assertSections(false, true);
  await closed.click({}, h.cx);
  [open] = assertSections(false, false);
  await open.click({}, h.cx);
  [, closed] = assertSections(true, false);
  await closed.click({}, h.cx);
  [open] = assertSections(true, true);

  await open.click({}, h.cx);
  [, closed] = assertSections(false, true);
  await closed.click({}, h.cx);
  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  h.state.layout = rail;
  const list = sharedList();
  assert.ok(!heading(list, "Open") && !heading(list, "Closed"), "the rail has no section headings");
  assert.ok(elements(list, node => node.tip === "Ordinary shell" && node.click).length,
    "the rail keeps the open creation clickable");
  assert.ok(clickable(list, repo.project), "the rail keeps the closed creation clickable");
});

async function observationWithFocusedCheckout({ checkouts, inspection }) {
  const unavailable = { code: 1, stdout: "", stderr: "Checkout inspection failed" };
  const replacement = { ...repo, project: "mill" };
  const h = await creationsHost({
    checkouts,
    // Creation CLI link inspects root and origin against the registry; resolve
    // additionally checks that they still agree with the saved mapping.
    linkCheckout: () => inspection === "unavailable" ? unavailable
      : json(inspection === "replacement" ? replacement : repo),
    resolveCheckout: () => inspection === "verified" ? json({ ...repo, machine: null })
      : { code: 1, stdout: "", stderr: "Checkout root or origin changed; relink the checkout" },
    // Native Space git decoration is independent of the authority-local CLI's
    // inspection. Keep it unavailable here: the description host has no
    // filesystem watcher, and a successful decoration probe would start one.
  });
  const pane = { tab: "tab-focus", pane: "pane-focus", terminal: "t1", cwd: repo.folder, focused: true };
  h.state.spaces.push(nativeSpace("focused-shell", repo.folder, null, {
    name: "Focused shell", active: true, tabs: [{ id: pane.tab }],
  }));
  h.state.panes = [pane];
  h.state.focused = { ...pane, space: "focused-shell" };
  const configuredLayout = structuredClone(layout);
  find(configuredLayout, "spaces").content.props = { ...h.state.creationProps, part: "spaces" };
  const sidebar = await host({ ...h.state, layout: configuredLayout,
    creationProps: { part: "observation-sidebar" } }, "waystation-creations");
  await visit(sidebar, 6);
  const add = clickable(sidebar.view.render(), "+ Observation");
  assert.ok(add, "the Observation sidebar offers capture");
  await add.click({}, sidebar.cx);
  await sidebar.settle();
  const overlay = sidebar.calls.find(call => call.command === "overlay");
  assert.equal(overlay?.args?.kind, "dialog");
  return { h: sidebar, defaultProject: overlay.args.props?.defaultProject };
}

test("Observation never defaults a saved root without current checkout identity proof", async t => {
  for (const checkouts of [[repo], [repo, { ...repo, project: "mill" }]]) {
    await t.test(checkouts.length === 1 ? "one saved mapping" : "multiple saved mappings for the same root", async () => {
      const { h, defaultProject } = await observationWithFocusedCheckout({ checkouts, inspection: "unavailable" });
      assert.equal(defaultProject, undefined,
        "a ready route and exact saved root are not proof of the current repository origin");
      assert.ok(!h.calls.some(call => call.command !== "overlay"));
    });
  }
});

test("Observation defaults the currently verified focused checkout", async () => {
  const { defaultProject } = await observationWithFocusedCheckout({ checkouts: [repo], inspection: "verified" });
  assert.equal(defaultProject, repo.project, "the inspector-verified current checkout may be selected");
});

test("Observation does not default a stale project after the checkout origin changes", async () => {
  const { h, defaultProject } = await observationWithFocusedCheckout({ checkouts: [repo], inspection: "replacement" });
  assert.ok(defaultProject === undefined || defaultProject === "mill",
    `expected an explicit project choice or the newly verified project, not ${defaultProject}`);
  assert.ok(!h.calls.some(call => call.command !== "overlay"));
});

test("Creations remembers a stable focused checkout automatically via the authority-local CLI", async () => {
  const cli = "/opt/Waystation Tools/waystation";
  const alias = "windows-renamed";
  let checkouts = [];
  let callsAtResolve;
  const h = await creationsHost({
    cli, remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    known: () => checkouts,
    linkCheckout: () => { checkouts = [windowsRepo]; return json(windowsRepo); },
    resolveCheckout: async () => {
      await Promise.resolve();
      callsAtResolve = h.calls.length;
      return json({ ...windowsRepo, machine: alias });
    },
  });
  const cwd = `${windowsRepo.folder}\\docs`;
  h.state.spaces.push(nativeSpace("Windows Shell", "C:\\Unrelated", alias, {
    name: windowsRepo.project, active: true, tabs: [{ id: "tab-remote" }],
  }));
  h.state.panes = [
    { tab: "tab-remote", pane: "first", terminal: `${alias}/t1`, cwd: "C:\\Wrong", focused: false },
    { tab: "tab-remote", pane: "focused", terminal: `${alias}/t2`, cwd, focused: true },
  ];
  assert.match(text(await visit(h)), /Ordinary shell/);
  assert.ok(!h.invocations.some(call => call.args[1] === "link"), "do not infer a cwd from the Space or another pane");

  h.state.focused = { space: "Windows Shell", tab: "tab-remote", pane: "focused", terminal: `${alias}/t2`, cwd };
  const tree = await visit(h);
  assert.deepEqual(h.invocations.filter(call => call.args[1] === "link"), [{
    file: cli,
    args: ["creation", "link", "--folder", cwd, "--machine", alias, "--system-id", windowsRepo.systemId],
    on: null,
  }]);
  assert.doesNotMatch(text(tree), /Link current Space|Linked projects/);
  assert.equal(actionableRows(tree, repo.project).length, 1, "the visited Space must not be duplicated");
  assert.deepEqual(h.calls, [], "remembering a checkout should not open or select any Space");
  await h.click(repo.project);
  assert.deepEqual(h.invocations.at(-1), {
    file: cli,
    args: ["creation", "resolve", windowsRepo.project, windowsRepo.systemId],
    on: null,
  });
  assert.equal(callsAtResolve, 0, "selection must wait for the verified remote checkout");
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "Windows Shell"]]);
});

test("Creations opens a dormant target by permanent ID on its verified machine and exact root", async () => {
  const alias = "windows-renamed";
  const h = await creationsHost({
    checkouts: [windowsRepo],
    remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    resolveCheckout: (project, systemId) => json({ ...windowsRepo, project, systemId, machine: alias }),
  });
  h.state.spaces.push(
    nativeSpace("Same folder on wrong machine", windowsRepo.folder),
    nativeSpace("Nested Space", `${windowsRepo.folder}\\docs`, alias),
  );
  await h.click(repo.project);
  assert.deepEqual(h.invocations.at(-1), {
    file: "waystation", args: ["creation", "resolve", repo.project, windowsRepo.systemId], on: null,
  });
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.machine, args?.folder]),
    [["space.new", alias, windowsRepo.folder]]);
});

test("Creations does not open a dormant checkout if verification fails or the core changed", async () => {
  let resolution = json({ ...repo, machine: null });
  const h = await creationsHost({
    checkouts: [repo],
    resolveCheckout: () => resolution,
  });
  resolution = { code: 1, stdout: "", stderr: "Checkout no longer exists." };
  await h.click(repo.project);
  assert.deepEqual(h.calls, [], "resolve must succeed before reopening a dormant row");

  resolution = json({ ...repo, systemId: "replacement-core", machine: null });
  await h.click(repo.project);
  assert.deepEqual(h.calls, [], "the current core must match the linked permanent ID");
  assert.deepEqual(h.invocations.filter(call => call.args[1] === "resolve").map(call => call.args),
    Array.from({ length: 2 }, () => ["creation", "resolve", repo.project, repo.systemId]));
});

test("Creations uses one native row while live and one reopen row when all Spaces close", async () => {
  const h = await creationsHost({
    checkouts: [repo], resolveCheckout: () => json({ ...repo, machine: null }),
  });
  h.state.spaces.push(nativeSpace("shared-space", repo.folder, null, { name: repo.project }));
  const live = await visit(h, 2);
  assert.equal(actionableRows(live, repo.project).length, 1, "do not duplicate the live native Space");
  assert.doesNotMatch(text(live), /Linked projects|Link current Space/);
  await h.click(repo.project, "right");
  assert.equal(h.calls.pop()?.args?.props?.space, "shared-space");
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "shared-space"]]);
  assert.ok(!h.invocations.some(call => call.args[1] === "resolve"), "native selection does not need a checkout lookup");

  h.state.spaces = [];
  assert.equal(actionableRows(h.view.render(), repo.project).length, 1, "the Creation stays after the last Space closes");
  await h.click(repo.project);
  const { command, args } = h.calls.at(-1);
  assert.deepEqual([command, args?.name, args?.folder, args?.machine], ["space.new", repo.project, repo.folder, ""]);
});

test("Creations leaves both same-root native Spaces explicitly reachable without picking one", async () => {
  const h = await creationsHost({ checkouts: [repo] });
  h.state.spaces.push(
    nativeSpace("alpha-id", repo.folder, null, { name: "First orchard terminal" }),
    nativeSpace("beta-id", repo.folder, null, { name: "Second orchard terminal" }),
  );
  const live = await visit(h, 2);
  if (!actionableRows(live, "First orchard terminal").length) {
    await h.click(repo.project);
    assert.deepEqual(h.calls, [], "revealing native Spaces must not select one");
  }
  await h.click("Second orchard terminal");
  await h.click("First orchard terminal");
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]),
    [["space.select", "beta-id"], ["space.select", "alpha-id"]]);
  assert.ok(!h.invocations.some(call => call.args[1] === "resolve"));
  assert.doesNotMatch(text(h.view.render()), /Linked projects/);
});

test("Creations gives a Space only its most recently verified checkout identity", async t => {
  const later = { ...repo, project: "library", folder: "/checkout/library" };
  for (const otherSpace of [false, true]) {
    await t.test(otherSpace ? "the old checkout has another live Space" : "the old checkout becomes dormant", async () => {
      const h = await creationsHost({
        checkouts: [repo, later],
        linkCheckout: () => json(later),
        resolveCheckout: () => json({ ...repo, machine: null }),
      });
      h.state.spaces.push(nativeSpace("switching-id", repo.folder, null, {
        name: "Switching shell", active: true, tabs: [{ id: "tab-switching" }],
      }));
      const pane = { tab: "tab-switching", pane: "shell", terminal: "t1", cwd: repo.folder, focused: true };
      h.state.panes = [pane];
      h.state.focused = { ...pane, space: "switching-id" };
      await visit(h);
      await h.click(repo.project);
      assert.deepEqual(h.calls.splice(0).map(({ command, args }) => [command, args?.id]), [["space.select", "switching-id"]]);

      if (otherSpace) h.state.spaces.push(nativeSpace("staying-id", repo.folder, null, { name: "Staying shell" }));
      pane.cwd = h.state.focused.cwd = `${later.folder}/docs`;
      const tree = await visit(h);
      assert.deepEqual(h.invocations.filter(call => call.args[1] === "link").map(call => call.args),
        [["creation", "link", "--folder", pane.cwd, "--system-id", later.systemId]],
        "the later checkout was verified from the same terminal, not the Space's starting folder");
      const roles = project => actionableRows(tree, project).map(row => row.down.right ? "native" : "reopen");
      assert.deepEqual([roles(repo.project), roles(later.project)], [[otherSpace ? "native" : "reopen"], ["native"]],
        "the switching Space belongs only to the newly verified project");

      for (const [label, id] of [[later.project, "switching-id"], ["Ordinary shell", "Ordinary shell"]]) {
        await h.click(label, "right");
        assert.equal(h.calls.pop()?.args?.props?.space, id);
        await h.click(label);
        assert.deepEqual(h.calls.splice(0).map(({ command, args }) => [command, args?.id]), [["space.select", id]]);
      }
      await h.click(repo.project);
      const { command, args } = h.calls.at(-1);
      if (otherSpace) {
        assert.deepEqual([command, args?.id], ["space.select", "staying-id"]);
        assert.ok(!h.invocations.some(call => call.args[1] === "resolve"));
      } else {
        assert.deepEqual([command, args?.folder, args?.machine], ["space.new", repo.folder, ""]);
        assert.deepEqual(h.invocations.at(-1)?.args, ["creation", "resolve", repo.project, repo.systemId]);
      }
    });
  }
});

test("Creations rechecks the saved remote core before a project-labelled native selection", async () => {
  const alias = "windows-remote";
  let verify;
  const h = await creationsHost({
    checkouts: [windowsRepo],
    remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    onMachineList: () => verify?.(),
    resolveCheckout: () => { verify?.(); return json({ ...windowsRepo, machine: alias }); },
  });
  h.state.spaces.push(nativeSpace("windows-shell", windowsRepo.folder, alias, { name: "Remote shell" }));
  await visit(h, 2);
  const readsBeforeSelection = [];
  verify = () => readsBeforeSelection.push(h.calls.length);
  await h.click(windowsRepo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "windows-shell"]]);
  assert.ok(readsBeforeSelection.includes(0), "the old display snapshot cannot authorize the native selection");
});

test("Creations does not select a replacement core using a cached remote Creation label", async () => {
  const alias = "windows-remote";
  const original = { id: windowsRepo.systemId, name: alias, state: "connected", temporary: false };
  const localSlot = { name: null, layout: "ready" };
  const remoteSlot = { name: alias, layout: "ready" };
  const h = await creationsHost({
    checkouts: [windowsRepo],
    remote: [original],
    resolveCheckout: () => ({ code: 1, stdout: "", stderr: "Saved core unavailable." }),
  });
  h.state.spaces.push(nativeSpace("original-shell", windowsRepo.folder, alias, { name: "Original shell" }));
  assert.equal(actionableRows(await visit(h, 2), windowsRepo.project).length, 1);

  h.state.spaces = h.state.spaces.filter(space => space.id !== "original-shell");
  h.state.machines = [localSlot];
  h.state.remote = [];
  h.view.render();

  h.state.remote = [{ ...original, id: "replacement-core" }];
  h.state.machines = [localSlot, remoteSlot];
  h.state.spaces.push(nativeSpace("replacement-shell", windowsRepo.folder, alias, { name: "Replacement shell" }));
  await visit(h, 2); // This is still before the periodic refresh of saved machine labels.
  await h.click(windowsRepo.project);
  assert.deepEqual(h.calls, [], "a Creation must never select or open on the replacement core");

  const tree = h.view.render();
  const saved = actionableRows(tree, windowsRepo.project);
  assert.equal(saved.length, 1, "the saved Creation remains independently actionable");
  assert.ok(!saved[0].down.right, "the saved Creation must not expose the replacement Space menu");
  await h.click("Replacement shell", "right");
  assert.equal(h.calls.pop()?.args?.props?.space, "replacement-shell");
  await h.click("Replacement shell");
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "replacement-shell"]]);
});

test("Creations retries a transient discovery route failure during the same focused visit", async () => {
  let rejectNext = false;
  let failures = 0;
  const h = await creationsHost({
    linkCheckout: () => json(repo),
    onMachineList: () => {
      if (!rejectNext) return;
      rejectNext = false;
      failures++;
      throw new Error("Transient machine list failure");
    },
  });
  const pane = { tab: "tab-retry", pane: "shell", terminal: "t1", cwd: repo.folder, focused: true };
  h.state.spaces.push(nativeSpace("retry-id", "/different/start", null, {
    name: "Retry shell", active: true, tabs: [{ id: pane.tab }],
  }));
  h.state.panes = [pane];
  h.state.focused = { ...pane, space: "retry-id" };
  rejectNext = true;
  await visit(h);
  assert.equal(failures, 1);
  await h.tick(31_000);
  const tree = await visit(h);
  assert.equal(h.invocations.filter(call => call.args[1] === "link").length, 1,
    "a transient failure must not latch the visit or produce repeated links");
  assert.equal(actionableRows(tree, repo.project).length, 1);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "retry-id"]]);
});

test("Creations can remember a continuously focused checkout after its route loads for 45 seconds", async () => {
  let machineReads = 0;
  const h = await creationsHost({
    linkCheckout: () => json(repo),
    onMachineList: () => { machineReads++; },
  });
  h.state.machines = [{ name: null, layout: "loading" }];
  const pane = { tab: "tab-loading", pane: "shell", terminal: "t1", cwd: repo.folder, focused: true };
  h.state.spaces.push(nativeSpace("loading-id", "/different/start", null, {
    name: "Loading shell", active: true, tabs: [{ id: pane.tab }],
  }));
  h.state.panes = [pane];
  h.state.focused = { ...pane, space: "loading-id" };

  const readsBeforeVisit = machineReads;
  await visit(h, 45);
  assert.ok(machineReads - readsBeforeVisit <= 15, "including the native sidebar refresh, route lookups must back off");
  assert.ok(!h.invocations.some(call => call.args[1] === "link"), "a loading route must not authorize linking");

  h.state.machines = [{ name: null, layout: "ready" }];
  const tree = await visit(h, 35);
  assert.deepEqual(h.invocations.filter(call => call.args[1] === "link").map(call => call.args),
    [["creation", "link", "--folder", repo.folder, "--system-id", repo.systemId]],
    "the same terminal should link once after the route becomes ready");
  assert.equal(actionableRows(tree, repo.project).length, 1);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "loading-id"]]);
});

test("Creations groups Open above Closed by system without duplicating a live checkout", async () => {
  const h = await creationsHost({
    checkouts: [repo, windowsRepo],
    remote: [{ id: windowsRepo.systemId, name: "windows-remote", state: "connected", temporary: false }],
    resolveCheckout: () => json({ ...windowsRepo, machine: "windows-remote" }),
  });
  h.state.spaces.push(nativeSpace("local-orchard", repo.folder, null, { name: "Local shell" }));
  const tree = await visit(h, 2);
  const output = text(tree);
  assert.match(output, /\bOpen\b.*This computer.*Ordinary shell.*orchard.*\bClosed\b.*windows-remote.*orchard/);
  const [live, dormant, duplicate] = actionableRows(tree, repo.project);
  assert.ok(live?.down.right, "the local row retains the native menu");
  assert.ok(dormant?.click && !dormant.down.right, "the closed target has an independent reopen action");
  assert.equal(duplicate, undefined);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "local-orchard"]]);
  assert.ok(!h.invocations.some(call => call.args[1] === "resolve"));
  await dormant.click({}, h.cx);
  await h.settle();
  const { command, args } = h.calls.at(-1);
  assert.deepEqual([command, args?.machine, args?.folder], ["space.new", "windows-remote", windowsRepo.folder]);
});

test("Creations orders closed systems local first and names unavailable systems", async () => {
  const h = await creationsHost({
    checkouts: [windowsRepo, repo],
    remote: [{ id: windowsRepo.systemId, name: "windows-remote", state: "asleep", temporary: false }],
  });
  h.state.spaces = [];
  const output = text(h.view.render());
  assert.doesNotMatch(output, /\bOpen\b/);
  assert.match(output, /\bClosed\b.*This computer.*orchard.*windows-remote.*Unavailable.*orchard/);
});

test("Creations folds only the chosen Closed system and keeps its toggle after a rename and remount", async () => {
  const storage = new Map();
  const closedRemote = { ...windowsRepo, project: "mill" };
  const remote = name => [{ id: closedRemote.systemId, name, state: "connected", temporary: false }];
  const open = (name) => nativeSpace("ordinary-remote", "C:\\Scratch", name, { name: "Remote shell" });
  const h = await creationsHost({ checkouts: [repo, closedRemote], remote: remote("windows-remote"), storage });
  h.state.spaces.push(open("windows-remote"));
  const initial = await visit(h, 2);
  assert.equal(actionableRows(initial, closedRemote.project).length, 1);
  await h.click("Collapse Closed on windows-remote");
  const collapsed = h.view.render();
  assert.equal(actionableRows(collapsed, closedRemote.project).length, 0);
  assert.match(text(collapsed), /Remote shell/, "folding Closed does not fold Open on that machine");
  assert.equal(actionableRows(collapsed, repo.project).length, 1, "other Closed systems stay open");
  assert.deepEqual(h.calls, [], "folding does not navigate or run a command");

  const remounted = await creationsHost({ checkouts: [repo, closedRemote], remote: remote("windows-renamed"), storage });
  remounted.state.spaces.push(open("windows-renamed"));
  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  remounted.state.layout = rail;
  assert.equal(actionableRows(await visit(remounted, 2), closedRemote.project).length, 0);
  await remounted.click("Expand Closed on windows-renamed");
  assert.equal(actionableRows(remounted.view.render(), closedRemote.project).length, 1);
  remounted.state.layout = layout;
  assert.ok(clickable(remounted.view.render(), "Collapse Closed on windows-renamed"));
});

test("Creations keeps a direct new Space action for a ready remote with no live Spaces", async t => {
  const alias = "windows-remote";
  function remoteAdd(node) {
    if (!node?.items) return null;
    const copy = [node.label, node.tip, text(node)].filter(Boolean).join(" ");
    if (node.click && copy.includes(alias) && /\b(?:new|create)\b/i.test(copy)) return node;
    for (const child of node.items) {
      const control = remoteAdd(child);
      if (control) return control;
    }
    return null;
  }

  for (const folded of [false, true]) {
    await t.test(folded ? "folded rail" : "expanded sidebar", async () => {
      const h = await creationsHost({
        checkouts: [windowsRepo],
        remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
      });
      if (folded) {
        const rail = structuredClone(layout);
        find(rail, "sidebar").size.px = 44;
        h.state.layout = rail;
      }
      const tree = await visit(h, 2);
      assert.equal(actionableRows(tree, windowsRepo.project).length, 1, "the closed checkout is present but is not the add control");
      // In the expanded native group the only empty system is the remote.
      const add = remoteAdd(tree) ?? (!folded && clickable(tree, "New creation there"));
      assert.ok(add, "the ready remote must offer its own New creation action even before it has a Space");
      await add.click({}, h.cx);
      await h.settle();
      assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.machine, args?.folder ?? ""]),
        [["space.new", alias, ""]], "add on this remote without selecting an existing Space or reopening a saved checkout");
      assert.ok(!h.invocations.some(call => call.args[1] === "resolve"));
    });
  }
});

test("Creations retains the native letter and color when a checkout closes and the sidebar remounts", async () => {
  const storage = new Map();
  const h = await creationsHost({ checkouts: [repo], storage });
  h.state.layoutOptions = { space_marks: "letter" };
  h.state.shared = { "space.colors": { "marked-id": "ansi5" } };
  h.state.spaces.push(nativeSpace("marked-id", repo.folder, null, { name: "Shell identity" }));
  const live = actionableRows(await visit(h, 2), repo.project)[0];
  assert.equal(glyphFill(live, "S"), "#7461e0", "the project title must not replace the native mark");

  h.state.spaces = [];
  const closed = actionableRows(h.view.render(), repo.project)[0];
  assert.equal(glyphFill(closed, "S"), "#7461e0", "the closed row uses that checkout's last native mark");

  const remounted = await creationsHost({ checkouts: [repo], storage });
  remounted.state.layoutOptions = { space_marks: "letter" };
  remounted.state.spaces = [];
  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  remounted.state.layout = rail;
  const folded = actionableRows(remounted.view.render(), repo.project)[0];
  assert.equal(glyphFill(folded, "S"), "#7461e0", "the same persisted mark identifies the folded reopen action");
});

test("Creations leaves an unregistered checkout as an ordinary native Space", async () => {
  const cwd = "/checkout/unregistered";
  const h = await creationsHost({
    linkCheckout: () => ({ code: 1, stdout: "", stderr: "Checkout origin is unregistered." }),
  });
  h.state.spaces.push(nativeSpace("unregistered-id", cwd, null, {
    name: "Unregistered shell", active: true, tabs: [{ id: "tab-local" }],
  }));
  h.state.panes = [{ tab: "tab-local", pane: "shell", terminal: "t1", cwd, focused: true }];
  h.state.focused = { space: "unregistered-id", tab: "tab-local", pane: "shell", terminal: "t1", cwd };
  assert.equal(actionableRows(await visit(h), "Unregistered shell").length, 1);
  await h.tick(31_000);
  await visit(h, 2);
  const links = h.invocations.filter(call => call.args[1] === "link");
  assert.equal(links.length, 1, "do not continually retry a rejected checkout while the same terminal stays focused");
  assert.ok(!links[0].args.includes("--replace"));
  await h.click("Unregistered shell");
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "unregistered-id"]]);
  h.state.spaces = [];
  assert.equal(actionableRows(h.view.render(), "Unregistered shell").length, 0);
});

test("Creations loads configured projects when the Linux window arrives after mount", async () => {
  const h = await creationsHost({ window: null, checkouts: [repo] });
  assert.match(text(h.view.render()), /Ordinary shell/);
  assert.deepEqual(h.invocations, [], "do not start the configured CLI before the platform is known");

  h.state.window = { platform: "linux" };
  h.view.render();
  await h.settle();
  assert.deepEqual(h.invocations, [], "render must not launch the configured CLI");
  await h.tick();
  assert.ok(clickable(h.view.render(), repo.project));
  await h.tick();
  assert.deepEqual(h.invocations.map(call => call.args), [["creation", "list"]]);
});

test("Creations must verify the checkout after the async machine read, before opening", async () => {
  let armed = false;
  let present = true;
  const h = await creationsHost({
    checkouts: [repo],
    onMachineList: () => { if (armed) present = false; },
    resolveCheckout: () => present ? json({ ...repo, machine: null })
      : { code: 1, stdout: "", stderr: "Checkout no longer exists." },
  });
  armed = true;
  await h.click(repo.project);
  assert.equal(present, false, "fixture removes the checkout during the machine read");
  assert.ok(h.invocations.some(call => call.args[1] === "resolve"), "the action must ask the CLI to verify the checkout");
  assert.deepEqual(h.calls, [], "a successful resolve from before the machine read cannot authorize opening");
});

test("Creations selects a checkout Space whose starting folder has a trailing separator", async () => {
  const h = await creationsHost({
    checkouts: [repo], resolveCheckout: () => json({ ...repo, machine: null }),
  });
  h.state.spaces.push(nativeSpace("Checkout Space", `${repo.folder}/`, null, { name: repo.project }));
  assert.equal(actionableRows(await visit(h, 2), repo.project).length, 1);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "Checkout Space"]]);
});

test("Creations can reopen a newly launched Space immediately after it appears and closes", async () => {
  const h = await creationsHost({
    checkouts: [repo], resolveCheckout: () => json({ ...repo, machine: null }), now: () => 10_000,
  });
  await h.click(repo.project);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command }) => command), ["space.new"], "avoid duplicate launches while the Space is pending");

  h.state.spaces.push(nativeSpace("Just opened", repo.folder, null, { active: true }));
  h.view.render();
  await h.tick(250);
  h.view.render();
  h.state.spaces = h.state.spaces.filter(space => space.id !== "Just opened");
  h.view.render();
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command }) => command), ["space.new", "space.new"], "closing a shown Space clears the launch guard");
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
  assert.doesNotMatch(attention, /Idle is not done/);
  assert.match(working, /Idle is not done.*Idle/);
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

test("activity sections fold independently, keep counts, and restore from the rail after remount", { skip: !custom }, async () => {
  const state = {
    storage: new Map(), shared: { layout: "waystation" },
    agents: [
      agent("t1", "blocked", "Choose a direction"),
      agent("remote/t1", "done", "Finished the draft"),
      agent("t2", "working", "Explore the garden"),
      { ...agent("t3", "idle", "Idle pinned"), pinned: true },
    ],
    machines: [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }],
    spaces: [], terminals: [],
  };
  const h = await host(state);
  const toggle = async (host, label) => {
    const button = clickable(host.view.render(), label);
    assert.ok(button, `expected accessible toggle: ${label}`);
    await button.click({}, host.cx);
  };
  assert.ok(clickable(h.view.render(), "Choose a direction"));
  await toggle(h, "Collapse Ready for you");
  let tree = h.view.render();
  assert.ok(!clickable(tree, "Choose a direction") && !clickable(tree, "Finished the draft"));
  assert.match(text(clickable(tree, "Expand Ready for you")), /\b2\b/, "folding keeps the attention count");
  assert.ok(clickable(tree, "Explore the garden"), "the other section stays expanded");
  await toggle(h, "Collapse Possibilities");
  tree = h.view.render();
  assert.ok(!clickable(tree, "Explore the garden"));
  assert.match(text(clickable(tree, "Expand Possibilities")), /\b2\b/);
  assert.ok(clickable(tree, "Idle pinned"), "folding Possibilities keeps its pinned idle row");
  assert.deepEqual(h.calls, [], "folding must not acknowledge or focus anything");

  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  state.layout = rail;
  const remounted = await host(state);
  tree = remounted.view.render();
  assert.ok(!clickable(tree, "Finished the draft") && !clickable(tree, "Explore the garden"));
  assert.ok(clickable(tree, "Idle pinned"), "the pinned idle row survives a folded-rail remount");
  await toggle(remounted, "Expand Ready for you");
  tree = remounted.view.render();
  assert.ok(!clickable(tree, "Explore the garden"));
  await clickable(tree, "Finished the draft").click({}, remounted.cx);
  assert.deepEqual(remounted.calls.map(({ command, args }) => [command, args?.terminal]), [["pane.focus", "remote/t1"]]);
  state.layout = layout;
  state.shared.layout = "another-profile";
  assert.ok(clickable(remounted.view.render(), "Explore the garden"), "a different layout starts expanded");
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

test("a pinned live helper stays visible after parking and uses its exact peek and unpin address", { skip: !custom }, async () => {
  const address = "remote/t2";
  const owner = agent("remote/t1", "working", "Parent work");
  const parked = {
    address, parent: owner.address, state: "live", status: "idle", labels: { "herdr.pinned": "1" },
    title: "Parked reviewer", program, app: "opencode",
  };
  const state = {
    agents: [owner, { ...agent(address, "idle", parked.title), pinned: true }],
    terminals: [parked], spaces: [],
    machines: [{ name: "remote", layout: "ready" }],
  };
  const { view, calls, cx } = await host(state);
  for (const section of ["Ready for you", "Possibilities"]) {
    await clickable(view.render(), `Collapse ${section}`).click({}, cx);
  }
  assert.equal(actionableRows(view.render(), "Parked reviewer · Idle").length, 1);
  state.agents = [owner]; // terminal.park removed the pane, not the terminal or its pin.

  for (const [reported, displayed, ready] of [["idle", "Idle", false], ["error", "Blocked", true],
    ["working", "Working", false], ["done", "Idle", false]]) {
    parked.status = reported;
    const tree = view.render();
    const output = text(tree);
    const split = output.indexOf("Possibilities");
    assert.match(ready ? output.slice(0, split) : output.slice(split), /Parked reviewer/);
    assert.equal(actionableRows(tree, `Parked reviewer · ${displayed}`).length, 1);
    assert.doesNotMatch(output, /Unread/, "a raw done helper is not a native unread completion");
  }

  const expanded = view.render();
  await clickable(expanded, "Unpin: Parked reviewer").click({}, cx);
  assert.deepEqual(calls.map(({ command, args }) => [command, args?.terminal, args?.pinned]),
    [["terminal.pin", address, false]]);

  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  state.layout = rail;
  const tree = view.render();
  const peek = actionableRows(tree, "Parked reviewer · Idle");
  assert.equal(peek.length, 1);
  await peek[0].click({}, cx);
  await clickable(tree, "Unpin: Parked reviewer").click({}, cx);
  assert.deepEqual(calls.slice(1).map(({ command, args }) => [command, args?.terminal, args?.pinned]),
    [["terminal.peek", address, undefined], ["terminal.pin", address, false]]);

  const count = calls.length;
  for (const [live, parent, machine] of [[true, [], "ready"], [true, [owner], "unavailable"], [false, [owner], "ready"]]) {
    state.terminals = live ? [parked] : [];
    state.agents = parent;
    state.machines[0].layout = machine;
    assert.equal(actionableRows(view.render(), "Parked reviewer · Idle").length, 0);
    await peek[0].click({}, cx);
    await clickable(tree, "Unpin: Parked reviewer").click({}, cx);
    assert.equal(calls.length, count, "stale actions cannot reach an unknown, unavailable, or gone helper");
  }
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

test("pinned idle pane agents appear in Possibilities and idle rail actions stay available", { skip: !custom }, async () => {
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
  assert.match(expanded, /Possibilities.*Idle pinned.*Idle/);
  assert.doesNotMatch(expanded, /Idle unpinned/);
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

test("pinned agents stay visible across activity statuses with both sections folded", { skip: !custom }, async () => {
  let order;
  const pinned = { ...agent("remote/t7", "working", "Pinned routine"), pinned: true };
  const state = {
    agents: [agent("t1", "blocked", "Other alert"), agent("t2", "working", "Other work"), pinned],
    terminals: [], spaces: [],
    machines: [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }],
    onAgentOrder: addresses => { order = addresses; },
  };
  const { view, cx, calls } = await host(state);
  for (const title of ["Ready for you", "Possibilities"]) {
    await clickable(view.render(), `Collapse ${title}`).click({}, cx);
  }
  let tree;
  for (const [status, reason, inReady] of [["working", "Working", false], ["blocked", "Blocked", true],
    ["done", "Unread", true], ["idle", "Idle", false]]) {
    pinned.status = status;
    tree = view.render();
    const output = text(tree);
    const split = output.indexOf("Possibilities");
    const visibleSection = inReady ? output.slice(0, split) : output.slice(split);
    assert.match(visibleSection, /Pinned routine/);
    assert.equal(actionableRows(tree, `Pinned routine · ${reason}`).length, 1);
    assert.doesNotMatch(output, /Other alert|Other work/);
    assert.deepEqual(order.filter(address => address !== pinned.address), ["t1", "t2"]);
  }

  const rail = structuredClone(layout);
  find(rail, "sidebar").size.px = 44;
  state.layout = rail;
  tree = view.render();
  const idle = actionableRows(tree, "Pinned routine · Idle");
  assert.equal(idle.length, 1);
  await idle[0].click({}, cx);
  await clickable(tree, "Unpin: Pinned routine").click({}, cx);
  assert.deepEqual(calls.map(({ command, args }) => [command, args?.terminal, args?.pinned]),
    [["pane.focus", "remote/t7", undefined], ["terminal.pin", "remote/t7", false]]);
  pinned.pinned = false;
  assert.equal(actionableRows(view.render(), "Pinned routine · Idle").length, 1, "ordinary idle rail row remains");
  state.layout = layout;
  assert.equal(actionableRows(view.render(), "Pinned routine · Idle").length, 0, "unpinned idle is no longer shown in expanded sections");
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
