// Run with: node --experimental-vm-modules --test herdr/tests/waystation-sidebar.test.mjs
// This is a description-level mod host, not a replacement for a native render.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { magazineAddress, sealMagazinePage } from "../../tests/herdr-wick-magazine-fixtures.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const profile = "/fixture/herdr-profile";
const profilePreferencePath = `${profile}/waystation-local-service.json`;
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

test("Space marks defaults to Icon and keeps Color and Letter choices", () => {
  const marks = layout.options.space_marks;
  assert.equal(marks.kind, "choice");
  assert.equal(marks.default, "icon");
  assert.deepEqual(Object.fromEntries(marks.choices.map(({ value, label }) => [value, label])),
    { color: "Color", letter: "Letter", icon: "Icon" });
});

function assertFixedPanelDivider(snapshot, id) {
  const parent = findParent(snapshot, id);
  assert.equal(parent?.type, "column", `${id}: the divider changes height`);
  assert.notEqual(parent.resizable, false, `${id}: the divider's parent allows resizing`);
  const index = parent.children.findIndex(child => child.id === id);
  const preceding = parent.children[index - 1];
  const panel = parent.children[index];
  assert.ok(Number.isFinite(panel.size?.px) && panel.size.px > 0, `${id}: the panel has fixed pixel height`);
  // Herdr resizes the first fixed child at a divider, so the preceding child must be weighted.
  assert.ok(preceding?.size?.weight > 0 && preceding.size.px === undefined,
    `${id}: the preceding sibling must yield to the fixed panel`);
  return preceding;
}

test("the dividers above Observations and What's next? resize their fixed panels", () => {
  for (const id of ["observations", "wick"]) assertFixedPanelDivider(layout, id);
});

test("the agent area is replaced rather than retaining the generic Agents list", () => {
  assert.ok(custom, "the agents area must render Ready for you and Possibilities, not the generic Agents list");
});

function makeElement(kind = "element") {
  const node = { items: [], click: null, outside: null, down: {}, up: {}, label: null, tip: null, fill: null, imagePath: null,
    boxSize: null, borderWidth: null, borderColor: null, htmlSource: null, layoutStyle: {},
    tabStop: kind === "button", focusHandle: null, keyDown: null, sizeChange: null, isDisabled: false };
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
        if (key === "size") target.boxSize = args[0];
        if (key === "border") target.borderWidth = args[0];
        if (key === "border_1") target.borderWidth = 1;
        if (key === "border_color") target.borderColor = args[0];
        if (key === "selectable") target.isSelectable = args[0] ?? true;
        if (["h", "pt", "pb", "gap", "border_t", "text_size", "line_height", "truncate", "whitespace_nowrap", "text_ellipsis"].includes(key)) {
          target.layoutStyle[key] = args[0] ?? true;
        }
        if (key === "overflow_y_scrollbar") target.hasScrollbar = true;
        if (key === "tab_stop") target.tabStop = args[0];
        if (key === "track_focus") target.focusHandle = args[0];
        if (key === "on_key_down") target.keyDown = args[0];
        if (key === "on_size_change") target.sizeChange = args[0];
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
  const notifications = [];
  const pending = [];
  const timers = new Set();
  let elapsed = 0;
  const epoch = state.timeOrigin ?? Date.now();
  function timer(ms, task, repeat) {
    const entry = { at: elapsed + ms, ms, task, repeat };
    timers.add(entry);
    return { cancel: () => timers.delete(entry) };
  }
  const storage = state.storage ?? new Map();
  const context = vm.createContext({
    console: state.console ?? console, Math, JSON, URL,
    ...(state.viewportSize && { window: { viewport_size: () => state.viewportSize() } }),
    Date: class extends Date { static now() { return state.now?.() ?? epoch + elapsed; } },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  });
  const viewProps = state.creationProps ?? (target === "waystation-creations" ? { part: "spaces" } : block.content.props ?? {});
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
  async function tick(ms = 150, { settleTasks = true } = {}) {
    elapsed += ms;
    for (const entry of [...timers]) {
      if (!timers.has(entry) || entry.at > elapsed) continue;
      if (entry.repeat) entry.at = elapsed + entry.ms;
      else timers.delete(entry);
      pending.push((async () => entry.task(cx))());
    }
    if (settleTasks) await settle();
  }
  const api = {
    agents: () => state.agents,
    machines: () => state.machines,
    spaces: () => state.spaces,
    terminals: () => state.terminals,
    panes: () => state.panes ?? [],
    props: () => target === "waystation-creations" ? { part: "spaces", ...viewProps } : viewProps,
    layout: () => state.layout ?? layout,
    layoutOptions: () => state.layoutOptions ?? {},
    settings: () => ({ zoom: 1 }),
    theme: () => new Proxy({}, { get: (_, key) => String(key) }),
    checking: () => target === "waystation-creations" && !state.liveCreations,
    focused: () => state.focused ?? null,
    // `shared` persists JSON values across mods. Each read crosses into the
    // view's runtime by value, not by JS reference.
    shared: key => JSON.parse(JSON.stringify(state.shared?.[key] ?? null)),
    window: () => state.window === undefined ? { platform: "linux", active: true, visible: true } : state.window,
    run: (command, args) => {
      calls.push({ command, args });
      state.onRun?.(command, args);
    },
    setAgentOrder: order => state.onAgentOrder?.([...order]),
    setShared: (key, value) => {
      const published = JSON.parse(JSON.stringify(value ?? null));
      (state.shared ??= {})[key] = published;
      state.onSharedWrite?.(key, published);
      // Tests explicitly render affected views after writes, as Herdr does
      // when shared state changes.
      return null;
    },
    closeOverlay: id => state.onCloseOverlay?.(id) ?? null,
    openOverlay: args => calls.push({ command: "overlay", args }),
    exec: (file, args, options) => state.exec?.(file, args, options) ?? null,
    home: () => state.home ?? "/fixture/home",
    notify: notification => {
      notifications.push({ ...notification });
      return `notification-${notifications.length}`;
    },
    appHome: () => state.appHome ?? profile,
    readTextFile: async (path, options) => state.readTextFile?.(path, options) ?? null,
    writeTextFile: async (path, value, expected) => state.writeTextFile(path, value, expected),
    hc: args => state.hc?.(args) ?? null,
    keys: () => [],
    updates: () => ({ app: {}, mode: "" }),
    watchFolder: () => null,
  };
  const ui = { View: class {}, div: makeElement, h_flex: makeElement,
    v_flex: makeElement, image: path => { const element = makeElement(); element.imagePath = path; return element; },
    svg: path => { const element = makeElement(); element.svgPath = path; return element; },
    Button: { new: () => makeElement("button") },
    TextView: {
      html: (_id, source) => {
        const element = makeElement().child(source.replace(/<[^>]*>/g, ""));
        element.htmlSource = source;
        return element;
      },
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
    ScrollHandle: { new: () => ({
      scroll_to_item() {},
      offset: () => ({ x: 0, y: 0 }),
      viewport_size: () => ({ width: 0, height: 0 }),
      content_size: () => ({ width: 0, height: 0 }),
    }) } };
  const sources = new Map();
  function sourceModule(path) {
    if (!sources.has(path)) {
      // Concurrent imports share the same construction, even before the file read finishes.
      sources.set(path, readFile(path, "utf8")
        .then(source => new vm.SourceTextModule(source, { context, identifier: path })));
    }
    return sources.get(path);
  }
  let sequence = 100;
  const randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
  const builtins = new Map(Object.entries({ herdr: api, "gpui-kit": ui, "gpui-base": ui, crypto: { createHash, randomUUID } }).map(([name, exports]) =>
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
  return { view, calls, clipboard, notifications, cx, settle, tick };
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
const serviceResult = result => json({ ok: true, result });
const serviceError = (code, message) => json({ ok: false, error: { code, message } });
const linuxService = {
  command: "/usr/bin/node",
  args: ["/opt/Waystation Tools/waystation-herdr.mjs"],
  url: "https://waystation.example.test",
};
const windowsService = {
  command: "C:\\Program Files\\nodejs\\node.exe",
  args: ["C:\\Waystation Tools\\waystation-herdr.mjs"],
  url: linuxService.url,
};

function withService(service) {
  const configured = structuredClone(layout);
  const props = find(configured, "spaces").content.props;
  if (service) props.waystationService = structuredClone(service);
  return configured;
}

function serviceExec(service, invocations, handle) {
  return (file, args, options) => {
    const call = { file, argv: [...args], on: options?.on ?? null };
    invocations.push(call);
    assert.equal(file, service?.command, "only the configured adapter can call Waystation");
    assert.equal(options?.on, null, "the adapter runs on the local Herdr host");
    assert.equal(Object.hasOwn(options, "env"), false, "Herdr exec does not support env injection");
    assert.deepEqual(call.argv.slice(0, -1), service.args, "exactly one JSON argument follows the adapter prefix");
    const request = JSON.parse(call.argv.at(-1));
    const { operation, params } = request;
    assert.equal(typeof operation, "string");
    assert.ok(params && typeof params === "object" && !Array.isArray(params));
    const { url, project } = service;
    assert.deepEqual(request, { url, ...(project === undefined ? {} : { project }), operation, params });
    Object.assign(call, request);
    return handle(request, call);
  };
}

test("one Windows service powers both Wick and Observations with a shared optional project scope", async () => {
  const service = { ...windowsService, project: "orchard" };
  const configured = withService(service);
  const wick = find(configured, "wick");
  wick.size.px = wick.min + 100;
  const observation = { id: "orchard-1", project: "orchard", status: "observation",
    name: "A Windows observation", revision: "opaque:windows" };
  const answer = { text: "Inspect the Windows checkout.", issueIds: [] };
  const invocations = [];
  const state = {
    liveCreations: true, layout: configured, window: { platform: "windows", active: true, visible: true },
    agents: [], terminals: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    exec: serviceExec(service, invocations, ({ operation, params }) => {
      if (operation === "projects.list") {
        assert.deepEqual(params, {});
        return serviceResult({ projects: ["orchard"] });
      }
      if (operation === "observation.overview") {
        assert.deepEqual(params, {});
        return serviceResult({ observations: [observation], total: 1 });
      }
      if (operation === "wick.latest") {
        assert.deepEqual(params, { project: "orchard" });
        return serviceResult({ project: "orchard", answer, latestIssueCreatedAt: "2025-01-01T00:00:00.000Z" });
      }
      assert.fail(`Unexpected operation: ${operation}`);
    }),
  };
  const [observations, recommendations] = await Promise.all(["observations", "wick"].map(id => {
    const { mod, props } = find(configured, id).content;
    return host({ ...state, creationProps: props }, mod);
  }));
  const [observationTree, wickTree] = await Promise.all([visit(observations), visit(recommendations)]);
  assert.ok(clickable(observationTree, observation.name), "Windows renders service-backed Observations");
  assert.ok(actionableRows(wickTree, answer.text).length, "Windows renders service-backed Wick previews");
  assert.deepEqual([...new Set(invocations.map(call => call.operation))].sort(),
    ["observation.overview", "projects.list", "wick.latest"]);
  assert.deepEqual([...observations.calls, ...recommendations.calls], [], "reads do not launch agents or terminals");
});

// Observation integration uses the same description-level host as Creations.
async function observationHost({
  platform = "linux", options = { waystationService: linuxService }, projectNames,
} = {}) {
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
    exec: serviceExec(options.waystationService, invocations, ({ project, operation, params }) => {
      if (operation === "creation.list") return serviceResult({ checkouts: [] });
      if (operation === "observation.overview") {
        const observations = [issue, second].filter(row => project === undefined || row.project === project);
        return serviceResult({ observations, total: observations.length, projectNames });
      }
      if (operation === "projects.list") {
        return serviceResult({ projects: project ? [project] : ["orchard", "mill"], projectNames });
      }
      if (operation === "observation.list") return serviceResult({ observations: params.project === "mill" ? [second] : [issue] });
      if (operation === "observation.get") return serviceResult(params.id === "obs-2" ? second : issue);
      if (operation === "observation.create") return serviceResult({
        id: `${params.project}-new`, project: params.project, name: params.text,
        status: "observation", revision: "rev:new",
      });
      assert.fail(`Unexpected operation: ${operation}`);
    }),
  };
  const h = await host(state, "waystation-creations");
  h.view.render();
  await h.tick();
  return { ...h, state, issue, second, invocations };
}

const privateNote = "Private fixture observation ABC";
const privateRevision = "opaque:private-fixture-revision";
const privateCredential = "fixture-bearer-secret-123";
const observationService = { ...linuxService, url: "https://private-origin.example.test",
  args: [...linuxService.args, "/private/fixture/adapter-argument"] };
const privateObservation = { id: "orchard-1", project: "orchard", name: privateNote,
  status: "observation", revision: privateRevision };
const fixtureReadError = () => serviceError("unavailable", `Bearer ${privateCredential}: ${privateNote}`);
const overview = (...observations) => serviceResult({ observations, total: observations.length });

async function observationFailureHost({ service = observationService, request, folder } = {}) {
  const logs = [], invocations = [];
  const logger = Object.fromEntries(["debug", "log", "info", "warn", "error"].map(level => [
    level, (...args) => logs.push(inspect(args, { depth: null, breakLength: Infinity })),
  ]));
  let clock = 1_000_000;
  const state = {
    liveCreations: true, layout: withService(service), creationProps: { part: "observation-sidebar" },
    agents: [], terminals: [], spaces: [], panes: [], machines: [{ name: null, layout: "ready" }],
    hc: args => [...args].includes("status")
      ? json({ core: { id: repo.systemId, name: "workstation" } }) : json({ machines: [] }),
    console: logger, now: () => clock,
    exec: (file, args, options) => {
      const configured = find(state.layout, "spaces").content.props.waystationService;
      return serviceExec(configured, invocations, call => request(call, ms => { clock += ms; }))(file, args, options);
    },
  };
  const focus = (cwd, id) => {
    const pane = { tab: `tab-${id}`, pane: `pane-${id}`, terminal: `terminal-${id}`, cwd, focused: true };
    const space = `space-${id}`;
    state.spaces = [nativeSpace(space, cwd, null, { active: true, tabs: [{ id: pane.tab }] })];
    state.panes = [pane];
    state.focused = { ...pane, space };
  };
  if (folder) focus(folder, "initial");
  const h = await host(state, "waystation-creations");
  return {
    ...h, state, focus, logs, invocations,
    advance(ms, options) { clock += ms; return h.tick(ms, options); },
    async openDialog(index = 0) {
      const opened = h.calls.filter(call => call.command === "overlay")[index];
      assert.equal(opened?.args.kind, "dialog");
      return host({ ...state, creationProps: { ...opened.args.props, overlay: "observation-dialog" } }, opened.args.mod);
    },
  };
}

function clickObservationControl(h, label) {
  const action = clickable(h.view.render(), label);
  assert.ok(action, `Expected ${label}: ${text(h.view.render())}`);
  return action.click({}, h.cx);
}

function assertObservationDiagnostic(h, { action, operation, category, elapsed, privateValues = [] }) {
  const log = h.logs.find(entry =>
    (typeof operation === "string" ? entry.includes(operation) : operation.test(entry)) && action.test(entry));
  assert.ok(log, `Expected a diagnostic for ${action} / ${operation}; got ${h.logs.join("\n")}`);
  assert.match(log, category, "the diagnostic identifies the kind of failure");
  assert.match(log, new RegExp(`\\b${elapsed}\\b`), "the diagnostic reports elapsed milliseconds");
  for (const value of [privateNote, privateRevision, privateCredential, observationService.url,
    observationService.args.at(-1), ...privateValues]) {
    assert.ok(!h.logs.some(entry => entry.includes(value)), `the diagnostic must omit ${value}`);
  }
}

async function renamedObservationPin({ failAt, elapsed }) {
  const pin = "privateoldproject";
  const service = { ...observationService, project: pin };
  let lookups = 0;
  const h = await observationFailureHost({
    service,
    request: ({ operation, params }, elapse) => {
      if (operation === "observation.overview") return overview(privateObservation);
      if (operation === "projects.list") {
        if (++lookups === failAt) {
          elapse(elapsed);
          return serviceError("service_error", `Bearer ${privateCredential}: ${privateNote}`);
        }
        return serviceResult({ projects: [privateObservation.project], configuredProject: pin });
      }
      assert.equal(operation, "observation.list");
      assert.equal(params.project, privateObservation.project, "a verified rename uses the canonical project");
      return serviceResult({ observations: [privateObservation] });
    },
  });
  await h.settle();
  return { ...h, pin };
}

test("Observation refresh attributes a renamed-pin scope lookup failure to projects.list", async () => {
  const elapsed = 181;
  const h = await renamedObservationPin({ failAt: 1, elapsed });
  assert.deepEqual(h.invocations.map(call => call.operation), ["observation.overview", "projects.list"]);
  assert.equal(clickable(h.view.render(), privateNote), null, "do not show a canonical row without the pin binding");
  assert.ok(clickable(h.view.render(), "Retry observations"));

  await clickObservationControl(h, "Retry observations");
  await h.settle();
  assert.ok(clickable(h.view.render(), privateNote), "a verified pin binding lets the overview recover");
  assertObservationDiagnostic(h, {
    action: /refresh/i, operation: "projects.list", category: /service[ _-]?(?:error|reject)/i,
    elapsed, privateValues: [h.pin],
  });
});

test("Observation [+] attributes a renamed-pin list scope lookup failure to projects.list", async () => {
  const elapsed = 193;
  // The overview and the dialog's first inventory both resolve the pin. Fail
  // only the project check made when loading the selected canonical list.
  const h = await renamedObservationPin({ failAt: 3, elapsed });
  assert.ok(clickable(h.view.render(), privateNote), "the overview has a valid pin binding");
  const beforeDialog = h.invocations.length;
  await clickObservationControl(h, "+ Observation");
  await h.settle();
  const dialog = await h.openDialog();
  await dialog.settle();
  assert.deepEqual(h.invocations.slice(beforeDialog).map(call => call.operation), ["projects.list", "projects.list"],
    "the bound inventory selects the canonical project, but a failed scope check prevents the list request");
  assert.ok(clickable(dialog.view.render(), "Retry observations"));

  await clickObservationControl(dialog, "Retry observations");
  await dialog.settle();
  assert.ok(clickable(dialog.view.render(), privateNote));
  assertObservationDiagnostic(h, {
    action: /\badd\b|capture|dialog/i, operation: "projects.list", category: /service[ _-]?(?:error|reject)/i,
    elapsed, privateValues: [h.pin],
  });
});

test("Observation refresh distinguishes a transient failure with cached rows from a successful empty read", async () => {
  let response = "known";
  const h = await observationFailureHost({
    request: ({ operation }, elapse) => {
      assert.equal(operation, "observation.overview");
      if (response === "failure") { elapse(137); return fixtureReadError(); }
      return response === "empty" ? overview() : overview(privateObservation);
    },
  });
  await h.settle();
  assert.ok(clickable(h.view.render(), privateNote));
  response = "failure";
  await h.advance(30_000);
  const failed = h.view.render();
  assert.ok(clickable(failed, privateNote), "the last same-scope row remains usable after a failed read");
  assert.ok(clickable(failed, "Retry observations"));
  assert.doesNotMatch(text(failed), /No unresolved observations/);

  response = "empty";
  await clickObservationControl(h, "Retry observations");
  await h.settle();
  const recovered = h.view.render();
  assert.equal(clickable(recovered, privateNote), null);
  assert.equal(clickable(recovered, "Retry observations"), null);
  assert.match(text(recovered), /No unresolved observations/);
  assertObservationDiagnostic(h, {
    action: /refresh/i, operation: "observation.overview", category: /unavailable|reject|service.?error/i, elapsed: 137,
  });
});

test("Observation refresh neither reuses old project rows nor restores them from a late reply after scope changes", async () => {
  const oldRead = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const oldService = { ...observationService, project: "orchard" };
  const nextService = { ...observationService, project: "mill" };
  const nextRow = { ...privateObservation, id: "mill-1", name: "Only in the new pin", project: "mill" };
  let oldReads = 0, nextAvailable = false;
  const h = await observationFailureHost({
    service: oldService,
    request: ({ operation, project }) => {
      assert.equal(operation, "observation.overview");
      if (project === "mill") return nextAvailable ? overview(nextRow) : fixtureReadError();
      assert.equal(project, "orchard");
      if (++oldReads === 1) return overview(privateObservation);
      entered.resolve();
      return oldRead.promise;
    },
  });
  await h.settle();
  const oldAction = clickable(h.view.render(), privateNote);
  assert.ok(oldAction);
  await h.advance(30_000, { settleTasks: false });
  await entered.promise;
  h.state.layout = withService(nextService);
  assert.equal(clickable(h.view.render(), privateNote), null, "hide old rows before the new read begins");
  await oldAction.click({}, h.cx);
  assert.deepEqual(h.calls, [], "an obsolete row cannot open an overlay");
  await h.advance(1_000, { settleTasks: false });
  oldRead.resolve(overview(privateObservation));
  await h.settle();

  const failed = h.view.render();
  assert.equal(clickable(failed, privateNote), null);
  assert.doesNotMatch(text(failed), /No unresolved observations/);
  nextAvailable = true;
  await clickObservationControl(h, "Retry observations");
  await h.settle();
  const recovered = h.view.render();
  assert.ok(clickable(recovered, nextRow.name));
  assert.equal(clickable(recovered, privateNote), null);
});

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

test("Observations require a supported platform and trust only the unified service", async t => {
  for (const [name, platform, options] of [
    ["obsolete Linux config", "linux", { creationCli: "/opt/waystation", creationStore: "/tmp/store" }],
    ["obsolete Windows config", "windows", { observationService: { ...windowsService, project: "orchard" } }],
    ["unknown platform", null, { waystationService: linuxService }],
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
      assert.deepEqual(h.invocations, []);
      assert.ok(!h.calls.some(call => call.command !== "overlay"));
    });
  }
});

const scopedWindowsService = { ...windowsService, project: "orchard" };

test("Windows observation capture uses the configured local service command and literal argv", async () => {
  const service = scopedWindowsService;
  const configuredLayout = withService(service);
  const invocations = [];
  const state = {
    liveCreations: true, creationProps: { part: "observation-sidebar" }, layout: configuredLayout,
    window: { platform: "windows", active: true, visible: true },
    agents: [], terminals: [], panes: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    exec: serviceExec(service, invocations, ({ operation, params }) => {
      if (operation === "observation.overview") return serviceResult({ observations: [], total: 0 });
      if (operation === "projects.list") return serviceResult({ projects: ["orchard", "mill"] });
      if (operation === "observation.list") return serviceResult({ observations: [] });
      if (operation === "observation.create") return serviceResult({ id: "obs-1", project: "orchard",
        name: params.text, status: "observation", revision: "rev:created" });
      assert.fail(`Unexpected operation: ${operation}`);
    }),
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
  const create = invocations.find(call => call.operation === "observation.create");
  assert.ok(create, "capture invokes observation create");
  assert.deepEqual(create.params, { project: "orchard", text: draft });
  assert.ok(invocations.every(call => call.operation && call.project === "orchard"));
  assert.deepEqual([...sidebar.calls, ...dialog.calls].filter(call => call.command !== "overlay"), [],
    "capture does not use a terminal or launch an agent");
});

test("Invalid unified service never falls back to local authority", async t => {
  for (const [name, service] of [
    ["insecure URL", { ...windowsService, url: "http://waystation.example.test" }],
    ["URL path", { ...windowsService, url: "https://waystation.example.test/base" }],
    ["URL query", { ...windowsService, url: "https://waystation.example.test?tenant=orchard" }],
    ["numeric final hostname label", { ...windowsService, url: "https://waystation.123" }],
    ["empty project", { ...windowsService, project: "" }],
    ["invalid project", { ...windowsService, project: "global" }],
    ["invalid args", { ...windowsService, args: "waystation-herdr.mjs" }],
  ]) {
    for (const platform of ["windows", "linux"]) {
      await t.test(`${name} on ${platform}`, async () => {
        const h = await observationHost({ platform, options: {
          creationCli: "/opt/waystation", creationStore: "/tmp/store", waystationService: service,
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
  const service = { ...windowsService, url: "https://[2001:db8::1]:8443" };
  const h = await observationHost({ platform: "windows", options: { waystationService: service } });
  assert.ok(clickable(h.view.render(), "+ Observation"), "valid IPv6 origin enables capture");
  const read = h.invocations.find(call => call.operation === "observation.overview");
  assert.ok(read, "valid IPv6 origin reaches the configured service adapter");
  assert.equal(read.file, service.command);
  assert.equal(read.url, service.url);
  assert.equal(read.on, null);
});

test("A confirmed create is not retried after observation authority changes and returns", async () => {
  const serviceA = scopedWindowsService;
  const serviceB = { ...serviceA, url: "https://other.example.test" };
  const configuredLayout = withService(serviceA);
  const spacesProps = find(configuredLayout, "spaces").content.props;
  const draft = "A note saved while changing authority";
  const previous = { id: "obs-1", project: "orchard", name: "Only in authority A",
    status: "observation", revision: "rev:previous" };
  const writes = [];
  let resolveCreate;
  const pendingCreate = new Promise(resolve => { resolveCreate = resolve; });
  const state = {
    liveCreations: true, layout: configuredLayout,
    window: { platform: "windows", active: true, visible: true },
    agents: [], terminals: [], panes: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    exec: serviceExec(serviceA, [], ({ operation, params }) => {
      if (operation === "observation.overview") return serviceResult({ observations: [previous], total: 1 });
      if (operation === "projects.list") return serviceResult({ projects: ["orchard"] });
      if (operation === "observation.list") return serviceResult({ observations: [previous] });
      if (operation === "observation.create") {
        writes.push(params);
        return writes.length === 1 ? pendingCreate : serviceResult({ ...previous, id: "obs-2", name: draft });
      }
      assert.fail(`Unexpected operation: ${operation}`);
    }),
  };
  const dialog = await openObservationCapture(state);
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
  spacesProps.waystationService = serviceB;
  resolveCreate(serviceResult({ ...previous, id: "obs-2", name: draft, revision: "rev:created" }));
  await dialog.settle();
  const changedTree = dialog.view.render();
  const staleRowVisible = text(changedTree).includes("Only in authority A");
  spacesProps.waystationService = serviceA;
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

test("A confirmed observation survives a stale list reply and the incomplete list can be retried after authority is restored", async () => {
  const serviceA = { ...observationService, project: privateObservation.project };
  const serviceB = { ...serviceA, url: "https://other.example.test" };
  const saved = { ...privateObservation, id: "orchard-2", name: "Saved during an authority change",
    revision: "rev:created" };
  const oldList = Promise.withResolvers();
  const listStarted = Promise.withResolvers();
  const pendingCreate = Promise.withResolvers();
  const writeConfirmed = Promise.withResolvers();
  let listReads = 0;
  const h = await observationFailureHost({
    service: serviceA,
    request: ({ operation, params }) => {
      if (operation === "observation.overview") return overview(privateObservation);
      if (operation === "projects.list") return serviceResult({ projects: [saved.project] });
      if (operation === "observation.list") {
        if (++listReads === 1) {
          listStarted.resolve();
          return oldList.promise;
        }
        return serviceResult({ observations: [saved, privateObservation] });
      }
      assert.equal(operation, "observation.create");
      assert.deepEqual(params, { project: saved.project, text: saved.name });
      return pendingCreate.promise;
    },
  });
  h.state.onSharedWrite = key => {
    if (key === "waystation.observations.changed") writeConfirmed.resolve();
  };
  await h.settle();
  await clickObservationControl(h, "+ Observation");
  const dialog = await h.openDialog();
  await listStarted.promise;

  const input = findInput(dialog.view.render(), "Observation text");
  assert.ok(input, "capture is available while the initial list request is pending");
  input.type(saved.name);
  await clickObservationControl(dialog, "Save observation");
  assert.equal(operationCalls(h, "observation.create").length, 1);

  const spacesProps = find(h.state.layout, "spaces").content.props;
  spacesProps.waystationService = serviceB;
  pendingCreate.resolve(serviceResult(saved));
  await writeConfirmed.promise;
  assert.equal(clickable(dialog.view.render(), saved.name), null, "the other authority cannot see the saved row");
  spacesProps.waystationService = serviceA;
  assert.ok(clickable(dialog.view.render(), saved.name), "the confirmed row is visible before the old read returns");

  oldList.resolve(serviceResult({ observations: [privateObservation] }));
  await dialog.settle();
  const incomplete = dialog.view.render();
  const listError = /load the full observation list|observation list (?:is )?incomplete/i;
  assert.ok(clickable(incomplete, saved.name), "the pre-save snapshot cannot erase the confirmed row");
  assert.equal(clickable(incomplete, privateNote), null, "the obsolete snapshot cannot stand in for a complete list");
  assert.match(text(incomplete), listError, "the dialog identifies the partial list after authority returns");
  await clickObservationControl(dialog, "Retry observations");
  await dialog.settle();

  const recovered = dialog.view.render();
  assert.ok(clickable(recovered, privateNote), "retry loads the older saved row");
  assert.ok(clickable(recovered, saved.name), "retry also preserves the confirmed row");
  assert.equal(clickable(recovered, "Retry observations"), null);
  assert.doesNotMatch(text(recovered), listError, "a successful retry clears the list error");
});

test("Unknown create outcome remains visible after the observation authority changes", async () => {
  const serviceA = scopedWindowsService;
  const serviceB = { ...serviceA, url: "https://other.example.test" };
  const configuredLayout = withService(serviceA);
  const spacesProps = find(configuredLayout, "spaces").content.props;
  const draft = "Private pending observation";
  const previous = { id: "obs-1", project: "orchard", name: "Only in authority A",
    status: "observation", revision: "rev:previous" };
  let resolveCreate;
  const pendingCreate = new Promise(resolve => { resolveCreate = resolve; });
  const writes = [];
  const state = {
    liveCreations: true, layout: configuredLayout,
    window: { platform: "windows", active: true, visible: true },
    agents: [], terminals: [], panes: [], spaces: [], machines: [{ name: null, layout: "ready" }],
    exec: serviceExec(serviceA, [], ({ operation, params }) => {
      if (operation === "observation.overview") return serviceResult({ observations: [previous], total: 1 });
      if (operation === "projects.list") return serviceResult({ projects: ["orchard"] });
      if (operation === "observation.list") return serviceResult({ observations: [previous] });
      if (operation === "observation.create") {
        writes.push(params);
        return pendingCreate;
      }
      assert.fail(`Unexpected operation: ${operation}`);
    }),
  };
  const dialog = await openObservationCapture(state);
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
  spacesProps.waystationService = serviceB;
  resolveCreate(serviceError("write_outcome_unknown", "The connection ended before confirmation."));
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

test("Observation dialog shows Creation names but loads selected details by ID", async () => {
  const h = await observationHost({ projectNames: { orchard: "Grafting Studio" } });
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
  assert.deepEqual(operationCalls(h, "projects.list")[0]?.params, {}, "project choices come from the adapter");
  const choices = dialog.view.render();
  assert.ok(clickable(choices, "mill"), "a project without a display name uses its ID");
  assert.equal(clickable(choices, "orchard"), null, "the named project is not labelled by its ID");
  const project = clickable(choices, "Grafting Studio");
  assert.ok(project, "a registered project must be selectable by its display name");
  await project.click({}, dialog.cx);
  await dialog.settle();
  assert.deepEqual(operationCalls(h, "observation.list")[0]?.params, { project: "orchard" });
  const selected = dialog.view.render();
  assert.match(text(selected), /Creation: Grafting Studio/);
  const row = clickable(selected, "A fallen branch");
  assert.ok(row, "the selected Creation's observation is actionable");
  await row.click({}, dialog.cx);
  await dialog.settle();
  assert.deepEqual(operationCalls(h, "observation.get")[0]?.params, { project: "orchard", id: "obs-1" },
    "opening a row fetches that observation in its project");
  assert.deepEqual([...h.calls, ...dialog.calls].filter(call => call.command !== "overlay"), []);
});

test("Observation capture distinguishes colliding Creation labels and still writes by ID", async t => {
  for (const { title, label, projectNames } of [
    { title: "same configured name", label: "Shared Studio", projectNames: { orchard: "Shared Studio", mill: "Shared Studio" } },
    { title: "configured name matches a fallback ID", label: "mill", projectNames: { orchard: "mill" } },
  ]) {
    await t.test(title, async () => {
      const h = await observationHost({ projectNames });
      const dialog = await openObservationCapture(h.state, h);
      await dialog.tick();

      for (const project of ["orchard", "mill"]) {
        const choices = elements(dialog.view.render(), node => node.click && text(node).includes(label));
        assert.equal(choices.length, 2);
        const orchard = choices.find(choice => /\borchard\b/.test(text(choice)));
        assert.ok(orchard, "the named choice must identify orchard, not just show the colliding label");
        const mill = choices.find(choice => choice !== orchard);
        assert.match(text(mill), /\bmill\b/);
        assert.notEqual(text(orchard), text(mill));
        for (const choice of choices) {
          assert.equal(choice.label, text(choice).trim());
          assert.equal(choice.tip, choice.label, "the tooltip distinguishes the same choices as the visible label");
        }

        const choice = project === "orchard" ? orchard : mill;
        await clickRow(dialog, choice);
        assert.deepEqual(operationCalls(h, "observation.list").at(-1)?.params, { project });
        const selected = dialog.view.render();
        assert.ok(elements(selected, node => text(node).trim() === `Creation: ${choice.label}`).length,
          "the header keeps the choice unambiguous");
        const input = findInput(selected, "Observation text");
        assert.ok(input);
        input.type(`Note for ${project}`);
        const save = clickable(dialog.view.render(), "Save observation");
        assert.ok(save);
        await clickRow(dialog, save);
        assert.deepEqual(observationParams(h, "create"), { project, text: `Note for ${project}` });
        const change = clickable(dialog.view.render(), "Change Creation");
        assert.ok(change);
        await clickRow(dialog, change);
      }
    });
  }
});

test("Observation sidebar shows Creation labels from the overview and opens detail by ID", async () => {
  const h = await observationHost({ projectNames: { mill: "Waterworks" } });
  await h.tick(1_000);
  assert.deepEqual(operationCalls(h, "observation.overview")[0]?.params, {},
    "sidebar reads a cross-project overview snapshot");
  const tree = h.view.render();
  assert.match(text(tree), /Observations/);
  assert.equal(clickable(tree, "A fallen branch")?.tip, "A fallen branch · orchard",
    "the tooltip falls back to the unnamed project's ID");
  const row = clickable(tree, "A loose hinge");
  assert.ok(row, "overview note is actionable");
  assert.match(text(row), /Waterworks/, "the row uses its configured Creation name");
  assert.doesNotMatch(text(row), /\bmill\b/);
  assert.equal(row.tip, "A loose hinge · Waterworks");
  assert.equal(row.label, row.tip, "the accessible label identifies the named Creation too");
  assert.equal(operationCalls(h, "projects.list").length, 0, "overview labels need no extra inventory read");
  await row.click({}, h.cx);
  await h.settle();
  const overlay = h.calls.find(call => call.command === "overlay");
  assert.equal(overlay?.args?.kind, "dialog");
  assert.equal(overlay.args.props?.observationDialog, true);
  assert.equal(overlay.args.props?.project, "mill");
  assert.equal(overlay.args.props?.id, "obs-2");
  const dialog = await host({ ...h.state, creationProps: overlay.args.props }, overlay.args.mod);
  dialog.view.render();
  await dialog.tick();
  assert.match(text(dialog.view.render()), /Creation: Waterworks/);
  assert.deepEqual(operationCalls(h, "observation.get")[0]?.params, { project: "mill", id: "obs-2" },
    "opening a sidebar row fetches its current detail");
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
  const spaces = await host({ ...h.state, creationProps: find(h.state.layout, "spaces").content.props },
    "waystation-creations");
  spaces.view.render();
  await spaces.tick();
  assert.equal(clickable(spaces.view.render(), "+ Observation"), null);
});

function findInput(node, label) {
  if (!node?.items) return null;
  if (node.input && node.label === label) return node.input;
  return node.items.map(child => findInput(child, label)).find(Boolean) ?? null;
}

async function openObservationCapture(state, sidebar) {
  const section = find(state.layout, "observations").content;
  if (!sidebar) {
    sidebar = await host({ ...state, creationProps: section.props }, section.mod);
    sidebar.view.render();
    await sidebar.tick();
  }
  const add = clickable(sidebar.view.render(), "+ Observation");
  assert.ok(add, "the configured service enables capture");
  await add.click({}, sidebar.cx);
  const overlay = sidebar.calls.find(call => call.command === "overlay");
  assert.equal(overlay?.args?.kind, "dialog");
  // Herdr supplies the opened overlay ID to the dialog's props.
  return host({ ...state, creationProps: { ...overlay.args.props, overlay: "observation-dialog" } }, overlay.args.mod);
}

function operationCalls(h, operation) {
  return h.invocations.filter(call => call.operation === operation);
}

function remembers(h, folder) {
  return operationCalls(h, "creation.remember").map(call => call.params).filter(params => params.folder === folder);
}

// Model current Git identity explicitly; history alone does not prove it.
function identifyLocalOrchard(openFolder = repo.folder) {
  return ({ folder, machine, systemId }) =>
    folder === openFolder && machine === null && systemId === repo.systemId
      ? serviceResult({ project: repo.project, root: repo.folder })
      : serviceError("unregistered", "The live directory is not this registered repository.");
}

async function observationDialog({ conflict = false, listFailsOnce = false, title = "A fallen branch",
   failedDetail = false, onCloseOverlay, beforeCreate, firstWriteRefusal } = {}) {
  const invocations = [];
  let row = { id: "obs-1", project: "orchard", name: title,
    status: "observation", revision: "opaque:before" };
  let created = null;
  let failList = listFailsOnce;
  let rejectPatch = conflict;
  let refusal = firstWriteRefusal;
  const state = {
    liveCreations: true, agents: [], terminals: [], panes: [], spaces: [], layout: withService(linuxService),
    machines: [{ name: null, layout: "ready" }],
    onCloseOverlay,
    exec: serviceExec(linuxService, invocations, async ({ operation, params }) => {
      if (operation === "observation.overview") return serviceResult({ observations: [], total: 0 });
      if (operation === "projects.list") return serviceResult({ projects: ["orchard", "mill"] });
      if (operation === "observation.list") {
        if (failList) {
          failList = false;
          return serviceError("unavailable", "Temporary list failure");
        }
        const unavailable = failedDetail ? { ...row, id: "obs-unavailable", name: "A missing note",
          revision: "opaque:missing" } : null;
        return serviceResult({ observations: [row, unavailable, created].filter(item => item?.status === "observation") });
      }
      if (operation === "observation.get") {
        if (failedDetail && params.id === "obs-unavailable") {
          return serviceError("unavailable", "Observation temporarily unavailable");
        }
        return serviceResult(row);
      }
      if (refusal && ["observation.create", "observation.patch"].includes(operation)) {
        const { code, message } = refusal;
        refusal = null;
        return serviceError(code, message);
      }
      if (operation === "observation.create") {
        if (beforeCreate) await beforeCreate;
        created = { ...row, id: "obs-2", name: params.text, revision: "opaque:created" };
        return serviceResult(created);
      }
      if (operation === "observation.patch") {
        if (rejectPatch) {
          rejectPatch = false;
          row = { ...row, name: "Changed elsewhere", revision: "opaque:remote" };
          return serviceError("revision_conflict", "Changed elsewhere");
        }
        if (params.revision !== row.revision) return serviceError("revision_conflict", "Changed elsewhere");
        row = { ...row, name: params.text ?? row.name, status: params.status ?? row.status, revision: "opaque:after" };
        return serviceResult(row);
      }
      assert.fail(`Unexpected operation: ${operation}`);
    }),
  };
  const h = await openObservationCapture(state);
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

function observationParams(h, command) {
  const call = operationCalls(h, `observation.${command}`).at(-1);
  assert.ok(call, `Expected observation ${command}`);
  return call.params;
}

test("Observation capture sends literal text to the selected project without terminal effects", async () => {
  const h = await observationDialog();
  const draft = `  Maybe "retry" hides $error; $(literal) & [details]?  `;
  h.input().type(draft);
  await h.click("Save observation");
  assert.deepEqual(observationParams(h, "create"), { project: "orchard", text: draft });
  assert.deepEqual(h.calls, [], "capture must not invoke terminal or agent commands");
});

test("Definite Observation refusals preserve an editable draft without locking saves", async t => {
  for (const [command, code, message] of [
    ["create", "unregistered", "This Creation is no longer registered."],
    ["patch", "request_too_large", "The request exceeds the service limit."],
  ]) {
    await t.test(code, async () => {
      const h = await observationDialog({ firstWriteRefusal: { code, message } });
      if (command === "patch") await h.click("A fallen branch");
      const draft = "Draft that was refused";
      h.input().type(draft);
      await h.click("Save observation");
      const writes = () => operationCalls(h, `observation.${command}`).map(call => call.params.text);
      assert.deepEqual(writes(), [draft], "the refused write is not replayed automatically");
      assert.equal(h.input().value(), draft);
      assert.doesNotMatch(text(h.view.render()), /outcome is unknown/i);

      const edited = "Revised draft";
      h.input().type(edited);
      assert.equal(h.input().value(), edited, "the refused draft remains editable");
      const save = clickable(h.view.render(), "Save observation");
      assert.ok(save && !save.isDisabled, "a definite refusal must not lock the save control");
      await h.click("Save observation");
      assert.deepEqual(writes(), [draft, edited], "only the explicit retry sends the new text");
      assert.match(text(h.view.render()), /Observation saved/);
    });
  }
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
  assert.deepEqual(operationCalls(h, "observation.create"), [], "dismissal must not save");

  clickable(h.view.render(), "Save observation").click({}, h.cx);
  observationParams(h, "create");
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
  const overviewStarted = Promise.withResolvers();
  const delayedOverview = Promise.withResolvers();
  const sharedState = {};
  const win = { platform: "linux", active: true, visible: true };
  const configuredLayout = withService(linuxService);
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
    exec: serviceExec(linuxService, invocations, ({ operation, params }) => {
      if (operation === "observation.overview") {
        overviewReads++;
        if (overviewReads === 1) {
          overviewStarted.resolve();
          return delayedOverview.promise;
        }
        return serviceResult({ observations: saved ? [saved] : [], total: saved ? 1 : 0 });
      }
      if (operation === "projects.list") return serviceResult({ projects: ["orchard", "mill"] });
      if (operation === "observation.list") return serviceResult({ observations: saved ? [saved] : [] });
      if (operation === "observation.create") {
        saved = { id: "obs-2", project: "orchard", name: params.text,
          status: "observation", revision: "opaque:new" };
        return serviceResult(saved);
      }
      assert.fail(`Unexpected operation: ${operation}`);
    }),
  };
  const sidebar = await host({ ...state, creationProps: { part: "observation-sidebar" } }, "waystation-creations");
  sidebar.view.render();
  const initialTasks = sidebar.settle();
  let dialog;
  try {
    const dispatched = await Promise.race([overviewStarted.promise.then(() => true), initialTasks.then(() => false)]);
    assert.ok(dispatched, "the sidebar dispatched the initial snapshot after reading the profile");
    assert.equal(overviewReads, 1, "the initial snapshot is still in flight");

    dialog = await openObservationCapture(state, sidebar);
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
    assert.ok(sharedState["waystation.observations.changed"], "the successful save publishes an invalidation marker");
    assert.equal(overviewReads, 1, "the old response is still held when the save invalidates it");
  } finally {
    delayedOverview.resolve(serviceResult({ observations: [stale], total: 1 }));
    await initialTasks;
  }
  await sidebar.settle();
  assert.ok(overviewReads >= 2, "the sidebar rereads after the in-flight snapshot becomes stale");
  const output = text(sidebar.view.render());
  assert.match(output, /Freshly saved note/);
  assert.doesNotMatch(output, /Stale snapshot/);
  assert.deepEqual(sidebar.calls.map(call => call.command), ["overlay"]);
  assert.deepEqual(dialog.calls, []);
  assert.ok(invocations.every(call => call.on === null));
});

test("Observation edit, promotion and closure use the loaded opaque revision", async t => {
  for (const [action, field, value] of [
    ["Save observation", "text", "Edited $literally"],
    ["Promote to issue", "status", "open"],
    ["Close observation", "status", "closed"],
  ]) {
    await t.test(action, async () => {
      const h = await observationDialog();
      await h.click("A fallen branch");
      if (field === "text") h.input().type(value);
      await h.click(action);
      assert.deepEqual(observationParams(h, "patch"), {
        project: "orchard", id: "obs-1", revision: "opaque:before", [field]: value,
      });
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
  assert.equal(observationParams(h, "patch").revision, "opaque:before");
  assert.equal(h.input().value(), draft);
  const patches = operationCalls(h, "observation.patch").length;
  await h.click("Review latest");
  assert.ok(operationCalls(h, "observation.get").length >= 2,
    "review must reread the current observation");
  assert.equal(operationCalls(h, "observation.patch").length, patches,
    "review does not silently overwrite the latest observation");
});

test("A failed target detail load does not trap a clean observation draft", async () => {
  const h = await observationDialog({ failedDetail: true });
  await h.click("A fallen branch");
  assert.equal(h.input().value(), "A fallen branch", "the original detail begins clean");
  await h.click("A missing note");
  const reads = () => operationCalls(h, "observation.get");
  assert.equal(reads().at(-1).params.id, "obs-unavailable");

  const original = clickable(h.view.render(), "A fallen branch");
  assert.ok(original && !original.isDisabled,
    "a failed load from a clean detail must leave the original row available without retry or discard");
  await original.click({}, h.cx);
  await h.settle();
  assert.equal(reads().at(-1).params.id, "obs-1");
  assert.equal(reads().filter(call => call.params.id === "obs-unavailable").length, 1,
    "returning to the original row must not require a successful retry of the failed target");
  assert.equal(h.input().value(), "A fallen branch");
  assert.ok(!h.invocations.some(call => ["observation.create", "observation.patch"].includes(call.operation)),
    "navigation after a failed read must not write an observation");
  assert.deepEqual(h.calls, [], "navigation must not invoke terminal or agent actions");
});

test("Observation capture remains available when the selected project's list fails", async () => {
  const h = await observationDialog({ listFailsOnce: true });
  const initial = text(h.view.render());
  assert.doesNotMatch(initial, /\bno observations\b|\bno notes\b/i,
    "a failed read must not claim that existing observations are absent");
  assert.equal(operationCalls(h, "observation.list").length, 1);
  const draft = `Literal "$value" and $(not a shell)`;
  h.input().type(draft);
  await h.click("Save observation");
  assert.deepEqual(observationParams(h, "create"), { project: "orchard", text: draft });
  let output = text(h.view.render());
  const retry = clickable(h.view.render(), "Retry");
  if (retry) {
    await retry.click({}, h.cx);
    await h.settle();
    output = text(h.view.render());
  }
  const lists = operationCalls(h, "observation.list");
  for (const call of lists) assert.deepEqual(call.params, { project: "orchard" });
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
  assert.equal(observationParams(h, "get").id, "obs-1");
  assert.match(text(h.view.render()), /First line\s+Second line/,
    "detail must show the whole existing title");
  const save = clickable(h.view.render(), "Save observation");
  assert.ok(!save || save.isDisabled, "unsupported multiline text must not be offered as an editable save");
  await h.click("Close observation");
  assert.deepEqual(observationParams(h, "patch"), {
    project: "orchard", id: "obs-1", revision: "opaque:before", status: "closed",
  }, "a status-only transition must preserve the original title");
  assert.deepEqual(h.calls, []);
});

async function creationsHost({
  service = linuxService, checkouts = [], remote = [], known, resolveCheckout, rememberCheckout, identifyCheckout,
  window, now, onMachineList, storage, legacy = false, localId = repo.systemId, initialSpaces = [], projectNames,
  layoutOptions = { space_marks: "letter" }, shared, readTextFile, writeTextFile,
} = {}) {
  const invocations = [];
  const configured = withService(service);
  const creationProps = find(configured, "spaces").content.props;
  if (legacy) Object.assign(creationProps, { creationCli: "waystation", creationStore: "/tmp/store" });
  const adapter = serviceExec(service, invocations, ({ operation, params }) => {
    if (operation === "observation.overview") return serviceResult({ observations: [], total: 0 });
    if (operation === "projects.list") return serviceResult({ projects: service.project ? [service.project] : ["orchard", "mill"] });
    if (operation === "observation.list") return serviceResult({ observations: [] });
    if (operation === "creation.list") {
      assert.deepEqual(params, {});
      return serviceResult({ checkouts: known?.() ?? checkouts, projectNames });
    }
    if (operation === "creation.resolve" && resolveCheckout) return resolveCheckout(params);
    if (operation === "creation.remember") {
      return (params.folder !== "/scratch" ? rememberCheckout?.(params) : undefined) ??
        serviceError("unregistered", "This directory is not a Waystation repository.");
    }
    if (operation === "creation.identify" && identifyCheckout) return identifyCheckout(params);
    assert.fail(`Unexpected operation: ${operation}`);
  });
  const state = {
    liveCreations: true,
    layout: configured, creationProps,
    agents: [], terminals: [], panes: [],
    spaces: [nativeSpace("Ordinary shell", "/scratch"), ...initialSpaces],
    machines: [{ name: null, layout: "ready" }, ...remote.map(({ name }) => ({ name, layout: "ready" }))],
    remote, window, now, storage, layoutOptions, shared, readTextFile, writeTextFile,
    hc: args => {
      switch ([...args].filter(arg => arg !== "--json").join(" ")) {
        case "server status": return json({ core: { id: localId, name: "workstation" } });
        case "machine ls": {
          onMachineList?.();
          return json({ machines: state.remote });
        }
        default: throw new Error(`Unexpected hc command: ${args.join(" ")}`);
      }
    },
    exec: (file, args, options) => {
      if (file === "git") return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
      return adapter(file, args, options);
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

test("Creations with only obsolete local configuration still shows native Spaces without invoking Waystation", async () => {
  const { view, invocations } = await creationsHost({ service: null, legacy: true });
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

const localSettingsUrl = "https://workstation-waystation.example.test:8443";
const reinstalledUrl = "https://installer-default.example.test";
const settingsProject = repo.project;
const settingsScope = { project: settingsProject, projects: [settingsProject] };
const settingsTab = "settings-fixture-magazine";
const settingsPane = "settings-fixture-magazine-pane";
const settingsEpoch = Date.parse("2026-12-13T12:00:00Z");
const invalidPunycodeOrigin = "https://xn--a.test";
const settingsContent = variant => ({
  creation: `${variant} service checkout`,
  observation: `${variant} service observation`,
  wick: `${variant} service recommendation`,
  magazine: `${variant} service magazine`,
});

function settingsMagazine(title, number) {
  const editionId = `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const page = (storyId, pageId, text) => sealMagazinePage({
    scope: settingsScope, editionId, storyId, pageId,
    document: { version: 2, children: [{ type: "heading", text }] },
    evidence: { projects: [], issues: [], series: [] },
  });
  const descriptor = ({ pageId, digest }) => ({ pageId, digest, rendererVersion: 2 });
  const storyId = "field-notes";
  const cover = page(null, "cover", title);
  const story = page(storyId, "notes", "Field notes");
  const manifest = {
    version: 1, editionId, scope: settingsScope, publishedAt: settingsEpoch + number, title,
    cover: descriptor(cover),
    stories: [{ storyId, title: "Field notes", teaser: "Notes for this issue.", pages: [descriptor(story)] }],
  };
  return { manifest, pages: [cover, story] };
}

function settingsSession(profileHome, { files = new Map(), modStorage = new Map() } = {},
  { installerUrl = linuxService.url, intercept, emptyMagazine = false } = {}) {
  const installed = { ...linuxService, url: installerUrl, project: settingsProject };
  const configured = withService(installed);
  const wick = find(configured, "wick");
  wick.size.px = wick.min + 100;
  const calls = [], closedOverlays = [];
  const installerMagazine = settingsMagazine(settingsContent("Installer").magazine, 1);
  const savedMagazine = settingsMagazine(settingsContent("Saved").magazine, 2);
  const state = {
    appHome: profileHome, layout: configured, liveCreations: true, timeOrigin: settingsEpoch,
    shared: {},
    agents: [{ ...agent("settings-agent", "blocked", "Inspect the fixture checkout"), space: "settings-space" }],
    terminals: [], machines: [{ name: null, layout: "ready" }],
    spaces: [nativeSpace("settings-space", repo.folder, null, {
      active: true, tabs: [{ id: settingsTab, active: true, name: "Wick Magazine" }],
    })],
    panes: [{ pane: settingsPane, mod: "wick-dashboard", tab: settingsTab, terminal: null, focused: true }],
    hc: args => [...args].includes("status")
      ? json({ core: { id: repo.systemId, name: "fixture-workstation" } }) : json({ machines: [] }),
    onCloseOverlay: id => { closedOverlays.push(id); },
    readTextFile(path, options) {
      assert.equal(options?.on ?? null, null, "fixture reads are local");
      return path === orchardIconPath ? orchardIcon : files.get(path) ?? null;
    },
    writeTextFile(path, value, expected) {
      assert.ok(path.startsWith(`${profileHome}/`) && !path.split("/").includes(".."),
        "local settings may not write outside this profile");
      assert.equal(typeof value, "string");
      assert.equal(files.get(path) ?? null, expected ?? null);
      files.set(path, value);
      return null;
    },
    exec(file, args, options) {
      if (file === "git") return { code: 128, stdout: "", stderr: "not a fixture repository" };
      const { url } = JSON.parse(args.at(-1));
      return serviceExec({ ...installed, url }, calls, request => {
        assert.ok([installerUrl, localSettingsUrl].includes(url), `unexpected origin ${url}`);
        const { operation, params } = request;
        const content = settingsContent(url === localSettingsUrl ? "Saved" : "Installer");
        const observation = { id: "orchard-1", project: settingsProject,
          name: content.observation, status: "observation", revision: "fixture-rev" };
        const held = intercept?.(request);
        if (held !== undefined) return held;
        switch (operation) {
          case "creation.list": return serviceResult({
            checkouts: [repo], projectNames: { [settingsProject]: content.creation },
          });
          case "creation.identify": return params.folder === repo.folder
            ? serviceResult({ project: settingsProject, root: repo.folder })
            : serviceError("unregistered", "Not a fixture repository.");
          case "creation.remember": return serviceError("unregistered", "Not a fixture repository.");
          case "settings.get":
            assert.deepEqual(params, {});
            return serviceResult({ wickModel: "fixture/wick-default", canWrite: false });
          case "projects.list": return serviceResult({ projects: [settingsProject] });
          case "observation.overview": return overview(observation);
          case "observation.list": return serviceResult({ observations: [observation] });
          case "observation.get": return serviceResult(observation);
          case "wick.latest": return serviceResult({
            project: settingsProject, answer: { text: content.wick, issueIds: [] },
          });
          case "magazine.sweepGraphics": return serviceResult({});
          case "magazine.manifest": {
            const { manifest } = url === localSettingsUrl ? savedMagazine : installerMagazine;
            return serviceResult({ scope: settingsScope, manifest: emptyMagazine ? null : manifest });
          }
          case "magazine.page": {
            const { pages } = url === localSettingsUrl ? savedMagazine : installerMagazine;
            const page = pages.find(({ storyId, pageId }) => params.storyId === storyId && params.pageId === pageId);
            assert.ok(page, "the reader requests a published fixture page");
            assert.deepEqual(params, magazineAddress(page));
            return serviceResult(page);
          }
          default: assert.fail(`Unexpected operation: ${operation}`);
        }
      })(file, args, options);
    },
  };
  async function mount(id, overlay) {
    const content = overlay ?? (id === "magazine"
      ? { mod: "wick-dashboard", props: { tab: settingsTab, pane: settingsPane } }
      : find(configured, id).content);
    if (!modStorage.has(content.mod)) modStorage.set(content.mod, new Map());
    const creationProps = overlay ? { ...content.props, overlay: "fixture-overlay" } : content.props;
    return host({ ...state, storage: modStorage.get(content.mod), creationProps }, content.mod);
  }
  return { state, installed, files, modStorage, calls, closedOverlays, mount };
}

function settingsAction(tree, label) {
  return elements(tree, node => node.click && (label.test(node.label ?? "") || label.test(text(node)))).at(-1);
}

async function openSettings(session, sidebar) {
  const action = settingsAction(sidebar.view.render(), /^Waystation settings$/i);
  assert.ok(action, "Creations offers Waystation settings");
  assert.match(action.label ?? "", /^Waystation settings$/i, "name the settings action for assistive technology");
  assert.ok(action.tabStop && !action.isDisabled, "the settings action is keyboard reachable");
  const before = sidebar.calls.length;
  await clickRow(sidebar, action);
  const opened = sidebar.calls.slice(before);
  assert.deepEqual(opened.map(({ command, args }) => [command, args?.kind]), [["overlay", "dialog"]],
    "opening settings only opens a Herdr dialog");
  const dialog = await session.mount(null, opened[0].args);
  await visit(dialog, 2);
  return dialog;
}

function settingsInput(dialog) {
  const tree = dialog.view.render();
  const input = elements(tree, node => node.input && /Waystation service URL/i.test(node.label ?? "")).at(-1);
  assert.ok(input, "the URL input has an accessible Waystation service URL label");
  return input.input;
}

const saveUrlLabel = /^Save(?: (?:local )?URL| settings)?$/i;
const saveModelLabel = /^Save (?:Wick )?model$/i;

async function saveSettings(dialog, value) {
  settingsInput(dialog).type(value);
  const save = settingsAction(dialog.view.render(), saveUrlLabel);
  assert.ok(save && !save.isDisabled, "an HTTPS origin can be saved");
  await clickRow(dialog, save);
}

async function openSettingsConsumer(session, sidebar, label) {
  const row = clickable(sidebar.view.render(), label);
  assert.ok(row, `expected a row for ${label}`);
  const before = sidebar.calls.length;
  await clickRow(sidebar, row);
  const opened = sidebar.calls.slice(before).find(call => call.command === "overlay");
  assert.equal(opened?.args.kind, "dialog");
  const dialog = await session.mount(null, opened.args);
  assert.ok(text(await visit(dialog)).includes(label), `the detail dialog shows ${label}`);
  return dialog;
}

test("Local Waystation settings names its scope, rejects invalid HTTPS origins, and cancels without applying", async () => {
  const session = settingsSession(profile);
  const sidebar = await session.mount("spaces");
  await visit(sidebar);
  const dialog = await openSettings(session, sidebar);
  const description = text(dialog.view.render());
  assert.match(description, /Waystation settings/i);
  assert.match(description, /Waystation service URL/i, "the field has a visible label as well");
  assert.match(description, /\blocal\b|only (?:on|for|to) this/i);
  assert.match(description, /Herdr|installation|profile/i);
  assert.equal(settingsInput(dialog).value(), linuxService.url, "initially show the installer default");
  const writesBefore = [...session.files];
  const storageBefore = [...session.modStorage.values()].map(storage => [...storage]);
  for (const invalid of [
    "http://fixture.example.test", "https://name:password@fixture.example.test",
    "https://fixture.example.test/service", "https://fixture.example.test/?tenant=test",
    "https://fixture.example.test/#section", "https://fixture.example.test:70000",
    "https://fixture.example.test:0", "https://fixture.example.test:000000",
    invalidPunycodeOrigin,
  ]) {
    settingsInput(dialog).type(invalid);
    const tree = dialog.view.render();
    const save = settingsAction(tree, saveUrlLabel);
    if (save && !save.isDisabled) await clickRow(dialog, save);
    assert.match(text(dialog.view.render()), /HTTPS.*(?:origin|URL)|(?:origin|URL).*HTTPS/i,
      `explain how to fix an invalid origin: ${invalid}`);
    assert.equal(settingsInput(dialog).value(), invalid, "keep the draft editable");
    assert.deepEqual(session.closedOverlays, [], "invalid drafts cannot close the editor");
    assert.deepEqual([...session.files], writesBefore, "invalid drafts do not write profile files");
    assert.deepEqual([...session.modStorage.values()].map(storage => [...storage]), storageBefore,
      "invalid drafts do not write profile storage");
  }
  settingsInput(dialog).type(localSettingsUrl);
  const cancel = settingsAction(dialog.view.render(), /^Cancel$/i);
  assert.ok(cancel && !cancel.isDisabled, "Cancel is available without committing a valid draft");
  await clickRow(dialog, cancel);
  const reopened = await openSettings(session, sidebar);
  assert.equal(settingsInput(reopened).value(), linuxService.url, "neither invalid nor canceled drafts become effective");
  assert.ok(session.calls.length > 0);
  assert.ok(session.calls.every(({ url }) => url === linuxService.url));
});

test("Local Waystation settings survives restart and a new installer default, without affecting another profile", async () => {
  const files = new Map();
  const launch = settingsSession(profile, { files });
  const sidebar = await launch.mount("spaces");
  await visit(sidebar);
  await saveSettings(await openSettings(launch, sidebar), localSettingsUrl);
  assert.deepEqual(find(launch.state.layout, "spaces").content.props.waystationService, launch.installed,
    "saving cannot mutate the installer-owned adapter, pin, or default URL");

  const restarted = settingsSession(profile, { files, modStorage: launch.modStorage }, { installerUrl: reinstalledUrl });
  const otherProfile = settingsSession(`${profile}-other`, { files }, { installerUrl: reinstalledUrl });
  for (const [session, expectedUrl] of [[restarted, localSettingsUrl], [otherProfile, reinstalledUrl]]) {
    // Start the Magazine reader before the Creations view. A startup coordination
    // path may defer requests, but must not send to an obsolete installer URL.
    const magazine = await session.mount("magazine");
    magazine.view.render();
    await magazine.tick();
    const owner = await session.mount("spaces");
    await visit(owner);
    await visit(magazine);
    assert.ok(session.calls.some(({ operation }) => operation === "magazine.manifest"), "Magazine reads on restart");
    assert.ok(session.calls.some(({ operation }) => operation === "creation.list"), "Creations reads on restart");
    assert.deepEqual([...new Set(session.calls.map(({ url }) => url))], [expectedUrl]);
    assert.equal(settingsInput(await openSettings(session, owner)).value(), expectedUrl);
    assert.deepEqual(find(session.state.layout, "spaces").content.props.waystationService, session.installed);
  }
});

test("Local Waystation settings does not dispatch from a malformed stored preference", async () => {
  const files = new Map([[profilePreferencePath, JSON.stringify([invalidPunycodeOrigin, null])]]);
  const session = settingsSession(profile, { files });
  const panels = await Promise.all(["spaces", "observations", "wick", "magazine"].map(id => session.mount(id)));
  await Promise.all(panels.map(panel => visit(panel)));
  assert.deepEqual(session.calls, [], "a present but invalid origin must not dispatch to itself or the installer fallback");
});

test("Local Waystation settings persists the unchanged installer URL without replaying an uncertain Creations write", async () => {
  const pendingFolder = "/checkout/pending-settings";
  const session = settingsSession(profile, {}, {
    intercept({ operation, params }) {
      if (operation === "creation.remember" && params.folder === pendingFolder) {
        return serviceError("write_outcome_unknown", "The checkout write was dispatched but not confirmed.");
      }
    },
  });
  const sidebar = await session.mount("spaces");
  await visit(sidebar);
  session.state.spaces.push(nativeSpace("pending-settings", pendingFolder, null, { name: "Pending settings checkout" }));
  await visit(sidebar);
  const attempts = () => session.calls.filter(({ operation, params }) =>
    operation === "creation.remember" && params.folder === pendingFolder);
  assert.equal(attempts().length, 1, "the open Space has an uncertain write before the first Save");
  assert.equal(session.files.has(profilePreferencePath), false, "the installer URL is still implicit");

  const dialog = await openSettings(session, sidebar);
  assert.equal(settingsInput(dialog).value(), linuxService.url);
  await saveSettings(dialog, linuxService.url);
  assert.equal(JSON.parse(session.files.get(profilePreferencePath))[0], linuxService.url,
    "the first Save persists even an unchanged effective origin");
  assert.deepEqual(find(session.state.layout, "spaces").content.props.waystationService, session.installed);

  const before = session.calls.length;
  await sidebar.tick(31_000);
  const tree = await visit(sidebar);
  assert.ok(session.calls.slice(before).some(({ operation }) => operation === "creation.list"),
    "inventory ran again while the Space remained open");
  assert.ok(actionableRows(tree, "Pending settings checkout").some(row => row.down.right),
    "the native Space remains available");
  assert.equal(attempts().length, 1, "persisting the same authority cannot reissue an uncertain write");
});

test("Local Waystation settings does not replay an uncertain Creations write on returning to an earlier origin", async () => {
  const pendingFolder = "/checkout/uncertain-round-trip";
  const session = settingsSession(profile, {}, {
    intercept({ operation, params }) {
      if (operation === "creation.remember" && params.folder === pendingFolder) {
        return serviceError("write_outcome_unknown", "The checkout write was dispatched but not confirmed.");
      }
    },
  });
  const sidebar = await session.mount("spaces");
  await visit(sidebar);
  session.state.spaces.push(nativeSpace("uncertain-round-trip", pendingFolder, null, { name: "Round-trip checkout" }));
  await visit(sidebar);
  const attemptsAtA = () => session.calls.filter(({ operation, url, params }) =>
    operation === "creation.remember" && url === linuxService.url && params.folder === pendingFolder);
  assert.equal(attemptsAtA().length, 1, "the original authority has an uncertain write before leaving it");

  for (const origin of [localSettingsUrl, linuxService.url]) {
    const before = session.calls.length;
    await saveSettings(await openSettings(session, sidebar), origin);
    const tree = await visit(sidebar);
    assert.ok(session.calls.slice(before).some(({ operation, url }) => operation === "creation.list" && url === origin),
      `Creations actually loads inventory at ${origin}`);
    assert.ok(actionableRows(tree, "Round-trip checkout").some(row => row.down.right),
      "the same native Space stays open throughout the round trip");
  }
  await sidebar.tick(31_000);
  assert.equal(attemptsAtA().length, 1, "returning to A cannot reissue its uncertain write");
});

for (const [name, installerUrl] of [
  ["zero-padded port", "https://waystation.fixture.invalid:000443"],
  ["empty port", "https://waystation.fixture.invalid:"],
]) {
  test(`Local Waystation settings routes the installed HTTPS fallback in Creations and Wick Magazine: ${name}`, async () => {
    const session = settingsSession(profile, {}, { installerUrl });
    const [creations, magazine] = await Promise.all(["spaces", "magazine"].map(id => session.mount(id)));
    const [creationTree, magazineTree] = await Promise.all([visit(creations), visit(magazine)]);
    const expected = settingsContent("Installer");
    assert.ok(text(creationTree).includes(expected.creation), "Creations loads the installed origin");
    assert.ok(text(magazineTree).includes(expected.magazine), "Wick Magazine loads the same installed origin");
    for (const operation of ["creation.list", "magazine.manifest", "magazine.page"]) {
      assert.deepEqual([...new Set(session.calls.filter(call => call.operation === operation).map(call => call.url))],
        [installerUrl], `${operation} uses the same origin spelling as the installed adapter`);
    }
    assert.equal(session.files.has(profilePreferencePath), false, "the installed fallback needs no saved preference");
  });
}

test("Local Waystation settings retargets live consumers and discards late results from the old URL", async () => {
  const lateObservation = Promise.withResolvers();
  const lateMagazine = Promise.withResolvers();
  const old = settingsContent("Installer");
  const current = settingsContent("Saved");
  let oldOverviewReads = 0, oldMagazineReads = 0;
  const session = settingsSession(profile, {}, {
    intercept({ url, operation, params }) {
      if (url !== linuxService.url) return;
      if (operation === "observation.overview" && ++oldOverviewReads > 1) return lateObservation.promise;
      if (operation === "magazine.manifest" && !params.editionId && ++oldMagazineReads > 1) return lateMagazine.promise;
    },
  });
  const [creations, observations, wick, magazine, activity] = await Promise.all(
    ["spaces", "observations", "wick", "magazine", "agents"].map(id => session.mount(id)),
  );
  const panels = [[creations, "creation"], [observations, "observation"], [wick, "wick"], [magazine, "magazine"]];
  const activityRow = () => clickable(activity.view.render(), "Inspect the fixture checkout");
  await visit(creations);
  await Promise.all([visit(observations), visit(wick)]);
  const checkLatest = clickable(await visit(magazine), "Check for a newer issue");
  assert.ok(checkLatest && !checkLatest.isDisabled, "Magazine can check for a newer issue");
  await checkLatest.click({}, magazine.cx);
  assert.equal(oldMagazineReads, 2, "hold the Magazine lookup from the old URL in flight");
  for (const [panel, key] of panels) assert.ok(text(panel.view.render()).includes(old[key]), `fixture renders old ${key}`);
  assert.ok(markImages(activityRow()).length, "fixture renders an Activity icon from the old authority");
  const oldWickDialog = await openSettingsConsumer(session, wick, old.wick);
  const oldObservationDialog = await openSettingsConsumer(session, observations, old.observation);
  await observations.tick(30_000, { settleTasks: false });
  assert.equal(oldOverviewReads, 2, "hold an Observations refresh from the old URL in flight");
  const oldObservation = clickable(observations.view.render(), old.observation);
  assert.ok(oldObservation);

  let beforeSave;
  try {
    const dialog = await openSettings(session, creations);
    beforeSave = session.calls.length;
    await saveSettings(dialog, localSettingsUrl);
    for (const [panel, key] of panels) assert.ok(!text(panel.view.render()).includes(old[key]), `hide stale ${key}`);
    assert.deepEqual(markImages(activityRow()), [], "Activity cannot keep an icon scoped to the old URL");
    assert.ok(!text(oldWickDialog.view.render()).includes(old.wick), "an open Wick dialog cannot expose the old answer");
    assert.ok(!text(oldObservationDialog.view.render()).includes(old.observation),
      "an open Observation dialog cannot expose the old observation");
    const oldActions = observations.calls.length;
    await oldObservation.click({}, observations.cx);
    assert.equal(observations.calls.length, oldActions, "the obsolete row cannot open a dialog");
  } finally {
    lateObservation.resolve(overview({
      id: "orchard-2", project: settingsProject, name: "Late old observation", status: "observation", revision: "old",
    }));
    lateMagazine.resolve(serviceResult({
      scope: settingsScope, manifest: settingsMagazine("Late old magazine", 3).manifest,
    }));
    await Promise.all([observations.settle(), magazine.settle()]);
  }
  assert.doesNotMatch(text(observations.view.render()), /Late old observation/);
  assert.doesNotMatch(text(magazine.view.render()), /Installer service magazine|Open newer issue/i);
  for (const [panel, key] of panels) {
    const tree = await visit(panel);
    assert.ok(text(tree).includes(current[key]), `display ${key} from the saved URL`);
    assert.ok(!text(tree).includes(old[key]), `late replies cannot restore old ${key}`);
    assert.doesNotMatch(text(tree), /Late old observation|Late old magazine|Open newer issue/i);
  }
  await openSettingsConsumer(session, wick, current.wick);
  await openSettingsConsumer(session, observations, current.observation);
  assert.deepEqual([...new Set(session.calls.slice(beforeSave).map(({ url }) => url))], [localSettingsUrl]);
  assert.deepEqual(find(session.state.layout, "spaces").content.props.waystationService, session.installed);
});

const modelA = "fixture/wick-original";
const modelB = "fixture/wick-other-service";
const modelDraft = "fixture/wick-new";

function sharedSettingsRequests(session, operation) {
  return session.calls.filter(call => call.operation === `settings.${operation}`)
    .map(({ url, params }) => ({ url, params }));
}

function wickModelField(tree) {
  return elements(tree, node => node.input && /^Wick model$/i.test(node.label ?? "")).at(-1);
}

function assertShownWickModel(dialog, value) {
  const tree = dialog.view.render();
  assert.match(text(tree), /Wick model/i, "the shared setting has a visible label");
  const field = wickModelField(tree);
  if (field) assert.equal(field.input.value(), value);
  else assert.ok(text(tree).includes(value), "the read-only model is visible as text");
}

function draftWickModel(dialog, value) {
  const field = wickModelField(dialog.view.render());
  assert.ok(field && !field.isDisabled, "an authorized user can edit the accessible Wick model field");
  field.input.type(value);
  const save = settingsAction(dialog.view.render(), saveModelLabel);
  assert.ok(save && !save.isDisabled, "the model has its own enabled Save action");
  return save;
}

function sharedModelSession({ canWrite = true } = {}) {
  const models = new Map([[linuxService.url, modelA], [localSettingsUrl, modelB]]);
  return settingsSession(profile, {}, {
    intercept({ url, operation, params }) {
      if (operation === "settings.get") {
        assert.deepEqual(params, {});
        return serviceResult({ wickModel: models.get(url), canWrite });
      }
      if (operation === "settings.update") {
        assert.ok(canWrite, "the dialog may not dispatch a write without permission");
        assert.deepEqual(params, { wickModel: params.wickModel });
        assert.equal(typeof params.wickModel, "string");
        models.set(url, params.wickModel);
        return serviceResult({ wickModel: models.get(url), canWrite });
      }
    },
  });
}

test("Shared Wick model settings display the named authority and save separately from the local URL", async () => {
  const session = sharedModelSession();
  const sidebar = await session.mount("spaces");
  await visit(sidebar);
  const dialog = await openSettings(session, sidebar);
  const tree = dialog.view.render();
  const description = text(tree);
  assert.match(description, /\blocal\b.*(?:Herdr|profile|installation)|only (?:on|for|to) this/i);
  assert.match(description, /\bshared\b|all (?:users|clients)|everyone/i, "explain that the model is shared");
  assert.ok(description.includes(linuxService.url), "name the active service that receives shared changes");
  assertShownWickModel(dialog, modelA);
  assert.ok(sharedSettingsRequests(session, "get").some(call => call.url === linuxService.url));
  assert.ok(sharedSettingsRequests(session, "get").every(({ params }) => Object.keys(params).length === 0));

  settingsInput(dialog).type(localSettingsUrl);
  const modelSave = draftWickModel(dialog, modelDraft);
  const urlSave = settingsAction(dialog.view.render(), saveUrlLabel);
  assert.ok(urlSave && !urlSave.isDisabled, "the local URL draft has a separate Save action");
  assert.notEqual(urlSave.click, modelSave.click);
  await clickRow(dialog, modelSave);
  assert.deepEqual(sharedSettingsRequests(session, "update"), [{ url: linuxService.url, params: { wickModel: modelDraft } }],
    "send the model to the active authority, not to the URL draft");
  assert.equal(session.files.has(profilePreferencePath), false, "saving the shared model cannot save the local URL draft");
  const reopened = await openSettings(session, sidebar);
  assertShownWickModel(reopened, modelDraft);
  assert.equal(settingsInput(reopened).value(), linuxService.url, "the local preference did not change");
});

test("Shared Wick model settings respect read-only capability without asking for credentials", async () => {
  const session = sharedModelSession({ canWrite: false });
  const sidebar = await session.mount("spaces");
  await visit(sidebar);
  const dialog = await openSettings(session, sidebar);
  const tree = dialog.view.render();
  assertShownWickModel(dialog, modelA);
  assert.match(text(tree), /read[- ]only|not (?:authorized|permitted)|permission|cannot (?:edit|change)/i);
  const field = wickModelField(tree);
  assert.ok(!field || field.isDisabled, "a read-only result cannot enable model input");
  const save = settingsAction(tree, saveModelLabel);
  assert.ok(!save || save.isDisabled, "a read-only result cannot enable model saving");
  const inputs = elements(tree, item => Object.hasOwn(item, "input"));
  assert.ok(inputs.some(node => /Waystation service URL/i.test(node.label ?? "")),
    "the local URL remains an actual input in the read-only shared dialog");
  for (const node of inputs) {
    assert.match(node.label ?? "", /^(?:Wick model|.*Waystation service URL.*)$/i, "there is no credential input");
  }
  assert.deepEqual(sharedSettingsRequests(session, "update"), []);
});

test("Shared Wick model settings errors do not block saving a local URL", async t => {
  for (const [name, failure] of [
    ["offline", { code: 1, stdout: "", stderr: "fixture transport disconnected" }],
    ["service error", serviceError("unavailable", "fixture shared setting unavailable")],
  ]) {
    await t.test(name, async () => {
      const session = settingsSession(profile, {}, {
        intercept: ({ operation }) => operation === "settings.get" ? failure : undefined,
      });
      const sidebar = await session.mount("spaces");
      await visit(sidebar);
      const dialog = await openSettings(session, sidebar);
      assert.ok(sharedSettingsRequests(session, "get").some(({ url }) => url === linuxService.url), "exercise the failed read");
      const tree = dialog.view.render();
      assert.match(text(tree), /unavailable|offline|could(?: not|n.t)|failed|unable/i, "show a shared-service read error");
      assert.ok(!wickModelField(tree) || wickModelField(tree).isDisabled);
      await saveSettings(dialog, localSettingsUrl);
      assert.equal(JSON.parse(session.files.get(profilePreferencePath))[0], localSettingsUrl);
      assert.deepEqual(sharedSettingsRequests(session, "update"), [], "saving the local URL never writes the shared model");
    });
  }
});

test("Shared Wick model settings cannot save a stale editor after the local authority changes", async () => {
  const session = sharedModelSession();
  const sidebar = await session.mount("spaces");
  await visit(sidebar);
  const stale = await openSettings(session, sidebar);
  assertShownWickModel(stale, modelA);
  const staleSave = draftWickModel(stale, "fixture/stale-draft");
  await saveSettings(await openSettings(session, sidebar), localSettingsUrl);

  // An event already queued from the old frame must be guarded even before
  // the old editor has described a new frame under the changed authority.
  await clickRow(stale, staleSave);
  assert.deepEqual(sharedSettingsRequests(session, "update"), [], "do not send the stale draft to either authority");
  const fresh = await openSettings(session, sidebar);
  assertShownWickModel(fresh, modelB);
  assert.ok(text(fresh.view.render()).includes(localSettingsUrl));
  await clickRow(fresh, draftWickModel(fresh, modelDraft));
  assert.deepEqual(sharedSettingsRequests(session, "update"), [{ url: localSettingsUrl, params: { wickModel: modelDraft } }],
    "a freshly loaded editor can save to the new active service");
});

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

async function wickHost({
  configured = true, includeUnmappedProject = false, legacy = false, latestIssueDates = new Map(), projectNames, answerText = {},
} = {}) {
  const configuredLayout = withService(configured ? linuxService : null);
  const spaces = find(configuredLayout, "spaces");
  if (legacy) Object.assign(spaces.content.props, {
    creationCli: "/opt/waystation", creationStore: "/tmp/store", wickSocket: "/tmp/waystation.sock",
  });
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
      text: answerText[repo.project] ?? [
        wickOpening, `Start with ${wickIssue}. The old reference ${wickUnresolved} is not needed.`,
        ...Array.from({ length: 24 }, (_, i) => `Inspection point ${i + 1}: Check the young branches for signs of damage.`),
        wickEnding,
      ].join("\n\n"),
      issueIds: [wickIssue],
    }],
    ["mill", {
      text: answerText.mill ?? [wickProse, ...Array(24).fill("Set aside a sample and compare its color and texture."),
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
      const service = spaces.content.props.waystationService;
      return serviceExec(service, invocations, ({ url, operation, params }) => {
        const isOriginal = url === linuxService.url;
        if (operation === "projects.list") {
          assert.deepEqual(params, {});
          return serviceResult({
            projects: isOriginal ? [...registered].sort() : [repo.project],
            projectNames: isOriginal ? projectNames : undefined,
          });
        }
        const { project } = params;
        assert.ok(registered.includes(project), "Wick reads use registered project scope");
        if (operation === "wick.latest") {
          assert.deepEqual(params, { project });
          return serviceResult({
            project, answer: isOriginal ? answers.get(project) ?? null : null,
            latestIssueCreatedAt: isOriginal ? latestIssueDates.get(project) ?? null : null,
          });
        }
        if (operation === "wick.issue") {
          const issue = issueDetails.get(project);
          assert.ok(issue, "details are only available for approved issues in scope");
          assert.deepEqual(params, { project, id: issue.id });
          return serviceResult(issue);
        }
        assert.fail(`Unexpected operation: ${operation}`);
      })(file, args, options);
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

const wickReaderHome = "/fixture/Wick Reader's Home";
const wickLatestHtml = `${wickReaderHome}/.local/share/wick/latest.html`;

function wickReaderExec(exec, {
  published = false, launches = [],
  open = () => ({ code: published ? 0 : 2, stdout: "", stderr: "" }),
} = {}) {
  return async (file, args, options) => {
    if (file === "/usr/bin/test") {
      assert.deepEqual([...args], ["-f", wickLatestHtml]);
      assert.equal(options?.on ?? null, null, "look up the edition on the desktop host");
      return { code: published ? 0 : 1, stdout: "", stderr: "" };
    }
    if (file === "/usr/bin/xdg-open") {
      launches.push({ file, args: [...args], on: options?.on ?? null });
      return open();
    }
    return exec(file, args, options);
  };
}

async function wickReaderSidebar(state, standalone) {
  const configured = withService(linuxService);
  const { mod, props } = find(configured, "wick").content;
  const sidebar = await host({
    ...state,
    home: wickReaderHome, layout: configured, creationProps: props, liveCreations: true,
    agents: [], terminals: [],
    exec: wickReaderExec(serviceExec(linuxService, [], ({ operation }) => {
      assert.equal(operation, "projects.list");
      return serviceResult({ projects: [] });
    }), standalone),
  }, mod);
  await sidebar.settle();
  return sidebar;
}

const magazineProbeKey = spaceId => `waystation.wick-magazine-probe.v1:${spaceId}`;

test("the Wick reader control shows an open book and a Read Wick tooltip beside What's next?", async () => {
  const space = nativeSpace("local/wick", "/fixture/local", null, { active: true });
  const sidebar = await wickReaderSidebar({
    spaces: [space], machines: [{ name: null, layout: "ready" }],
  });
  const panel = sidebar.view.render();
  const [action] = actionableRows(panel, "Wick Magazine");
  assert.ok(action && action.tabStop && !action.isDisabled, "the reader has an enabled keyboard-reachable control");
  assert.equal(action.tip, "Read Wick");
  assert.equal(text(action).trim(), "", "the control has no visible letter or text");
  assert.deepEqual(elements(action, node => typeof node.svgPath === "string").map(node => node.svgPath),
    ["mods/waystation-creations/icons/book-open.svg"], "the control renders the open-book SVG");
  const [heading] = actionableRows(panel, "What's next?");
  assert.ok(heading && heading !== action, "What's next? keeps its own fold control");
});

test("the default collapsed wide Linux Wick panel offers the local archive without a service", async () => {
  const { mod, props } = find(layout, "wick").content;
  const sidebar = await host({
    creationProps: props, liveCreations: true, agents: [], terminals: [], spaces: [], machines: [],
    window: { platform: "linux", active: true, visible: true },
  }, mod);
  await sidebar.settle();
  const panel = sidebar.view.render();
  const [fold] = elements(panel, node => node.label === "Expand What's next?");
  assert.ok(fold?.isDisabled, "the default Wick panel is collapsed and cannot expand without a service");
  assert.ok(text(fold).includes("What's next?"), "the sidebar is wide enough to show the heading text");

  const [archive] = elements(panel, node => node.label?.toLowerCase() === "wick archive");
  const [reader] = elements(panel, node => node.tip === "Read Wick");
  assert.ok(archive?.click && archive.tabStop && !archive.isDisabled, "the archive is keyboard-reachable");
  assert.ok(reader?.click && reader.tabStop && !reader.isDisabled, "Read Wick remains keyboard-reachable");
  assert.ok(elements(panel, node => node.items.includes(reader) && node.items.includes(archive)).length,
    "the archive sits beside Read Wick in the collapsed header");
});

test("the Wick archive lists dated local editions newest first and opens the selected edition", async () => {
  const expanded = structuredClone(layout);
  const wick = find(expanded, "wick");
  wick.size.px = wick.min + 100;
  const space = nativeSpace("remote/wick", "/fixture/remote", "remote", { active: true });
  const editionsDir = `${wickReaderHome}/.local/share/wick/editions`;
  const listings = [];
  const launches = [];
  const state = {
    liveCreations: true, layout: expanded, home: wickReaderHome, agents: [], terminals: [],
    spaces: [space], machines: [{ name: "remote", layout: "ready" }],
    exec: async (file, args, options) => {
      if (file === "/usr/bin/find") {
        listings.push({ args: [...args], on: options?.on });
        return { code: 0, stdout: "2026-11-30.html\n2026-12-19.html\n2026-12-01.html\n", stderr: "" };
      }
      if (file === "/usr/bin/xdg-open") {
        launches.push({ args: [...args], on: options?.on });
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected command: ${file}`);
    },
  };
  const sidebar = await host({ ...state, creationProps: wick.content.props }, wick.content.mod);
  await sidebar.settle();
  const panel = sidebar.view.render();
  const [archive] = elements(panel, node => node.label?.toLowerCase() === "wick archive");
  const [reader] = elements(panel, node => node.tip === "Read Wick");
  assert.ok(archive?.click && archive.tabStop && !archive.isDisabled, "the archive is keyboard-reachable");
  assert.ok(reader?.click && reader.tabStop && !reader.isDisabled, "Read Wick remains available");
  assert.ok(elements(panel, node => node.items.includes(reader) && node.items.includes(archive)).length,
    "the archive and Read Wick share the section header");

  await clickRow(sidebar, archive);
  assert.deepEqual(sidebar.calls.map(call => call.command), ["overlay"], "open a picker without navigating the remote Space");
  const { mod, props } = sidebar.calls[0].args;
  const picker = await host({ ...state, creationProps: { ...props, overlay: "wick-archive-dialog" } }, mod);
  await picker.settle();
  const tree = picker.view.render();
  assert.equal(listings.length, 1, "read the local archive when opening the picker");
  const [{ args, on }] = listings;
  assert.equal(on, null, "list editions on the desktop host");
  assert.equal(args[0], editionsDir, "keep the editions directory in one argument");
  for (const [flag, value] of [["-maxdepth", "1"], ["-type", "f"], ["-printf", "%f\n"]]) {
    assert.ok(args.includes(flag), `expected find's ${flag} option`);
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
  assert.deepEqual(launches, [], "opening the picker does not launch the browser");
  const day = node => /\b\d{4}-\d{2}-\d{2}\b/u.exec(`${node.label ?? ""} ${text(node)}`)?.[0];
  const editions = elements(tree, node => node.click && day(node));
  assert.deepEqual(editions.map(day), ["2026-12-19", "2026-12-01", "2026-11-30"]);

  await clickRow(picker, editions[1]);
  assert.deepEqual(launches, [{ args: [`${editionsDir}/2026-12-01.html`], on: null }],
    "selection opens the exact dated file locally, not latest.html");
});

test("Wick Magazine opens the local latest HTML in one click from a remote space", async t => {
  for (const layout of ["ready", "loading"]) {
    await t.test(layout, async () => {
      const space = nativeSpace("remote/wick", "/fixture/remote", "remote", { active: true });
      const launches = [];
      const shared = {};
      const sidebar = await wickReaderSidebar({
        spaces: [space], machines: [{ name: "remote", layout }], shared,
      }, { published: true, launches });
      const [action] = actionableRows(sidebar.view.render(), "Wick Magazine");
      assert.ok(action, "the sidebar offers a Wick Magazine action");
      assert.deepEqual(launches, [], "rendering the sidebar must not open the browser");

      await clickRow(sidebar, action);
      assert.deepEqual(launches, [{ file: "/usr/bin/xdg-open", args: [wickLatestHtml], on: null }],
        "one click launches the local opener with the home-relative edition as a single argument");
      assert.equal(action.isDisabled, false, "the desktop opener does not require a ready remote layout");
      assert.equal(action.tabStop, true);
      assert.deepEqual(sidebar.calls, [], "do not open a picker, native tab, or terminal");
      assert.equal(shared[magazineProbeKey(space.id)], undefined, "the local opener does not wait for a native reader");
    });
  }
});

test("Wick Magazine reports a failed browser opener without native navigation", async t => {
  for (const [failure, open] of [
    ["nonzero exit", () => ({ code: 4, stdout: "", stderr: "Desktop opener failed" })],
    ["startup error", () => { throw new Error("Desktop opener could not start"); }],
  ]) {
    await t.test(failure, async () => {
      const space = nativeSpace("local/wick", "/fixture/local", null, { active: true });
      const launches = [];
      const shared = {};
      const sidebar = await wickReaderSidebar({
        spaces: [space], machines: [{ name: null, layout: "ready" }], shared,
      }, { published: true, launches, open });
      const [action] = actionableRows(sidebar.view.render(), "Wick Magazine");
      assert.ok(action && !action.isDisabled);

      await clickRow(sidebar, action);
      assert.equal(launches.length, 1, "try the browser opener once");
      assert.equal(sidebar.notifications.length, 1, "show exactly one notification");
      const [notification] = sidebar.notifications;
      assert.equal(notification.level, "error");
      assert.match(`${notification.title} ${notification.body ?? ""}`, /wick/i);
      assert.deepEqual(sidebar.calls, [], "opening the browser failed, so leave Herdr navigation alone");
      assert.equal(shared[magazineProbeKey(space.id)], undefined, "do not start native fallback");
    });
  }
});

async function acknowledgeMagazineProbe(sidebar, shared, spaceId) {
  const key = magazineProbeKey(spaceId);
  const request = shared[key];
  assert.equal(request?.phase, "probe", "the sidebar requests proof from the installed reader");
  assert.match(request.nonce, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
  assert.ok(Number.isSafeInteger(request.expiresAt));
  // Model the separate reader runtime replying after the click. Its real
  // observer is independently exercised in wick-magazine.test.mjs.
  shared[key] = { phase: "ready", nonce: request.nonce, expiresAt: request.expiresAt };
  await sidebar.tick(25);
}

test("Wick Magazine without local HTML opens or reselects one native mod tab per ready space without changing terminals", async () => {
  const shell = { id: "tab-shell", name: "Wick Dashboard", active: true };
  const remoteShell = { id: "remote/tab-shell", name: "Shell", active: true };
  const restored = { id: "remote/tab-restored", name: "Wick Dashboard", active: false };
  const local = nativeSpace("space-local", "/fixture/local", null, { active: true, tabs: [shell] });
  const remote = nativeSpace("remote/space-other", "/fixture/remote", "remote", { tabs: [remoteShell, restored] });
  const panes = [
    { pane: "remote/pane-restored", tab: restored.id, mod: "wick-dashboard", terminal: null },
    { pane: "pane-shell", tab: shell.id, terminal: "terminal-local" },
    { pane: "remote/pane-shell", tab: remoteShell.id, terminal: "remote/terminal-remote" },
  ];
  const shared = {};
  const launches = [];
  const sidebar = await wickReaderSidebar({
    spaces: [local, remote], panes, shared,
    machines: [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }],
  }, { launches });
  assert.deepEqual(sidebar.calls, [], "mounting must not rename or select a tab");
  async function invoke() {
    const before = sidebar.calls.length;
    const row = actionableRows(sidebar.view.render(), "Wick Magazine")[0];
    assert.ok(row, "the sidebar offers a Wick Magazine action");
    assert.equal(row.tabStop, true);
    assert.equal(row.isDisabled, false, "the shown space is ready");
    await clickRow(sidebar, row);
    assert.deepEqual(sidebar.calls.slice(before), [], "no native tab changes before the reader proves support");
    await acknowledgeMagazineProbe(sidebar, shared, (local.active ? local : remote).id);
    return sidebar.calls.slice(before);
  }
  function assertOpens(calls, space) {
    assert.deepEqual(calls.map(call => call.command), ["tab.new"], "only open a tab, with no overlay or terminal action");
    assert.equal(calls[0].args.mod, "wick-dashboard");
    assert.equal(calls[0].args.space, space.id);
    assert.notEqual(calls[0].args.focus, false, "Magazine comes to the foreground");
  }
  function assertSelects(calls, tab) {
    assert.deepEqual(calls.map(call => [call.command, call.args?.id]), [["tab.select", tab.id]],
      "select the existing tab by ID without reopening or changing either shell");
  }

  // Neither the same-named shell nor the Wick reader in an inactive space is the target.
  assertOpens(await invoke(), local);

  // Report the host's result after the reader has been renamed, put away,
  // and the original shell brought to the foreground again.
  const renamed = { id: "tab-briefing", name: "Wick Dashboard notes", active: false, settled: true };
  local.tabs.push(renamed);
  panes.push({ pane: "pane-briefing", tab: renamed.id, mod: "wick-dashboard", terminal: null });
  assertSelects(await invoke(), renamed);

  local.active = false;
  remote.active = true;
  const selection = await invoke();
  assertSelects(selection.filter(call => call.command !== "tab.rename"), restored);
  assert.deepEqual(selection.filter(call => call.command === "tab.rename").map(call => ({ ...call.args })),
    [{ id: restored.id, name: "Wick" }], "rename only the selected reader with the exact legacy default name");

  remote.tabs.pop();
  panes.shift();
  assertOpens(await invoke(), remote);
  assert.deepEqual(launches, [], "an unpublished local edition does not launch the desktop opener");
});

test("Wick Magazine in native-only mode cannot open a tab without a ready shown space", async () => {
  for (const status of ["none", "loading", "unavailable"]) {
    const sidebar = await wickReaderSidebar({
      window: { platform: "windows", active: true, visible: true },
      spaces: [
        nativeSpace("local", "/fixture/local"),
        nativeSpace("remote/other", "/fixture/remote", "remote", { active: status !== "none" }),
      ],
      machines: [{ name: null, layout: "ready" },
        { name: "remote", layout: status === "none" ? "ready" : status }],
    });
    const row = actionableRows(sidebar.view.render(), "Wick Magazine")[0];
    assert.ok(row, "the sidebar still offers a disabled Wick Magazine action");
    if (!row.isDisabled) await clickRow(sidebar, row);
    assert.deepEqual(sidebar.calls, [], `${status}: no tab, overlay, or terminal command`);
    assert.equal(row.isDisabled, true, `${status}: Magazine action is disabled`);
  }
});

async function assertEmptyMagazine(session, reader) {
  const tree = await visit(reader);
  assert.deepEqual(session.calls.filter(({ operation }) => operation.startsWith("dashboard.")), [],
    "opening the reader must not dispatch Dashboard operations");
  assert.ok(session.calls.some(({ operation }) => operation === "magazine.manifest"), "the real reader loads Magazine");
  assert.match(text(tree), /No magazine yet\./, "an empty Magazine must not fall back to Dashboard");
}

test("the Wick sidebar opens native Magazine without visiting Dashboard", async () => {
  const session = settingsSession(profile, {}, { emptyMagazine: true });
  session.state.home = wickReaderHome;
  session.state.exec = wickReaderExec(session.state.exec);
  const [space] = session.state.spaces;
  const shell = { id: "tab-shell", name: "Shell", active: true };
  const [readerTab] = space.tabs;
  const readerPane = session.state.panes.pop();
  space.tabs.splice(0, 1, shell);
  session.state.panes.push({ pane: "pane-shell", tab: shell.id, terminal: "fixture-shell" });
  const activations = [];
  session.state.onRun = (command, args) => {
    if (command !== "tab.new") return;
    activations.push({ space: args.space, mod: args.mod });
    shell.active = false;
    readerTab.name = args.name;
    space.tabs.push(readerTab);
    session.state.panes.push(readerPane);
  };
  const sidebar = await session.mount("wick");
  const observer = await session.mount("wick-dashboard-observer");
  const panel = await visit(sidebar);
  const action = actionableRows(panel, "Wick Magazine")[0];
  assert.ok(action && !action.isDisabled && action.tabStop, "Magazine is directly reachable in a ready space");
  await clickRow(sidebar, action);
  assert.deepEqual(activations, [], "no native activation before the real installed observer acknowledges support");
  observer.view.render();
  await observer.tick(1);
  await sidebar.tick(25);
  assert.deepEqual(activations, [{ space: space.id, mod: "wick-dashboard" }],
    "open Magazine using the stable mod ID");
  assert.notEqual(readerTab.name, "Wick Dashboard", "the native tab must not be labelled for Dashboard");
  await assertEmptyMagazine(session, await session.mount("magazine"));
  assert.deepEqual(actionableRows(panel, "Wick Dashboard"), [], "there is no Dashboard action beside Magazine");
});

test("a restored Wick tab loads Magazine without a sidebar click", async () => {
  const session = settingsSession(profile, {}, { emptyMagazine: true });
  await assertEmptyMagazine(session, await session.mount("magazine"));
});

test("P3-01 the Magazine action does not activate a reader without a capability proof", async t => {
  for (const restored of [false, true]) {
    await t.test(restored ? "restored legacy tab" : "cold legacy reader", async () => {
      const shell = { id: "shell", name: "Shell", active: true };
      const oldTab = { id: "old-wick", name: "Wick Dashboard", active: false };
      const space = nativeSpace("mixed-reader", "/fixture/mixed", null, {
        active: true, tabs: restored ? [shell, oldTab] : [shell],
      });
      const panes = [
        { pane: "shell-pane", tab: shell.id, terminal: "fixture-shell" },
        ...(restored ? [{ pane: "old-wick-pane", tab: oldTab.id, mod: "wick-dashboard", terminal: null }] : []),
      ];
      // An installed older reader cannot reply to a current capability handshake.
      const shared = {};
      const sidebar = await wickReaderSidebar({
        spaces: [space], panes, machines: [{ name: null, layout: "ready" }],
        shared,
      });
      const magazine = actionableRows(sidebar.view.render(), "Wick Magazine")[0];
      assert.ok(magazine && !magazine.isDisabled, "try Magazine before the sidebar knows the reader version");
      await clickRow(sidebar, magazine);
      assert.equal(shared[magazineProbeKey(space.id)]?.phase, "probe");
      await sidebar.tick(2_000);
      assert.equal(shared[magazineProbeKey(space.id)], null, "the unanswered probe expires");
      assert.deepEqual(sidebar.calls, [], "unsupported Magazine entry must not activate the old reader");
      assert.deepEqual(actionableRows(sidebar.view.render(), "Wick Dashboard"), [],
        "the sidebar must not fall back to a legacy Dashboard action");
    });
  }
});

test("P3-01 mismatched or expired reader proofs cannot activate a Wick tab", async t => {
  for (const mismatch of ["nonce", "expiry", "late"]) {
    await t.test(mismatch, async () => {
      const shell = { id: "probe-shell", name: "Shell", active: true };
      const space = nativeSpace("stale-proof-space", "/fixture/stale", null, { active: true, tabs: [shell] });
      const key = magazineProbeKey(space.id);
      const timeOrigin = Date.parse("2026-12-13T12:00:00Z");
      const staleNonce = "7f9306f7-7e33-4a89-83a2-57dcef51e5c1";
      const shared = { [key]: { phase: "ready", nonce: staleNonce, expiresAt: timeOrigin - 1 } };
      const sidebar = await wickReaderSidebar({
        spaces: [space], panes: [{ pane: "shell-pane", tab: shell.id, terminal: "fixture-shell" }],
        machines: [{ name: null, layout: "ready" }], shared, timeOrigin,
      });
      const action = actionableRows(sidebar.view.render(), "Wick Magazine")[0];
      assert.ok(action && !action.isDisabled);
      await clickRow(sidebar, action);
      const challenge = shared[key];
      assert.equal(challenge.phase, "probe", "stored readiness cannot substitute for a new challenge");
      assert.notEqual(challenge.nonce, staleNonce);
      assert.deepEqual(sidebar.calls, []);
      shared[key] = { ...challenge, phase: "ready",
        ...(mismatch === "nonce" ? { nonce: staleNonce } : {}),
        ...(mismatch === "expiry" ? { expiresAt: challenge.expiresAt + 1 } : {}),
      };
      await sidebar.tick(mismatch === "late" ? challenge.expiresAt - timeOrigin : 25);
      assert.deepEqual(sidebar.calls, [], "only a current, unexpired reply can activate the tab");
    });
  }
});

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
  assert.deepEqual(h.invocations.filter(call => !["projects.list", "wick.latest", "wick.issue"].includes(call.operation)), [],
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
  assert.ok(invocations.some(call => call.operation === "projects.list"), "previews use the registered project inventory");
  assertWickReadsOnly(h, { resizes: [section.min, expandedHeight] });
});

test("What's next? orders saved previews by newest issue creation without additional reads", async () => {
  const latestIssueDates = new Map([
    ["mill", "2025-01-01T00:00:00.000Z"],
    [repo.project, "2025-02-01T00:00:00.000Z"],
    [unmappedWick.project, "2025-02-01T00:00:00.000Z"],
    ["press", "2025-03-01T00:00:00.000Z"],
  ]);
  const { sidebar, invocations, answers } = await wickHost({ includeUnmappedProject: true, latestIssueDates });
  function assertPreviews(expectedProjects, since) {
    const previews = elements(sidebar.view.render(), node => node.click && node.label?.includes(": "));
    assert.deepEqual(previews.map(row => row.label.split(": ", 1)[0]), expectedProjects);
    const requests = invocations.slice(since).map(({ operation, params }) =>
      [operation, params.project ?? ""].join(":"));
    assert.deepEqual(requests.sort(), [
      "projects.list:", "wick.latest:mill", "wick.latest:nursery", "wick.latest:orchard", "wick.latest:press",
    ], "each refresh only uses the existing inventory and per-project answer reads");
  }

  // Nursery and orchard tie in registration order. Press has the newest issue but no answer.
  assertPreviews([unmappedWick.project, repo.project, "mill"], 0);

  let before = invocations.length;
  latestIssueDates.set(repo.project, "2025-04-01T00:00:00.000Z");
  await sidebar.tick(30_000);
  assertPreviews([repo.project, unmappedWick.project, "mill"], before);

  before = invocations.length;
  const refreshed = "Compare the new flour samples.";
  answers.set("mill", { text: refreshed, issueIds: [] });
  await sidebar.tick(30_000);
  assert.equal(actionableRows(sidebar.view.render(), refreshed).length, 1);
  assertPreviews([repo.project, unmappedWick.project, "mill"], before);
});

test("What's next? keeps its fold control and preview navigation on the sidebar rail", async () => {
  const h = await wickHost({ projectNames: { orchard: "Grafting Studio" } });
  const { sidebar, state, heading, section } = h;
  const wide = sidebar.view.render();
  const named = actionableRows(wide, wickOpening)[0];
  const unnamed = actionableRows(wide, wickProse)[0];
  assert.match(text(named), /Grafting Studio/);
  assert.doesNotMatch(text(named), /\borchard\b/);
  assert.match(text(unnamed), /\bmill\b/, "unnamed projects show their IDs");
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
  assert.equal(text(preview).trim(), "G", "the compact project mark uses the display name");
  assert.match(preview.tip ?? "", /^Grafting Studio: /);
  assert.equal(preview.label, preview.tip, "the rail tooltip and accessible label identify the named project");
  assert.match(actionableRows(sidebar.view.render(), wickProse)[0]?.tip ?? "", /^mill: /);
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

test("What's next? stays at header height when only obsolete local configuration is present", async () => {
  const h = await wickHost({ configured: false, legacy: true });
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
  assert.deepEqual(operationCalls(h, "wick.issue"), [], "showing the answer does not fetch issue detail");
  await clickRow(linked.detail, link);
  const issueTree = linked.detail.view.render();
  assert.ok(text(issueTree).includes(wickIssueDetail.description), "the link opens real scoped issue details");
  assert.match(text(issueTree), /\bclosed\b/i, "a closed issue stays closed in detail");
  assert.equal(operationCalls(h, "wick.issue").length, 1);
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

const wickLiteralMarkup = "<mark>graft & grain</mark>";
const wickHeadingStart = `Next steps for ${wickLiteralMarkup}: `;
const wickHeadingEmphasis = "inspect the branches and record new growth before the next harvest. ".repeat(5).trimEnd();
const wickLongHeading = wickHeadingStart + wickHeadingEmphasis;
const wickOtherHeadings = new Map([
  [1, "Overview"], [2, "Checks"], [3, "Window"], [4, "Materials"], [5, "Samples"],
]);
const wickStyledAnswer = [
  `###### ${wickHeadingStart}*${wickHeadingEmphasis}*`,
  "Plain first line.",
  "Take **two samples** and keep *both labels*.",
  "",
  ...Array.from(wickOtherHeadings, ([level, title]) => `${"#".repeat(level)} ${title}`),
  `Keep ${wickLiteralMarkup} and [notes](https://example.test) literal.`,
].join("\n");

function visibleWickHtml(source) {
  // Herdr renders HTML headings as blocks. An explicit <br> after a
  // heading adds a blank line, whereas inline tags add no boundaries.
  let visible = "";
  for (const part of source.split(/(<[^>]*>)/g)) {
    if (/^<\/h[1-6]>$|^<br\s*\/?>$/i.test(part)) {
      visible += "\n";
    } else if (/^<h[1-6]\b/i.test(part)) {
      if (visible && !visible.endsWith("\n")) visible += "\n";
    } else if (!part.startsWith("<")) {
      visible += part;
    }
  }
  return visible.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

test("What's next? renders one compact preview line and truncates visible heading text inside emphasis", async () => {
  const h = await wickHost({ answerText: {
    [repo.project]: wickStyledAnswer,
    mill: `${wickProse} **Label** *both*.`,
  } });
  const panelHeight = h.section.size.px;
  const tree = h.sidebar.view.render();
  const [row] = actionableRows(tree, "Next steps for");
  assert.ok(row, "the heading remains an actionable preview");
  const [preview] = elements(row, node => node.htmlSource?.includes("Next steps for"));
  assert.ok(preview, "the preview renders rich text rather than exposing Markdown markers");
  const html = preview.htmlSource;
  assert.equal(visibleWickHtml(html), `${wickLongHeading.slice(0, 139)}…`,
    "the existing preview budget counts visible text and excludes the next line");
  assert.match(html, /<(b|strong)>Next steps for .*<\/\1>/is,
    "the heading is bold without a block heading's size or spacing");
  assert.doesNotMatch(html, /<\/?h[1-6]\b|<br\b/i, "no heading block or line break in the preview");
  assert.match(html, /<(i|em)>inspect the branches[^<]*<\/\1>/i,
    "truncating in an italic span still emits balanced emphasis markup");
  assert.match(html, /&lt;mark&gt;graft &amp; grain&lt;\/mark&gt;/);
  assert.doesNotMatch(html, /<\/?mark\b/i, "raw HTML stays literal");

  const previewContainers = elements(row, node => elements(node, child => child === preview).length);
  assert.ok(previewContainers.some(({ layoutStyle: { text_size, line_height } }) =>
    text_size === 12 && line_height === "17px"), "the preview keeps its font size and line height");
  assert.ok(previewContainers.some(({ layoutStyle: style }) =>
    style.truncate || (style.whitespace_nowrap && style.text_ellipsis)), "narrow panels keep the preview on one line");
  assert.equal(row.layoutStyle.h, 42, "rich text does not expand the preview row");
  assert.equal(h.section.size.px, panelHeight);
  assertWickReadsOnly(h);

  const [inlineRow] = actionableRows(tree, wickProse);
  assert.ok(inlineRow);
  const [inline] = elements(inlineRow, node => node.htmlSource?.includes(wickProse));
  assert.ok(inline);
  assert.equal(visibleWickHtml(inline.htmlSource), `${wickProse} Label both.`);
  assert.match(inline.htmlSource, /<(b|strong)>Label<\/\1>/i);
  assert.match(inline.htmlSource, /<(i|em)>both<\/\1>/i);
});

test("What's next? renders the full formatted recommendation as selectable, scrollable text with literal HTML", async () => {
  const h = await wickHost({ answerText: { [repo.project]: wickStyledAnswer } });
  const { detail, tree } = await openWickAnswer(h, "Next steps for");
  const scroll = elements(tree, node => node.hasScrollbar === true)
    .find(node => text(node).includes("Plain first line."));
  assert.ok(scroll, "the formatted answer stays in the dialog's scroll region");
  const [reason] = elements(scroll, node => node.isSelectable === true && node.htmlSource?.includes("Next steps for"));
  assert.ok(reason, "the entire formatted answer stays in one native text selection");
  const html = reason.htmlSource;
  const visible = visibleWickHtml(html);
  assert.ok(visible.includes(wickLongHeading), "the dialog does not truncate the heading");
  const headings = [...html.matchAll(/<(h[1-6])\b[^>]*>(.*?)<\/\1>/gis)]
    .map(([, , content]) => visibleWickHtml(content));
  assert.deepEqual(headings, [wickLongHeading, ...wickOtherHeadings.values()],
    "all six heading forms are styled distinctly from the body");
  assert.match(visible, /Plain first line\.\nTake two samples and keep both labels\.\n\n/,
    "line and paragraph breaks remain after formatting");
  assert.match(html, /<(b|strong)>two samples<\/\1>/i);
  assert.match(html, /<(i|em)>both labels<\/\1>/i);
  assert.ok(visible.includes(`Keep ${wickLiteralMarkup} and [notes](https://example.test) literal.`));
  assert.doesNotMatch(html, /<\/?(?:mark|a)\b/i, "neither raw HTML nor unsupported Markdown links become markup");
  assertWickReadsOnly(h, { details: [detail] });
});

test("What's next? keeps stars in filename globs literal in both recommendation views", async t => {
  for (const [name, prefix, answer, visible = answer, emphasis] of [
    ["filename prefixes", "Check api", "Check api*.js and ui*.js, then **review**.",
      "Check api*.js and ui*.js, then review.", /<(b|strong)>review<\/\1>/i],
    ["directory paths", "Test src/", "Test src/*.js and lib/*.js."],
    ["standalone glob beside italics", "Check ", "Check *.js and *review*.",
      "Check *.js and review.", /<(i|em)>review<\/\1>/i],
    ["italics ending before a literal suffix", "Check ", "Check *the suffix*.js and *review*.",
      "Check the suffix.js and review.", /<(i|em)>the suffix<\/\1>\.js and <(i|em)>review<\/\2>/i],
  ]) {
    await t.test(name, async () => {
      const h = await wickHost({ answerText: { [repo.project]: answer } });
      const [row] = actionableRows(h.sidebar.view.render(), prefix);
      assert.ok(row, "the sidebar shows an actionable preview of the glob example");
      const [preview] = elements(row, node => node.htmlSource?.includes(prefix));
      const { tree } = await openWickAnswer(h, prefix);
      const [reason] = elements(tree, node => node.isSelectable === true && node.htmlSource?.includes(prefix));
      assert.ok(preview && reason, "both views render the recommendation with rich text");
      assert.deepEqual({
        preview: visibleWickHtml(preview.htmlSource),
        dialog: visibleWickHtml(reason.htmlSource),
      }, { preview: visible, dialog: visible });
      if (emphasis) {
        assert.match(preview.htmlSource, emphasis, "the sidebar still formats real emphasis");
        assert.match(reason.htmlSource, emphasis, "the dialog still formats real emphasis");
      }
    });
  }
});

test("What's next? uses heading block boundaries without inserting extra dialog breaks", async () => {
  const answer = ["## Plan", "Do it.", "Keep going.", "### Pause", "", "Resume after checking."].join("\n");
  const h = await wickHost({ answerText: { [repo.project]: answer } });
  const { tree } = await openWickAnswer(h, "Plan");
  const [reason] = elements(tree, node => node.isSelectable === true && node.htmlSource?.includes("Do it."));
  assert.ok(reason, "the selectable answer includes the body text");
  assert.equal(visibleWickHtml(reason.htmlSource), answer.replace(/^#{2,3} /gm, ""),
    "a heading supplies its own line break; ordinary lines and intentional blank lines remain");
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
  assert.ok(operationCalls(h, "projects.list").length,
    "the unmapped project comes from the registered-project list");
  assert.ok(operationCalls(h, "wick.latest").some(({ params }) => params.project === unmappedWick.project),
    "the unmapped project uses the same scoped latest read");
  const { detail, tree } = await openWickAnswer(h, unmappedWick.opening);
  const link = actionableRows(tree, unmappedWick.issue.id)[0];
  assert.ok(link, "the unmapped project's approved issue is actionable in the full answer");
  assert.deepEqual(operationCalls(h, "wick.issue"), [], "issue detail is not fetched before opening the link");
  await clickRow(detail, link);
  assert.ok(text(detail.view.render()).includes(unmappedWick.issue.description),
    "the link reads detail in the unmapped project's own scope");
  const issueReads = operationCalls(h, "wick.issue");
  assert.equal(issueReads.length, 1);
  assert.equal(issueReads[0].params.project, unmappedWick.project);
  assertWickReadsOnly(h, { details: [detail] });
});

test("What's next? drops cached previews when the service authority changes", async () => {
  const h = await wickHost();
  assert.ok(text(h.sidebar.view.render()).includes(wickOpening), "the initial authority supplies the opening preview");
  const before = h.invocations.length;
  const url = "https://other.example.test";
  find(h.state.layout, "spaces").content.props.waystationService = { ...linuxService, url };
  assert.ok(!text(h.sidebar.view.render()).includes(wickOpening), "old authority data is hidden immediately");
  assert.ok(!text(await visit(h.sidebar)).includes(wickProse), "old previews do not return after polling");
  assert.ok(h.invocations.length > before, "the sidebar attempts to read from the new authority");
  assert.ok(h.invocations.slice(before).every(call => call.url === url), "the sidebar never falls back to the old authority");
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
  const rail = structuredClone(h.state.layout);
  find(rail, "sidebar").size.px = 44;
  h.state.layout = rail;
  const list = sharedList();
  assert.ok(!heading(list, "Open") && !heading(list, "Closed"), "the rail has no section headings");
  assert.ok(elements(list, node => node.tip === "Ordinary shell" && node.click).length,
    "the rail keeps the open creation clickable");
  assert.ok(clickable(list, repo.project), "the rail keeps the closed creation clickable");
});

async function observationWithFocusedCheckout({ checkouts, inspection, service = linuxService }) {
  const h = await creationsHost({
    checkouts, service,
    identifyCheckout: () => {
      if (inspection === "unavailable") return serviceError("unavailable", "Checkout inspection failed");
       return serviceResult({ project: inspection === "replacement" ? "mill" : repo.project, root: repo.folder });
    },
  });
  const pane = { tab: "tab-focus", pane: "pane-focus", terminal: "t1", cwd: repo.folder, focused: true };
  h.state.spaces.push(nativeSpace("focused-shell", repo.folder, null, {
    name: "Focused shell", active: true, tabs: [{ id: pane.tab }],
  }));
  h.state.panes = [pane];
  h.state.focused = { ...pane, space: "focused-shell" };
  const sidebar = await host({ ...h.state,
    creationProps: { part: "observation-sidebar" } }, "waystation-creations");
  await visit(sidebar, 6);
  const rememberCount = operationCalls(h, "creation.remember").length;
  const add = clickable(sidebar.view.render(), "+ Observation");
  assert.ok(add, "the Observation sidebar offers capture");
  await add.click({}, sidebar.cx);
  await sidebar.settle();
  const overlay = sidebar.calls.find(call => call.command === "overlay");
  assert.equal(overlay?.args?.kind, "dialog");
  if (service.project) {
    assert.deepEqual(operationCalls(h, "creation.identify"), [], "pinned capture does not inspect the focused checkout");
  } else {
    assert.deepEqual(operationCalls(h, "creation.identify").at(-1)?.params,
      { folder: repo.folder, machine: null, systemId: repo.systemId },
      "defaulting must check current checkout identity on the focused machine");
  }
  assert.equal(operationCalls(h, "creation.remember").length, rememberCount, "opening capture must not persist a checkout");
  return { h: sidebar, state: h.state, overlay, defaultProject: overlay.args.props?.defaultProject };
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

test("Observation uses the pinned project instead of discovering the focused checkout", async () => {
  const service = { ...linuxService, project: "orchard" };
  const { state, overlay } = await observationWithFocusedCheckout({ checkouts: [repo], inspection: "replacement", service });
  const dialog = await host({ ...state, creationProps: overlay.args.props }, overlay.args.mod);
  await dialog.settle();
  const tree = dialog.view.render();
  assert.ok(findInput(tree, "Observation text"), "the pinned project is selected for capture");
  assert.equal(clickable(tree, "mill"), null, "the focused checkout's project cannot replace the pin");
});

async function assertCheckoutRejectionRecovery({ code, category, message }) {
  const folder = "/private/fixture/orchard-checkout";
  let available = false;
  const h = await observationFailureHost({
    folder,
    request: ({ operation, params }, elapse) => {
      if (operation === "observation.overview") return overview();
      if (operation === "projects.list") return serviceResult({ projects: ["orchard", "mill"] });
      if (operation === "observation.list") {
        assert.equal(params.project, "orchard");
        return serviceResult({ observations: [privateObservation] });
      }
      assert.equal(operation, "creation.identify");
      assert.equal(params.folder, folder);
      if (!available) {
        elapse(71);
        return serviceError(code, `${message} Private fixture: Bearer ${privateCredential}, ${folder}`);
      }
      return serviceResult({ project: "orchard", root: folder });
    },
  });
  await h.settle();
  await clickObservationControl(h, "+ Observation");
  await h.settle();
  const fallback = await h.openDialog();
  await fallback.settle();
  const choice = fallback.view.render();
  assert.ok(clickable(choice, "orchard") && clickable(choice, "mill"), "the user must choose the project");
  assert.equal(findInput(choice, "Observation text"), null);
  assert.deepEqual(operationCalls(h, "observation.list"), [], "no project was guessed");

  await clickObservationControl(fallback, "Done");
  available = true;
  await clickObservationControl(h, "+ Observation");
  await h.settle();
  const recovered = await h.openDialog(1);
  await recovered.settle();
  assert.ok(findInput(recovered.view.render(), "Observation text"));
  assert.ok(clickable(recovered.view.render(), privateNote));
  assertObservationDiagnostic(h, {
    action: /\badd\b|capture/i, operation: "creation.identify", category,
    elapsed: 71, privateValues: [folder, message],
  });
}

test("Observation [+] distinguishes checkout verification failure from service unreachability", async t => {
  // These are the adapter's reply codes, not the upstream exceptions. Both
  // open the same safe chooser but they should explain different failures.
  await t.test("checkout verification failed", () => assertCheckoutRejectionRecovery({
    code: "verification_failed",
    category: /verif(?:ication)?[ _-]*(?:failed|failure)|checkout[ _-]*unverified/i,
    message: "Could not verify the checkout and its Herdr machine.",
  }));
  await t.test("service unreachable", () => assertCheckoutRejectionRecovery({
    code: "service_unreachable",
    category: /service[ _-]*unreachable|connection[ _-]*refused/i,
    message: "The Waystation service refused the connection.",
  }));
});

test("Observation [+] checkout deadline opens one unscoped chooser and ignores late proof after focus changes", async () => {
  const stalled = Promise.withResolvers(), entered = Promise.withResolvers();
  const folder = "/private/fixture/old-checkout", nextFolder = "/private/fixture/new-checkout";
  const h = await observationFailureHost({
    folder,
    request: ({ operation, params }) => {
      if (operation === "observation.overview") return overview();
      if (operation === "projects.list") return serviceResult({ projects: ["orchard", "mill"] });
      if (operation === "observation.list") {
        assert.equal(params.project, "mill", "only the currently verified project is read");
        return serviceResult({ observations: [] });
      }
      assert.equal(operation, "creation.identify");
      if (params.folder === folder) { entered.resolve(); return stalled.promise; }
      assert.equal(params.folder, nextFolder);
      return serviceResult({ project: "mill", root: nextFolder });
    },
  });
  await h.settle();
  await clickObservationControl(h, "+ Observation");
  await entered.promise;
  await h.advance(3_499, { settleTasks: false });
  assert.deepEqual(h.calls, [], "no modal opens before the deadline while proof is pending");
  await h.advance(1, { settleTasks: false });
  const fallback = await h.openDialog();
  await fallback.settle();
  assert.ok(clickable(fallback.view.render(), "mill"), "the deadline leaves a usable, unscoped chooser");
  assert.equal(findInput(fallback.view.render(), "Observation text"), null);
  await clickObservationControl(fallback, "Done");

  h.focus(nextFolder, "next");
  stalled.resolve(serviceResult({ project: "orchard", root: folder }));
  await h.settle();
  assert.equal(h.calls.length, 1, "a late reply cannot open or replace the modal");
  await clickObservationControl(h, "+ Observation");
  await h.settle();
  const recovered = await h.openDialog(1);
  await recovered.settle();
  assert.match(text(recovered.view.render()), /Creation: mill/);
  assertObservationDiagnostic(h, {
    action: /\badd\b|capture/i, operation: /creation\.identify|checkout[ ._-]*(?:verif|identif)/i,
    category: /deadline|timed?.?out|timeout/i, elapsed: 3_500, privateValues: [folder, nextFolder],
  });
});

test("Observation [+] discards checkout proof when focus moves before verification finishes", async () => {
  const oldRead = Promise.withResolvers(), entered = Promise.withResolvers();
  const nextFolder = "/checkout/mill";
  const h = await observationFailureHost({
    folder: repo.folder,
    request: ({ operation, params }) => {
      if (operation === "observation.overview") return overview();
      if (operation === "projects.list") return serviceResult({ projects: ["orchard", "mill"] });
      if (operation === "observation.list") return serviceResult({ observations: [] });
      assert.equal(operation, "creation.identify");
      if (params.folder === repo.folder) { entered.resolve(); return oldRead.promise; }
      assert.equal(params.folder, nextFolder);
      return serviceResult({ project: "mill", root: nextFolder });
    },
  });
  await h.settle();
  await clickObservationControl(h, "+ Observation");
  await entered.promise;
  h.focus(nextFolder, "next");
  oldRead.resolve(serviceResult({ project: "orchard", root: repo.folder }));
  await h.settle();
  const fallback = await h.openDialog();
  await fallback.settle();
  assert.ok(clickable(fallback.view.render(), "mill"), "a changed focus requires explicit project selection");
  assert.equal(findInput(fallback.view.render(), "Observation text"), null);
  assert.deepEqual(operationCalls(h, "observation.list"), []);
  await clickObservationControl(fallback, "Done");

  await clickObservationControl(h, "+ Observation");
  await h.settle();
  const recovered = await h.openDialog(1);
  await recovered.settle();
  assert.deepEqual(operationCalls(h, "observation.list").map(call => call.params.project), ["mill"]);
});

test("Observation [+] retries transient inventory and list failures without losing a current service pin", async () => {
  const service = { ...observationService, project: "orchard" };
  let inventoryReads = 0, listReads = 0;
  const h = await observationFailureHost({
    service,
    request: ({ operation, project, params }, elapse) => {
      assert.equal(project, service.project, "each request stays on the current service pin");
      if (operation === "observation.overview") return overview(privateObservation);
      if (operation === "projects.list") {
        if (++inventoryReads === 1) { elapse(83); return fixtureReadError(); }
        return serviceResult({ projects: ["orchard", "mill"] });
      }
      assert.equal(operation, "observation.list");
      assert.equal(params.project, "orchard");
      if (++listReads === 1) { elapse(97); return fixtureReadError(); }
      return serviceResult({ observations: [privateObservation] });
    },
  });
  await h.settle();
  await clickObservationControl(h, "+ Observation");
  await h.settle();
  const dialog = await h.openDialog();
  await dialog.settle();
  assert.doesNotMatch(text(dialog.view.render()), /No Creations are registered/);
  await clickObservationControl(dialog, "Retry Creations");
  await dialog.settle();
  const failedList = dialog.view.render();
  assert.ok(findInput(failedList, "Observation text"), "an unchanged pin remains selected after inventory retry");
  assert.equal(clickable(failedList, "mill"), null);
  assert.doesNotMatch(text(failedList), /No saved observations/);

  await clickObservationControl(dialog, "Retry observations");
  await dialog.settle();
  assert.ok(clickable(dialog.view.render(), privateNote), "retry recovers saved observations");
  assert.equal(clickable(dialog.view.render(), "Retry observations"), null);
  for (const [operation, elapsed] of [["projects.list", 83], ["observation.list", 97]]) {
    assertObservationDiagnostic(h, {
      action: /\badd\b|capture|dialog/i, operation, category: /unavailable|reject|service.?error/i, elapsed,
    });
  }
});

test("Creations automatically remembers preexisting unfocused Spaces on all machines", async () => {
  const alias = "windows-renamed";
  const nested = { ...windowsRepo, folder: `${windowsRepo.folder}\\docs` };
  const saved = new Map();
  const h = await creationsHost({
    remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    initialSpaces: [nativeSpace("Local orchard", repo.folder), nativeSpace("Windows docs", nested.folder, alias)],
    known: () => [...saved.values()],
    rememberCheckout: ({ folder, systemId }) => {
      const row = [repo, nested].find(row => row.folder === folder && row.systemId === systemId);
      if (!row) return undefined;
      saved.set(folder, row);
      return serviceResult(row);
    },
  });
  const tree = await visit(h);
  assert.deepEqual([...remembers(h, repo.folder), ...remembers(h, nested.folder)], [
    { folder: repo.folder, machine: null, systemId: repo.systemId },
    { folder: nested.folder, machine: alias, systemId: nested.systemId },
  ], "existing inactive Spaces are discovered once without a focused pane or manual action");
  assert.doesNotMatch(text(tree), /Link current Space|Linked projects/);
  assert.deepEqual(h.calls, [], "discovery does not open or select Spaces");
  h.state.spaces = [];
  const closed = await visit(h);
  assert.equal(actionableRows(closed, repo.project).length, 2, "closing the Spaces exposes both remembered entries");
});

test("Creations shares exact directory history across clients and hides only the exact open entry", async () => {
  const alias = "lab";
  const secondary = { ...repo, folder: `${repo.folder}/experiments` };
  const remoteCheckout = { ...repo, systemId: "lab-core" };
  const remote = [{ id: remoteCheckout.systemId, name: alias, state: "connected", temporary: false }];
  const targets = [repo, secondary, remoteCheckout];
  const saved = new Map();
  const key = ({ project, systemId, folder }) => JSON.stringify([project, systemId, folder]);
  const known = () => [...saved.values()];
  const resolveCheckout = record => {
    const savedRow = saved.get(key(record));
    assert.ok(savedRow, "the request resolves a specific persisted history entry");
    return serviceResult({ ...savedRow, machine: savedRow.systemId === repo.systemId ? null : alias });
  };
  const writer = await creationsHost({
    known, remote,
    initialSpaces: targets.map(({ folder, systemId }, index) =>
      nativeSpace(`Writer space ${index}`, folder, systemId === repo.systemId ? null : alias)),
    rememberCheckout: ({ folder, systemId }) => {
      const row = targets.find(target => target.folder === folder && target.systemId === systemId);
      if (!row) return undefined;
      saved.set(key(row), row);
      return serviceResult(row);
    },
  });
  await visit(writer);
  assert.equal(saved.size, 3, "two directories on one machine and the same path on a different machine remain distinct");
  writer.state.spaces = [];
  assert.equal(actionableRows(await visit(writer), repo.project).length, 3);
  assert.deepEqual(writer.calls, [], "recording and closing Spaces require no manual navigation");

  const reader = await creationsHost({
    known, remote, resolveCheckout, storage: new Map(),
    identifyCheckout: identifyLocalOrchard(),
    initialSpaces: [nativeSpace("Reader open space", repo.folder)],
  });
  const tree = await visit(reader);
  const dormant = actionableRows(tree, repo.project).filter(row => row.click && !row.down.right);
  assert.equal(dormant.length, 2, "the exact live entry is hidden; its sibling directory and remote counterpart are not");
  for (const row of dormant) await clickRow(reader, row);
  const bySystem = (a, b) => a.systemId.localeCompare(b.systemId);
  assert.deepEqual(operationCalls(reader, "creation.resolve").map(call => call.params).sort(bySystem),
    [secondary, remoteCheckout].sort(bySystem));
  const launches = reader.calls.map(({ command, args }) => [command, args?.machine, args?.folder]);
  assert.deepEqual(launches.sort((a, b) => a[1].localeCompare(b[1])), [
    ["space.new", "", secondary.folder],
    ["space.new", alias, remoteCheckout.folder],
  ], "a fresh client can reopen each exact directory on its saved machine without local history");
});

test("Creations opens a dormant target by permanent ID on its verified machine and exact root", async () => {
  const alias = "windows-renamed";
  const h = await creationsHost({
    checkouts: [windowsRepo, { ...repo, project: "mill", folder: "/checkout/mill" }],
    projectNames: { orchard: "Grafting Studio" },
    remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    resolveCheckout: ({ project, systemId, folder }) => serviceResult({ project, systemId, folder, machine: alias }),
  });
  h.state.spaces.push(
    nativeSpace("Same folder on wrong machine", windowsRepo.folder),
    nativeSpace("Nested Space", `${windowsRepo.folder}\\docs`, alias),
  );
  const tree = h.view.render();
  const named = clickable(tree, "Grafting Studio");
  assert.ok(named, "the dormant checkout is selectable by its display name");
  assert.match(text(named), /Grafting Studio/);
  assert.match(named.tip ?? "", /^Grafting Studio · /);
  assert.match(named.label ?? "", /^Open Grafting Studio on /);
  assert.match(text(clickable(tree, "mill")), /\bmill\b/, "unnamed checkouts show their project ID");
  assert.equal(operationCalls(h, "projects.list").length, 0, "checkout labels need no extra inventory read");
  await h.click("Grafting Studio");
  assert.equal(h.invocations.at(-1)?.operation, "creation.resolve");
  assert.deepEqual(h.invocations.at(-1)?.params, windowsRepo);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.name, args?.machine, args?.folder]),
    [["space.new", "Grafting Studio", alias, windowsRepo.folder]]);
});

test("Creations on Windows reopens a verified local drive path using the unified adapter", async () => {
  const service = { ...windowsService, project: windowsRepo.project };
  const h = await creationsHost({
    service, window: { platform: "windows", active: true, visible: true }, localId: windowsRepo.systemId,
    checkouts: [windowsRepo], resolveCheckout: () => serviceResult({ ...windowsRepo, machine: null }),
  });
  await h.click(windowsRepo.project);
  assert.deepEqual(operationCalls(h, "creation.resolve").map(call => call.params),
    [windowsRepo]);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.name, args?.machine, args?.folder]),
    [["space.new", windowsRepo.project, "", windowsRepo.folder]]);
});

test("Creations reopens a verified local checkout despite an unrelated unavailable remote", async t => {
  const remote = [{ id: windowsRepo.systemId, name: "windows-remote", state: "connected", temporary: false }];
  for (const remoteLayout of ["loading", "missing"]) {
    await t.test(remoteLayout, async () => {
      const h = await creationsHost({
        checkouts: [repo], remote, resolveCheckout: () => serviceResult({ ...repo, machine: null }),
      });
      h.state.machines = [{ name: null, layout: "ready" }];
      if (remoteLayout === "loading") h.state.machines.push({ name: remote[0].name, layout: remoteLayout });
      await h.click(repo.project);
      assert.deepEqual(operationCalls(h, "creation.resolve").map(call => call.params), [repo]);
      assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.machine, args?.folder]),
        [["space.new", "", repo.folder]], "an unavailable route is relevant only to its own machine");
    });
  }
});

test("Creations re-identifies a live Windows directory before using its saved project label", async () => {
  const alias = "windows-remote";
  const current = { ...windowsRepo, project: "mill" };
  // History can contain both project identities for this directory. The current
  // repository, not whichever saved row was returned first, owns the live Space.
  const checkouts = [windowsRepo];
  const target = { folder: windowsRepo.folder, machine: alias, systemId: windowsRepo.systemId };
  const h = await creationsHost({
    checkouts, remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    initialSpaces: [nativeSpace("windows-current", windowsRepo.folder, alias, { name: "Windows shell" })],
    identifyCheckout: () => serviceResult({ project: current.project, root: current.folder }),
    rememberCheckout: params => {
      assert.deepEqual(params, target);
      if (!checkouts.some(row => row.project === current.project)) checkouts.push(current);
      return serviceResult(current);
    },
  });
  const tree = await visit(h, 15);
  assert.deepEqual(operationCalls(h, "creation.identify").find(call => call.params.folder === target.folder)?.params, target);
  assert.ok(remembers(h, target.folder).some(params => params.systemId === windowsRepo.systemId),
    "a newly identified project is recorded even at a previously saved directory");
  assert.equal(actionableRows(tree, current.project).filter(row => row.down.right).length, 1,
    "the live Space carries the current repository label");
  assert.equal(actionableRows(tree, windowsRepo.project).filter(row => row.down.right).length, 0,
    "the previous project cannot label the live Space even if it remains in service history");
  await h.click(current.project, "right");
  assert.equal(h.calls.at(-1)?.args?.props?.space, "windows-current");
});

test("Creations re-identifies an open Space when an authority refresh removes its remembered row", async () => {
  const checkouts = [];
  const writes = [];
  let project = repo.project;
  const target = { folder: repo.folder, machine: null, systemId: repo.systemId };
  const h = await creationsHost({
    checkouts,
    initialSpaces: [nativeSpace("refreshing-checkout", repo.folder, null, { name: "Continuously open checkout" })],
    identifyCheckout: params => {
      assert.deepEqual(params, target);
      return serviceResult({ project, root: repo.folder });
    },
    rememberCheckout: params => {
      assert.deepEqual(params, target);
      writes.push(project);
      const row = { ...repo, project };
      if (!checkouts.some(previous => previous.project === project)) checkouts.push(row);
      return serviceResult(row);
    },
  });
  assert.equal(actionableRows(await visit(h), repo.project).filter(row => row.down.right).length, 1);
  assert.deepEqual(writes, [repo.project], "the original identity was remembered, not preseeded");

  // A repository refresh on the authority removes the obsolete history row.
  // The same local Space remains open, but its current Git identity is now mill.
  const beforeRefresh = h.invocations.length;
  checkouts.splice(0);
  project = "mill";
  const tree = await visit(h, 100);
  const refresh = h.invocations.slice(beforeRefresh);
  assert.ok(refresh.some(call => call.operation === "creation.list"), "the mounted sidebar reloads authority history");
  const firstIdentify = refresh.findIndex(call => call.operation === "creation.identify" && call.params.folder === repo.folder);
  const nextRemember = refresh.findIndex(call => call.operation === "creation.remember" && call.params.folder === repo.folder);
  assert.ok(firstIdentify >= 0 && nextRemember > firstIdentify,
    "the continuously open directory is re-identified before recording its new project");
  assert.deepEqual(writes, [repo.project, "mill"], "refresh and discovery do not loop on successful writes");
  assert.deepEqual(checkouts, [{ ...repo, project: "mill" }]);
  assert.equal(actionableRows(tree, "mill").filter(row => row.down.right).length, 1);
  assert.deepEqual(actionableRows(tree, repo.project), [], "invalidated history must not reappear as a Closed row");
  assert.deepEqual(h.calls, [], "refresh does not restart, open, or select a Space");
});

test("Creations deduplicates Windows drive-letter and separator spellings without folding directory case", async () => {
  const alias = "windows-remote";
  const equivalent = "c:/Work Area/orchard";
  const different = "C:\\Work Area\\Orchard";
  const checkouts = [];
  const h = await creationsHost({
    checkouts, remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    initialSpaces: [
      nativeSpace("windows-first", windowsRepo.folder, alias),
      nativeSpace("windows-equivalent", equivalent, alias),
      nativeSpace("windows-different", different, alias),
    ],
    identifyCheckout: ({ folder }) => serviceResult({ project: windowsRepo.project, root: folder }),
    rememberCheckout: ({ folder, systemId }) => {
      // The service persists exact spellings; deduplication belongs to discovery.
      const row = { project: windowsRepo.project, folder, systemId };
      if (!checkouts.some(previous => previous.folder === folder && previous.systemId === systemId)) checkouts.push(row);
      return serviceResult(row);
    },
  });
  const closed = tree => actionableRows(tree, windowsRepo.project).filter(row => row.click && !row.down.right);
  const tree = await visit(h, 35);
  const equivalentWrites = [...remembers(h, windowsRepo.folder), ...remembers(h, equivalent)];
  assert.equal(equivalentWrites.length, 1, "spellings of the same directory produce one remember");
  assert.equal(equivalentWrites[0].systemId, windowsRepo.systemId);
  assert.deepEqual(remembers(h, different), [{ folder: different, machine: alias, systemId: windowsRepo.systemId }],
    "a case-only change in a directory component can identify another directory");
  assert.equal(closed(tree).length, 0, "every saved directory has an exact active match");

  const saved = equivalentWrites[0].folder;
  const otherSpellingId = saved === windowsRepo.folder ? "windows-equivalent" : "windows-first";
  h.state.spaces = h.state.spaces.filter(space => space.id === otherSpellingId);
  assert.equal(closed(await visit(h)).length, 1,
    "the remaining alternate spelling hides its saved entry but not the closed case-distinct directory");
  assert.equal(remembers(h, windowsRepo.folder).length + remembers(h, equivalent).length, 1,
    "changing which spelling remains open does not create another entry");
});

test("Creations accepts the authority's first Windows spelling for a live directory with repeated separators", async () => {
  const alias = "windows-remote";
  const folder = "c://Work Area///orchard//";
  const variant = "C:\\Work Area\\\\orchard\\";
  const checkouts = [];
  const h = await creationsHost({
    checkouts, remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    initialSpaces: [nativeSpace("windows-primary", folder, alias, { name: "Windows checkout" })],
    identifyCheckout: ({ folder }) => serviceResult({ project: windowsRepo.project, root: folder }),
    rememberCheckout: params => {
      assert.ok([folder, variant].includes(params.folder));
      assert.equal(params.machine, alias);
      assert.equal(params.systemId, windowsRepo.systemId);
      // Another client recorded the equivalent directory after our initial list.
      // Remember returns that first stored spelling instead of echoing our path.
      if (!checkouts.length) checkouts.push(windowsRepo);
      return serviceResult(checkouts[0]);
    },
    resolveCheckout: params => {
      assert.deepEqual(params, windowsRepo);
      return serviceResult({ ...windowsRepo, machine: alias });
    },
  });
  const closed = tree => actionableRows(tree, windowsRepo.project).filter(row => row.click && !row.down.right);
  const first = await visit(h);
  assert.equal(actionableRows(first, windowsRepo.project).filter(row => row.down.right).length, 1,
    "the remember response labels the live Space before the next inventory refresh");
  assert.equal(closed(first).length, 0);

  h.state.spaces.push(nativeSpace("windows-variant", variant, alias));
  assert.equal(closed(await visit(h, 35)).length, 0, "the first authority spelling stays hidden while either variant is open");
  h.state.spaces = h.state.spaces.filter(space => space.id === "windows-variant");
  assert.equal(closed(await visit(h)).length, 0, "the remaining variant alone matches the saved path");
  assert.deepEqual(operationCalls(h, "creation.remember").map(call => call.params).filter(params => params.machine === alias),
    [{ folder, machine: alias, systemId: windowsRepo.systemId }], "equivalent live spellings do not cause a second remember");

  h.state.spaces = [];
  assert.equal(closed(await visit(h)).length, 1, "one history entry becomes visible only after both variants close");
  await h.click(windowsRepo.project);
  assert.deepEqual(operationCalls(h, "creation.resolve").map(call => call.params), [windowsRepo]);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.machine, args?.folder]),
    [["space.new", alias, windowsRepo.folder]], "reopen uses the authority's first stored spelling");
});

test("Creations does not open a dormant checkout if verification fails or the core changed", async () => {
  let resolution = serviceError("unavailable", "Checkout no longer exists.");
  const h = await creationsHost({
    checkouts: [repo],
    resolveCheckout: () => resolution,
  });
  await h.click(repo.project);
  assert.deepEqual(h.calls, [], "resolve must succeed before reopening a dormant row");

  resolution = serviceResult({ ...repo, systemId: "replacement-core", machine: null });
  await h.click(repo.project);
  assert.deepEqual(h.calls, [], "the current core must match the linked permanent ID");
  resolution = serviceResult({ ...repo, folder: `${repo.folder}/other`, machine: null });
  await h.click(repo.project);
  assert.deepEqual(h.calls, [], "resolution cannot substitute a different directory on the same machine");
  assert.deepEqual(operationCalls(h, "creation.resolve").map(call => call.params), [repo, repo, repo]);
});

test("Creations uses one native row while live and one reopen row when all Spaces close", async () => {
  const displayName = "Grafting Studio";
  const h = await creationsHost({
    checkouts: [repo], resolveCheckout: () => serviceResult({ ...repo, machine: null }),
    identifyCheckout: identifyLocalOrchard(), projectNames: { orchard: displayName },
  });
  const space = nativeSpace("shared-space", repo.folder, null, { name: "Personal workspace" });
  h.state.spaces.push(space);
  const live = await visit(h, 2);
  const rows = actionableRows(live, displayName);
  assert.equal(rows.length, 1, "do not duplicate the live native Space");
  assert.match(text(rows[0]), /Grafting Studio/);
  assert.match(rows[0].tip ?? "", /Grafting Studio/);
  assert.equal(space.name, "Personal workspace", "changing the project label must not rename the native Space");
  assert.doesNotMatch(text(live), /Linked projects|Link current Space/);
  await h.click(displayName, "right");
  assert.equal(h.calls.pop()?.args?.props?.space, "shared-space");
  await h.click(displayName);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "shared-space"]]);
  assert.deepEqual(operationCalls(h, "creation.resolve"), [], "native selection does not need a checkout lookup");

  h.state.spaces = [];
  assert.equal(actionableRows(h.view.render(), displayName).length, 1, "the Creation stays after the last Space closes");
  await h.click(displayName);
  const { command, args } = h.calls.at(-1);
  assert.deepEqual([command, args?.name, args?.folder, args?.machine], ["space.new", displayName, repo.folder, ""]);
});

test("Creations uses names from first discovery and fresh resolve without an inventory request", async () => {
  const space = nativeSpace("discovered-space", repo.folder, null, { name: "Personal workspace" });
  let projectName = "Grafting Studio";
  const h = await creationsHost({
    initialSpaces: [space],
    rememberCheckout: () => serviceResult({ ...repo, projectName }),
    resolveCheckout: () => serviceResult({ ...repo, machine: null, projectName }),
  });
  const live = await visit(h, 2);
  assert.equal(remembers(h, repo.folder).length, 1, "the authority first learned this checkout through remember");
  const liveRow = actionableRows(live, "Grafting Studio")[0];
  assert.match(text(liveRow), /Grafting Studio/, "the remember reply labels the live checkout immediately");
  assert.match(liveRow?.tip ?? "", /Grafting Studio/);
  assert.equal(space.name, "Personal workspace");
  assert.deepEqual(h.calls, [], "discovery must not rename or replace the existing Space");
  assert.deepEqual(operationCalls(h, "projects.list"), [], "discovery does not fetch inventory for a name");

  h.state.spaces = [];
  assert.ok(actionableRows(h.view.render(), "Grafting Studio").length, "the dormant row still has the cached name");
  projectName = "Greenhouse Workshop";
  const from = h.invocations.length;
  await h.click("Grafting Studio");
  assert.deepEqual(h.invocations.slice(from).map(({ operation, params }) => ({ operation, params })),
    [{ operation: "creation.resolve", params: repo }], "verification is the only request made on open");
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.name, args?.folder, args?.machine]),
    [["space.new", "Greenhouse Workshop", repo.folder, ""]]);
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
  assert.deepEqual(operationCalls(h, "creation.resolve"), []);
  assert.doesNotMatch(text(h.view.render()), /Linked projects/);
});

test("Creations records the Space directory, not an unrelated cwd in a focused pane", async () => {
  const h = await creationsHost({
    initialSpaces: [nativeSpace("orchard-space", repo.folder, null, { active: true, tabs: [{ id: "tab" }] })],
    rememberCheckout: ({ folder }) => folder === repo.folder ? serviceResult(repo) : undefined,
  });
  const pane = { tab: "tab", pane: "shell", terminal: "t1", cwd: "/checkout/another-project", focused: true };
  h.state.panes = [pane];
  h.state.focused = { ...pane, space: "orchard-space" };
  await visit(h);
  assert.deepEqual(operationCalls(h, "creation.remember").map(call => call.params).filter(params => params.folder !== "/scratch"),
    [{ folder: repo.folder, machine: null, systemId: repo.systemId }]);
});

test("Creations rechecks the saved remote core before a project-labelled native selection", async () => {
  const alias = "windows-remote";
  let verify;
  const h = await creationsHost({
    checkouts: [windowsRepo],
    remote: [{ id: windowsRepo.systemId, name: alias, state: "connected", temporary: false }],
    onMachineList: () => verify?.(),
    resolveCheckout: () => { verify?.(); return serviceResult({ ...windowsRepo, machine: alias }); },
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
    resolveCheckout: () => serviceError("unavailable", "Saved core unavailable."),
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

test("Creations ignores a resolved directory if the remote route is lost while resolving", async () => {
  const alias = "windows-remote";
  const route = { id: windowsRepo.systemId, name: alias, state: "connected", temporary: false };
  let resolve;
  const result = new Promise(done => { resolve = done; });
  let started;
  const dispatched = new Promise(done => { started = done; });
  const h = await creationsHost({
    checkouts: [windowsRepo], remote: [route],
    resolveCheckout: () => { started(); return result; },
  });
  const action = clickable(h.view.render(), windowsRepo.project);
  assert.ok(action, "the remote entry starts actionable");
  action.click({}, h.cx);
  const settling = h.settle();
  await Promise.race([dispatched, settling]);
  try {
    assert.deepEqual(operationCalls(h, "creation.resolve").map(call => call.params), [windowsRepo]);
    h.state.machines = [{ name: null, layout: "ready" }];
    h.state.remote = [];
    h.view.render();
    h.state.machines.push({ name: alias, layout: "ready" });
    h.state.remote = [{ ...route, id: "replacement-core" }];
  } finally {
    resolve(serviceResult({ ...windowsRepo, machine: alias }));
    await settling;
  }
  assert.deepEqual(h.calls, [], "a late response cannot open or select a Space on the replacement machine");
});

test("Creations does not record a Space through a disconnected, temporary, or ambiguous route", async t => {
  const alias = "windows-remote";
  const route = { id: windowsRepo.systemId, name: alias, state: "connected", temporary: false };
  for (const [label, remote] of [
    ["disconnected", [{ ...route, state: "asleep" }]],
    ["temporary", [{ ...route, temporary: true }]],
    ["ambiguous", [route, { ...route, name: "duplicate" }]],
  ]) {
    await t.test(label, async () => {
      const h = await creationsHost({
        remote, initialSpaces: [nativeSpace("remote-checkout", windowsRepo.folder, alias, { name: "Remote checkout" })],
      });
      const tree = await visit(h);
      const row = actionableRows(tree, "Remote checkout")[0];
      assert.ok(row, "the native Space is still available");
      assert.deepEqual(remembers(h, windowsRepo.folder), [], "unsafe routes cannot authorize persistence");
      assert.deepEqual(h.calls, []);
      await clickRow(h, row);
      assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "remote-checkout"]]);
      assert.deepEqual(operationCalls(h, "creation.resolve"), [], "native selection is not a saved checkout reopen");
    });
  }
});

function rememberLocalRepo() {
  const checkouts = [];
  return {
    checkouts,
    rememberCheckout: ({ folder, machine, systemId }) => {
      if (folder !== repo.folder || machine !== null || systemId !== repo.systemId) return undefined;
      checkouts[0] = repo;
      return serviceResult(repo);
    },
  };
}

test("Creations retries a transient discovery route failure while the Space stays open", async () => {
  let rejectNext = false;
  let failures = 0;
  const h = await creationsHost({
    ...rememberLocalRepo(),
    onMachineList: () => {
      if (!rejectNext) return;
      rejectNext = false;
      failures++;
      throw new Error("Transient machine list failure");
    },
  });
  h.state.spaces.push(nativeSpace("retry-id", repo.folder, null, { name: "Retry shell" }));
  rejectNext = true;
  await visit(h);
  assert.equal(failures, 1);
  await h.tick(31_000);
  const tree = await visit(h);
  assert.deepEqual(remembers(h, repo.folder), [{ folder: repo.folder, machine: null, systemId: repo.systemId }],
    "a transient route failure must not block discovery or produce repeated writes");
  assert.equal(actionableRows(tree, repo.project).length, 1);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "retry-id"]]);
});

test("Creations retries pre-dispatch failures but not an unknown write outcome", async t => {
  const uncertain = ["write_outcome_unknown", "The write was dispatched but not confirmed."];
  for (const [name, failures, saves] of [
    ["verification failure", [["verification_failed", "The route could not be verified before dispatch."]], true],
    ["unknown outcome", [uncertain], false],
    ["unknown outcome after a busy refusal", [["service_busy", "The service refused the write before dispatch."], uncertain], false],
  ]) {
    await t.test(name, async () => {
      const persisted = rememberLocalRepo();
      let attempts = 0;
      const h = await creationsHost({
        ...persisted,
        initialSpaces: [nativeSpace("retry-open", repo.folder, null, { name: "Open checkout" })],
        identifyCheckout: identifyLocalOrchard(),
        rememberCheckout: params => {
          if (params.folder !== repo.folder) return undefined;
          const failure = failures[attempts++];
          if (failure) return serviceError(...failure);
          return persisted.rememberCheckout(params);
        },
      });
      const expectedAttempts = failures.length + Number(saves);
      const tree = await visit(h, 65);
      assert.deepEqual(remembers(h, repo.folder), Array.from({ length: expectedAttempts }, () => ({
        folder: repo.folder, machine: null, systemId: repo.systemId,
      })), "only a known pre-dispatch failure may be retried for an unchanged open directory");
      if (saves) {
        assert.deepEqual(persisted.checkouts, [repo], "rediscovery succeeds within 65 seconds and persists the row");
        assert.equal(actionableRows(tree, repo.project).filter(row => row.down.right).length, 1);
      } else {
        assert.deepEqual(persisted.checkouts, [], "the mock models an unknown write that did not commit");
        assert.equal(actionableRows(tree, "Open checkout").filter(row => row.down.right).length, 1,
          "an unconfirmed write does not replace the native Space");
      }
      await visit(h, 65);
      assert.equal(remembers(h, repo.folder).length, expectedAttempts, "persistent polling does not repeat the write");
      assert.deepEqual(h.calls, [], "rediscovery does not navigate or open a Space");
    });
  }
});

test("Creations recovers after a 20-second pre-dispatch outage without rapid retries", async t => {
  for (const [code, message] of [
    ["verification_failed", "The route could not be verified before dispatch."],
    ["service_unreachable", "The service could not be reached before sending the request."],
    ["service_busy", "The service refused the write before dispatch."],
  ]) {
    await t.test(code, async () => {
      const persisted = rememberLocalRepo();
      const failedAt = [];
      const savedAt = [];
      let elapsed = 0;
      const h = await creationsHost({
        ...persisted,
        now: () => elapsed,
        identifyCheckout: identifyLocalOrchard(),
        initialSpaces: [nativeSpace("recovering-checkout", repo.folder)],
        rememberCheckout: params => {
          if (params.folder !== repo.folder) return undefined;
          if (elapsed < 20_000) {
            failedAt.push(elapsed);
            return serviceError(code, message);
          }
          savedAt.push(elapsed);
          return persisted.rememberCheckout(params);
        },
      });
      while (elapsed < 170_000) {
        elapsed += 1_000;
        h.view.render();
        await h.tick(1_000);
      }
      assert.ok(failedAt.length >= 2 && failedAt.length <= 6,
        `expected backed-off attempts during the outage, got ${failedAt.join(", ")}`);
      assert.equal(savedAt.length, 1, "bounded backoff must recover within 150 healthy seconds without duplicate writes");
      assert.deepEqual(persisted.checkouts, [repo]);
      assert.equal(remembers(h, repo.folder).length, failedAt.length + savedAt.length);
      assert.deepEqual(h.calls, [], "rediscovery is automatic and never navigates");
    });
  }
});

test("Creations can remember an open Space after its route loads for 45 seconds", async () => {
  let machineReads = 0;
  const h = await creationsHost({
    ...rememberLocalRepo(),
    onMachineList: () => { machineReads++; },
  });
  h.state.machines = [{ name: null, layout: "loading" }];
  h.state.spaces.push(nativeSpace("loading-id", repo.folder, null, { name: "Loading shell" }));

  const readsBeforeVisit = machineReads;
  await visit(h, 45);
  assert.ok(machineReads - readsBeforeVisit <= 15, "including the native sidebar refresh, route lookups must back off");
  assert.deepEqual(remembers(h, repo.folder), [], "a loading route must not authorize a write");

  h.state.machines = [{ name: null, layout: "ready" }];
  const tree = await visit(h, 35);
  assert.deepEqual(remembers(h, repo.folder),
    [{ folder: repo.folder, machine: null, systemId: repo.systemId }],
    "the still-open Space is recorded once after the route becomes ready");
  assert.equal(actionableRows(tree, repo.project).length, 1);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "loading-id"]]);
});

test("Creations groups Open above Closed by system without duplicating a live checkout", async () => {
  const h = await creationsHost({
    checkouts: [repo, windowsRepo],
    remote: [{ id: windowsRepo.systemId, name: "windows-remote", state: "connected", temporary: false }],
    identifyCheckout: identifyLocalOrchard(),
    resolveCheckout: () => serviceResult({ ...windowsRepo, machine: "windows-remote" }),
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
  assert.deepEqual(operationCalls(h, "creation.resolve"), []);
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
  const expandedLayout = remounted.state.layout;
  const rail = structuredClone(expandedLayout);
  find(rail, "sidebar").size.px = 44;
  remounted.state.layout = rail;
  assert.equal(actionableRows(await visit(remounted, 2), closedRemote.project).length, 0);
  await remounted.click("Expand Closed on windows-renamed");
  assert.equal(actionableRows(remounted.view.render(), closedRemote.project).length, 1);
  remounted.state.layout = expandedLayout;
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
        const rail = structuredClone(h.state.layout);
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
      assert.deepEqual(operationCalls(h, "creation.resolve"), []);
    });
  }
});

test("Creations retains the native letter and color when a checkout closes and the sidebar remounts", async () => {
  const storage = new Map();
  const h = await creationsHost({ checkouts: [repo], storage, identifyCheckout: identifyLocalOrchard() });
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
  const rail = structuredClone(remounted.state.layout);
  find(rail, "sidebar").size.px = 44;
  remounted.state.layout = rail;
  const folded = actionableRows(remounted.view.render(), repo.project)[0];
  assert.equal(glyphFill(folded, "S"), "#7461e0", "the same persisted mark identifies the folded reopen action");
});

const orchardIconPath = `${repo.folder}/.waystation/icon.svg`;
const orchardIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12" viewBox="0 0 24 12">
  <rect x="1" y="1" width="10" height="10" fill="#d16c31"/>
  <circle cx="18" cy="6" r="5" fill="#227e96" opacity=".6"/>
</svg>`;

async function projectMarkHost(readIcon, spaceMarks, {
  failStage = () => false, checkout = repo, startsOpen = true, currentProject = () => checkout.project,
  identifyError = () => null, remote, known, rememberCheckout, onMachineList, shared = {},
  resolveCheckout = () => serviceResult({ ...checkout, machine: remote?.name ?? null }),
} = {}) {
  const reads = [];
  const writes = [];
  const files = new Map();
  const machine = remote?.name ?? null;
  const h = await creationsHost({
    checkouts: [checkout], known, rememberCheckout, onMachineList,
    remote: remote ? [remote] : [],
    identifyCheckout: ({ folder, machine: on, systemId }) => {
      if (folder !== checkout.folder || on !== machine || systemId !== checkout.systemId) {
        return serviceError("unregistered", "The live directory is not this registered repository.");
      }
      const code = identifyError();
      return code ? serviceError(code, "Could not identify the checkout.")
        : serviceResult({ project: currentProject(), root: repo.folder });
    },
    initialSpaces: startsOpen ? [nativeSpace("marked-id", checkout.folder, machine, { name: "Shell identity" })] : [],
    resolveCheckout,
    shared: Object.assign(shared, { "space.colors": { "marked-id": "ansi5" } }),
    layoutOptions: spaceMarks === undefined ? {} : { space_marks: spaceMarks },
    readTextFile(path, options) {
      if (path !== orchardIconPath) return files.get(path) ?? null;
      reads.push(options?.on ?? null);
      return readIcon();
    },
    writeTextFile(path, value, expected) {
      writes.push(path);
      if (failStage() || (files.get(path) ?? null) !== expected) throw new Error("Could not stage the icon");
      files.set(path, value);
      return null;
    },
  });
  return { ...h, reads, writes, files };
}

function orchardRow(tree) {
  const rows = actionableRows(tree, repo.project);
  assert.equal(rows.length, 1, "expected exactly one actionable orchard row");
  return rows[0];
}

function closedProjectRow(tree, checkout) {
  const rows = elements(tree, row => row.click && row.label?.startsWith(`Open ${checkout.project} on `) &&
    row.label.endsWith(` in ${checkout.folder}`));
  assert.equal(rows.length, 1, "expected exactly one Closed action for the saved checkout");
  return rows[0];
}

function markedOpenRow(tree) {
  const rows = actionableRows(tree, "Shell identity").filter(row => row.down.right);
  assert.equal(rows.length, 1, "expected exactly one Open row for the native Space");
  return rows[0];
}

const markImages = row => elements(row, node => typeof node.imagePath === "string");

function stagedMark(h, row) {
  const images = markImages(row);
  assert.equal(images.length, 1, "use a full-color image, not a theme-tinted SVG mask");
  const [{ imagePath: path, boxSize }] = images;
  assert.equal(boxSize, 18, "the icon fits the existing mark dimensions");
  assert.ok(!path.startsWith("/") && !path.includes(":") && !path.split("/").includes(".."),
    "the native image source is a profile-relative asset");
  const content = h.files.get(`${profile}/${path}`);
  assert.ok(content, "the rendered asset contains the bytes staged in the profile");
  return { path, content };
}

function checkoutIdentifications(h, checkout) {
  return operationCalls(h, "creation.identify").map(call => call.params)
    .filter(({ folder, systemId }) => folder === checkout.folder && systemId === checkout.systemId);
}

test("Creations shares checkout identification for Open icons and avoids idle identify churn", async t => {
  for (const startsOpen of [true, false]) {
    await t.test(startsOpen ? "Open checkout" : "Closed checkout", async () => {
      const h = await projectMarkHost(() => orchardIcon, "icon", { startsOpen });
      const row = startsOpen ? markedOpenRow : tree => closedProjectRow(tree, repo);
      const target = { folder: repo.folder, machine: null, systemId: repo.systemId };
      const original = stagedMark(h, row(await visit(h, 2)));
      if (startsOpen) assert.match(row(h.view.render()).label ?? "", /\borchard\b/, "discovery links the Open Space");
      assert.deepEqual(checkoutIdentifications(h, repo), [target],
        "loading the icon and identifying an Open directory must not issue separate requests");

      const lists = operationCalls(h, "creation.list").length;
      const reads = h.reads.length;
      const idle = await visit(h, 33);
      assert.ok(operationCalls(h, "creation.list").length > lists, "the unchanged inventory was polled");
      assert.ok(h.reads.length > reads, "the icon file is still checked on its normal cadence");
      assert.equal(stagedMark(h, row(idle)).path, original.path);
      assert.deepEqual(checkoutIdentifications(h, repo), [target],
        "the first 30-second refresh does not need another identity check");

      await visit(h, 30);
      assert.deepEqual(checkoutIdentifications(h, repo), [target, target],
        "reconciliation eventually rechecks identity once, not once per consumer");
    });
  }
});

test("Creations invalidates shared checkout identification when history removes an Open mapping", async () => {
  const checkout = { ...repo, project: "mill" };
  const known = [repo];
  let project = repo.project;
  const h = await projectMarkHost(() => orchardIcon, "icon", {
    known: () => known,
    currentProject: () => project,
    rememberCheckout: () => {
      known.push(checkout);
      return serviceResult(checkout);
    },
  });
  const initial = await visit(h, 2);
  stagedMark(h, markedOpenRow(initial));
  assert.match(markedOpenRow(initial).label ?? "", /\borchard\b/);
  const from = h.invocations.length;
  known.length = 0;
  project = checkout.project;

  const updated = await visit(h, 32);
  const requests = h.invocations.slice(from).filter(call => call.params.folder === repo.folder);
  assert.deepEqual(requests.slice(0, 2).map(call => call.operation), ["creation.identify", "creation.remember"],
    "the first inventory poll invalidates fresh proof before remembering the replacement");
  assert.match(markedOpenRow(updated).label ?? "", /\bmill\b/);
  assert.deepEqual(actionableRows(updated, repo.project), [], "the removed mapping does not survive as a Closed action");
});

test("Creations re-identifies a directory after the last Space closes and a replacement opens", async () => {
  const checkout = { ...repo, project: "mill" };
  const known = [repo];
  let project = repo.project;
  const h = await projectMarkHost(() => orchardIcon, "icon", {
    known: () => known,
    currentProject: () => project,
    rememberCheckout: () => {
      known.push(checkout);
      return serviceResult(checkout);
    },
  });
  const initial = await visit(h, 2);
  stagedMark(h, markedOpenRow(initial));
  assert.match(markedOpenRow(initial).label ?? "", /\borchard\b/);

  h.state.spaces = h.state.spaces.filter(space => space.id !== "marked-id");
  closedProjectRow(await visit(h, 1), repo); // Let discovery observe the directory with no Open Spaces.

  const from = h.invocations.length;
  project = checkout.project;
  h.state.spaces.push(nativeSpace("replacement-id", checkout.folder, null, { name: "Replacement shell" }));
  const updated = await visit(h, 2);
  const requests = h.invocations.slice(from).filter(call => call.params.folder === checkout.folder);
  assert.deepEqual(requests.slice(0, 2).map(call => call.operation), ["creation.identify", "creation.remember"],
    "opening after a gap needs fresh identification before remembering the new project, even before expiry");
  const [replacement] = actionableRows(updated, "Replacement shell").filter(row => row.down.right);
  assert.match(replacement?.label ?? "", /\bmill\b/, "the replacement Space shows the current project");
  closedProjectRow(updated, repo);
});

test("Creations actions resolve fresh despite cached checkout identification", async t => {
  for (const startsOpen of [true, false]) {
    await t.test(startsOpen ? "select a linked Open Space" : "reopen a Closed checkout", async () => {
      const remote = { id: "orchard-core", name: "remote-studio", state: "connected", temporary: false };
      const checkout = { ...repo, systemId: remote.id };
      const h = await projectMarkHost(() => orchardIcon, "icon", {
        remote, checkout, startsOpen,
        resolveCheckout: () => serviceError("checkout_changed", "The checkout changed after the last proof."),
      });
      const tree = await visit(h, 2);
      const row = startsOpen ? markedOpenRow(tree) : closedProjectRow(tree, checkout);
      stagedMark(h, row);
      assert.match(row.label ?? "", /\borchard\b/, "the action belongs to the verified project");
      assert.ok(checkoutIdentifications(h, checkout).length, "there is fresh background identity to bypass");

      await clickRow(h, row);
      assert.deepEqual(operationCalls(h, "creation.resolve").map(call => call.params), [checkout]);
      assert.deepEqual(h.calls, [], "neither select nor open when fresh action verification rejects the checkout");
    });
  }
});

async function holdNextIconRead(h, entered) {
  // Inventory and icon polling have separate timers. Step through the next
  // few icon ticks, stopping at the actual file read rather than assuming
  // its first eligible tick also dispatches it.
  for (let turn = 0; turn < 3; turn++) {
    const completion = h.tick(1_000);
    const dispatched = await Promise.race([entered.then(() => true), completion.then(() => false)]);
    if (dispatched) return { completion };
  }
  return null;
}

function foldProjectMarks(h) {
  const rail = structuredClone(h.state.layout);
  const sidebar = find(rail, "sidebar");
  sidebar.size.px = sidebar.min;
  h.state.layout = rail;
}

const cachedProjects = [
  { project: "orchard", observation: "Check the fallen branch", recommendation: "Inspect the young grafts." },
  { project: "mill", observation: "Check the loose hinge", recommendation: "Compare the grain samples." },
];
const sharedDisplayName = "Fruit Archive";
const activityProgramIcon = "icons/fixture-agent.svg";
const cachedActivity = [
  ["Blocked graft check", "blocked"],
  ["Unread graft result", "done"],
  ["Working on grafts", "working"],
  ["Pinned graft follow-up", "idle"],
];

async function cachedIconViews() {
  const shared = { layout: "waystation" };
  const configured = withService(linuxService);
  const wick = find(configured, "wick");
  wick.size.px = wick.min + 100;
  const agents = [
    ...cachedActivity.map(([title, status], i) => ({
      ...agent(`graft-${i}`, status, title, "Old pane label"),
      space: "marked-id", pinned: status === "idle",
    })),
    { ...agent("another-pane", "done", "Same display name", "Shell identity"), space: "other-id" },
    { ...agent("other-machine/pane", "done", "Same Space ID elsewhere", "Shell identity"), space: "marked-id" },
  ].map(row => ({ ...row, program: { ...program, icon: activityProgramIcon } }));
  const io = [];
  const invocations = [];
  let source = orchardIcon;
  let creation;
  const panels = await Promise.all(["observations", "wick", "agents"].map(async id => {
    const { mod, props } = find(configured, id).content;
    const state = {
      shared, layout: structuredClone(configured), liveCreations: true, creationProps: props,
      agents, terminals: [],
      spaces: [
        nativeSpace("marked-id", repo.folder, null, { name: "Shell identity" }),
        nativeSpace("other-id", "/scratch", null, { name: "Shell identity" }),
        nativeSpace("marked-id", repo.folder, "other-machine", { name: "Shell identity" }),
      ],
      machines: [{ name: null, layout: "ready" }, { name: "other-machine", layout: "ready" }],
      hc(args) { io.push([id, "hc", [...args]]); },
      readTextFile(path, options) {
        if (path === profilePreferencePath) {
          assert.equal(options?.on ?? null, null, "the service preference is local");
          return null;
        }
        io.push([id, "read", path]);
        return creation?.files.get(path) ?? null;
      },
      writeTextFile(path) { io.push([id, "write", path]); },
      exec(file, args, options) {
        const service = find(state.layout, "spaces").content.props.waystationService;
        return serviceExec(service, invocations, ({ operation, params }) => {
          const projectNames = Object.fromEntries(cachedProjects.map(({ project }) => [project, sharedDisplayName]));
          if (id === "observations" && operation === "observation.overview") {
            return serviceResult({ total: cachedProjects.length, projectNames, observations: cachedProjects.map(
              ({ project, observation }, i) => ({ id: `${project}-${i + 1}`, project, name: observation,
                status: "observation", revision: "rev:fixture" }),
            ) });
          }
          if (operation === "projects.list" && id !== "agents") {
            return serviceResult({ projects: Object.keys(projectNames), projectNames });
          }
          if (id === "wick" && operation === "wick.latest") {
            const row = cachedProjects.find(({ project }) => project === params.project);
            assert.ok(row, "Wick reads a registered project");
            return serviceResult({ project: row.project, answer: { text: row.recommendation, issueIds: [] } });
          }
          io.push([id, "unexpected operation", operation]);
          return serviceError("unexpected", `Unexpected ${operation} from ${id}`);
        })(file, args, options);
      },
    };
    return { ...await host(state, mod), state };
  }));
  await Promise.all(panels.map(h => visit(h, 2)));

  return {
    panels, shared,
    async learn() {
      creation = await projectMarkHost(() => source, undefined, { shared });
      const mark = stagedMark(creation, orchardRow(await visit(creation, 2)));
      assert.ok(creation.reads.length, "Creations must discover the icon");
      return mark.path;
    },
    async removeSource() {
      source = null;
      await creation.tick(60_000);
      assert.equal(markImages(orchardRow(await visit(creation, 2))).length, 0, "Creations drops the missing icon");
    },
    assertCacheOnly() {
      assert.deepEqual(io, [], "consumer views do not discover, read, or stage project icons");
      assert.deepEqual(new Set(invocations.map(call => call.operation)),
        new Set(["observation.overview", "projects.list", "wick.latest"]),
        "only the existing preview requests run");
    },
  };
}

function cachedIconRows(panels) {
  const [observations, wick, activity] = panels.map(h => h.view.render());
  const row = (tree, name) => {
    const item = clickable(tree, name);
    assert.ok(item, `expected an accessible row for ${name}`);
    return item;
  };
  return {
    observations: cachedProjects.map(({ observation }) => row(observations, observation)),
    wick: cachedProjects.map(({ recommendation }) => row(wick, recommendation)),
    activity: cachedActivity.map(([title]) => row(activity, title)),
    mismatches: ["Same display name", "Same Space ID elsewhere"].map(title => row(activity, title)),
  };
}

const iconPaths = row => markImages(row).map(node => node.imagePath);

function assertPreviewIcons(rows, path) {
  for (const previews of [rows.observations, rows.wick]) {
    assert.deepEqual(iconPaths(previews[0]), path ? [path] : []);
    assert.deepEqual(iconPaths(previews[1]), [], "two projects with the same display name do not share an icon");
  }
}

function assertActivityIcon(row, path, status) {
  assert.deepEqual(iconPaths(row), [path], `${status}: replace the regular rail symbol as well as the separate marker`);
  const indicators = elements(row, node => node.fill === status || node.borderColor === status);
  assert.equal(indicators.length, 1, `${status}: render only one status indicator`);
  assert.equal(indicators[0].borderColor, status, `${status}: use the status color as an outline, not a fill`);
  assert.notEqual(indicators[0].fill, status, `${status}: preserve the artwork's transparent areas`);
  assert.ok(indicators[0].borderWidth > 0, `${status}: the outline must be visible`);
  assert.deepEqual(iconPaths(indicators[0]), [path], `${status}: the outline surrounds the cached icon`);
}

function assertActivityFallback(row, status, rail) {
  assert.deepEqual(iconPaths(row), rail ? [activityProgramIcon] : []);
  assert.equal(elements(row, node => node.fill === status || node.borderColor === status).length, 1,
    `${status}: keep the original status marker without a cached icon`);
}

test("Cached project icons are reused across sidebar views without additional discovery or reads", async () => {
  const h = await cachedIconViews();
  const cold = cachedIconRows(h.panels);
  assertPreviewIcons(cold, null);
  cold.activity.forEach((row, i) => assertActivityFallback(row, cachedActivity[i][1], false));
  const path = await h.learn();
  for (const rail of [false, true]) {
    if (rail) h.panels.forEach(foldProjectMarks);
    const rows = cachedIconRows(h.panels);
    assertPreviewIcons(rows, path);
    rows.activity.forEach((row, i) => assertActivityIcon(row, path, cachedActivity[i][1]));
    rows.mismatches.forEach(row => assertActivityFallback(row, "done", rail));
    if (rail) {
      assert.ok(elements(rows.observations[1], node => typeof node.svgPath === "string" &&
        node.svgPath.endsWith("/file-text.svg")).length, "Observations keeps its rail glyph without a match");
      for (const row of [rows.observations[1], rows.wick[1]]) {
        assert.match(text(row), /\bF\b/, "the shared project display name supplies the rail fallback letter");
      }
    }
  }
  h.assertCacheOnly();
});

test("Cached project icons distinguish artwork, not SVG line endings, across machines", async t => {
  const remote = { id: "orchard-core", name: "remote-studio", state: "connected", temporary: false };
  const remoteCheckout = { ...repo, systemId: remote.id, folder: "/remote/orchard" };
  for (const [name, remoteArt, sameArt] of [
    ["LF and CRLF share one asset and project icon", orchardIcon.replaceAll("\n", "\r\n"), true],
    ["different art keeps per-checkout assets but suppresses the project icon",
      orchardIcon.replace("#d16c31", "#30834f"), false],
  ]) {
    await t.test(name, async () => {
      const h = await cachedIconViews();
      const files = new Map();
      const creation = await creationsHost({
        checkouts: [repo, remoteCheckout], remote: [remote], shared: h.shared,
        layoutOptions: { space_marks: "icon" },
        identifyCheckout({ folder, machine, systemId }) {
          const checkout = machine === null ? repo : machine === remote.name ? remoteCheckout : null;
          return checkout && folder === checkout.folder && systemId === checkout.systemId
            ? serviceResult({ project: checkout.project, root: checkout.folder })
            : serviceError("unregistered", "This directory is not a registered checkout.");
        },
        readTextFile(path, options) {
          const machine = options?.on ?? null;
          if (machine === null && path === orchardIconPath) return orchardIcon;
          if (machine === remote.name && path === `${remoteCheckout.folder}/.waystation/icon.svg`) return remoteArt;
          return files.get(path) ?? null;
        },
        writeTextFile(path, value, expected) {
          if ((files.get(path) ?? null) !== expected) throw new Error("The asset was already staged");
          files.set(path, value);
        },
      });
      const tree = await visit(creation, 2);
      const local = stagedMark({ files }, closedProjectRow(tree, repo));
      const other = stagedMark({ files }, closedProjectRow(tree, remoteCheckout));
      if (sameArt) {
        assert.equal(other.path, local.path);
        assert.ok(other.content.includes(orchardIcon), "the shared asset retains the artwork with LF line endings");
        assert.equal(files.size, 1);
      } else {
        assert.notEqual(other.path, local.path);
        assert.ok(other.content.includes(remoteArt));
      }
      assertPreviewIcons(cachedIconRows(h.panels), sameArt ? local.path : null);
      h.assertCacheOnly();
    });
  }
});

test("Cached project icons stay unused in Color and Letter and clear after Creations loses the source", async () => {
  const h = await cachedIconViews();
  const path = await h.learn();
  h.panels.forEach(foldProjectMarks);
  for (const mode of ["color", "letter", "icon"]) {
    h.panels.forEach(({ state }) => { state.layoutOptions = { space_marks: mode }; });
    const rows = cachedIconRows(h.panels);
    assertPreviewIcons(rows, mode === "icon" ? path : null);
    rows.activity.forEach((row, i) => {
      const status = cachedActivity[i][1];
      if (mode === "icon") assertActivityIcon(row, path, status);
      else assertActivityFallback(row, status, true);
    });
  }
  await h.removeSource();
  const removed = cachedIconRows(h.panels);
  assertPreviewIcons(removed, null);
  removed.activity.forEach((row, i) => assertActivityFallback(row, cachedActivity[i][1], true));
  h.assertCacheOnly();
});

test("Cached project icons do not cross layout or service scope changes", async t => {
  for (const scope of ["layout", "service"]) {
    await t.test(scope, async () => {
      const h = await cachedIconViews();
      const path = await h.learn();
      const warm = cachedIconRows(h.panels);
      assertPreviewIcons(warm, path);
      assertActivityIcon(warm.activity[0], path, "blocked");

      // Leave the producer untouched: consumer views cannot trust the old
      // published values even if Creations hasn't rerendered or polled yet.
      if (scope === "layout") h.shared.layout = "another-layout";
      else for (const { state } of h.panels) {
        find(state.layout, "spaces").content.props.waystationService = {
          ...linuxService, url: "https://other-waystation.example.test",
        };
      }
      const activity = h.panels[2].view.render();
      assertActivityFallback(clickable(activity, cachedActivity[0][0]), "blocked", false);
      await Promise.all(h.panels.slice(0, 2).map(panel => visit(panel, 2)));
      const changed = cachedIconRows(h.panels);
      assertPreviewIcons(changed, null);
      changed.activity.forEach((row, i) => assertActivityFallback(row, cachedActivity[i][1], false));
      h.assertCacheOnly();
    });
  }
});

test("Cached project icons rescope without replaying an unconfirmed Creations write on the same service", async () => {
  const h = await cachedIconViews();
  const pendingFolder = "/checkout/pending";
  const creation = await projectMarkHost(() => orchardIcon, "icon", {
    shared: h.shared,
    rememberCheckout: ({ folder }) => folder === pendingFolder
      ? serviceError("write_outcome_unknown", "The checkout write was dispatched but not confirmed.")
      : undefined,
  });
  const { path } = stagedMark(creation, orchardRow(await visit(creation, 2)));
  assertPreviewIcons(cachedIconRows(h.panels), path);

  creation.state.spaces.push(nativeSpace("pending-id", pendingFolder, null, { name: "Pending checkout" }));
  await visit(creation);
  const original = [{ folder: pendingFolder, machine: null, systemId: repo.systemId }];
  assert.deepEqual(remembers(creation, pendingFolder), original, "the open Space already had one unconfirmed write");

  h.shared.layout = "another-layout";
  creation.state.layout = structuredClone(creation.state.layout);
  const rescoped = cachedIconRows(h.panels);
  assertPreviewIcons(rescoped, null);
  assertActivityFallback(rescoped.activity[0], "blocked", false);

  // Let inventory and discovery run again without changing the service,
  // checkout directory or native Space.
  await creation.tick(31_000);
  const tree = await visit(creation);
  assert.ok(actionableRows(tree, "Pending checkout").some(row => row.down.right), "the unchanged native Space remains available");
  assert.deepEqual(remembers(creation, pendingFolder), original, "rescoping artwork must not retry an unconfirmed write");
  h.assertCacheOnly();
});

test("Space marks uses the repository SVG by default in open, closed, and folded rows", async () => {
  const h = await projectMarkHost(() => orchardIcon);
  const live = orchardRow(await visit(h, 2));
  assert.ok(h.reads.length > 0 && h.reads.every(on => on === null), "read the icon from the checkout's machine");
  assert.match(text(live), /orchard/);
  const { path, content } = stagedMark(h, live);
  const viewport = /^<svg\b[^>]*>/.exec(content)?.[0];
  assert.match(viewport ?? "", /\bwidth="(\d+(?:\.\d+)?)"[^>]*\bheight="\1"/, "the native image viewport is square");
  assert.match(viewport, /\bviewBox="0 0 24 12"/);
  assert.match(viewport, /\bpreserveAspectRatio="xMidYMid meet"/, "the wide artwork is contained, not stretched");
  assert.ok(content.includes(orchardIcon), "retain both source colors, opacity, and the transparent margins");
  assert.equal(glyphFill(live, "S"), null);

  foldProjectMarks(h);
  const liveRail = orchardRow(h.view.render());
  assert.equal(stagedMark(h, liveRail).path, path);
  assert.doesNotMatch(text(liveRail), /orchard/, "the folded row keeps its label accessible without displaying it");
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "marked-id"]]);

  h.state.spaces = [];
  const closedRail = orchardRow(await visit(h, 2));
  assert.equal(stagedMark(h, closedRail).path, path);
  assert.doesNotMatch(text(closedRail), /orchard/);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.folder ?? args?.id]),
    [["space.select", "marked-id"], ["space.new", repo.folder]], "the folded icon still opens the exact checkout");
});

test("Space marks respects explicit Color and Letter even when a repository icon exists", async t => {
  for (const mode of ["color", "letter"]) {
    await t.test(mode, async () => {
      const h = await projectMarkHost(() => orchardIcon, mode);
      const expanded = orchardRow(await visit(h, 2));
      foldProjectMarks(h);
      const folded = orchardRow(h.view.render());
      for (const [row, dotSize] of [[expanded, 9], [folded, 12]]) {
        assert.equal(markImages(row).length, 0);
        assert.equal(glyphFill(row, "S"), mode === "letter" ? "#7461e0" : null);
        if (mode === "color") {
          assert.equal(elements(row, node => node.boxSize === dotSize && node.fill === "ansi5").length, 1,
            "explicit Color keeps the existing theme-colored dot");
        }
      }
    });
  }
});

test("Space marks uses the verified worktree root for Open and Closed without changing the reopen folder", async t => {
  const checkout = { ...repo, folder: `${repo.folder}/src` };
  for (const startsOpen of [true, false]) {
    await t.test(startsOpen ? "Open Space" : "Closed checkout", async () => {
      const h = await projectMarkHost(() => orchardIcon, "icon", { checkout, startsOpen });
      const row = orchardRow(await visit(h, 2));
      assert.ok(operationCalls(h, "creation.identify").some(({ params }) =>
        params.folder === checkout.folder && params.systemId === checkout.systemId));
      assert.ok(stagedMark(h, row).content.includes(orchardIcon));
      await h.click(repo.project);
      assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.folder ?? args?.id]),
        [startsOpen ? ["space.select", "marked-id"] : ["space.new", checkout.folder]]);
    });
  }
});

test("Space marks clears a Closed icon when the saved folder belongs to a different project", async () => {
  let project = repo.project;
  const h = await projectMarkHost(() => project === repo.project ? orchardIcon
    : orchardIcon.replace("#d16c31", "#121212"), "icon", { startsOpen: false, currentProject: () => project });
  const original = stagedMark(h, orchardRow(await visit(h, 2)));

  project = "mill";
  const early = orchardRow(await visit(h, 33));
  assert.equal(h.writes.length, 1, "the 30-second icon refresh must not stage mill's SVG using orchard's cached proof");
  assert.ok(iconPaths(early).every(path => path === original.path),
    "before reconciliation the Closed orchard row may keep its old icon, but may not show mill's artwork");

  await h.tick(27_000);
  const row = orchardRow(await visit(h, 2));
  assert.equal(markImages(row).length, 0, "history cannot lend its project label to the new repository's artwork");
  assert.equal(h.writes.length, 1, "the now-unmatched repository artwork was not staged");
  assert.ok(glyphFill(row, "O"), "the historical row retains a Letter fallback");
});

test("Space marks does not use Open identity for a Closed icon after the last Space closes", async () => {
  const millIcon = orchardIcon.replace("#d16c31", "#121212");
  let project = repo.project;
  const h = await projectMarkHost(() => project === repo.project ? orchardIcon : millIcon, "icon", {
    currentProject: () => project,
  });
  assert.match(markedOpenRow(h.view.render()).label ?? "", /\borchard\b/, "discovery identified the Open Space");
  assert.equal(h.writes.length, 0, "the first icon poll has not happened yet");

  h.state.spaces = h.state.spaces.filter(space => space.id !== "marked-id");
  await h.tick(650); // Discovery observes the close before the first icon poll.
  closedProjectRow(h.view.render(), repo);
  project = "mill";
  await h.tick(500);

  const closed = closedProjectRow(h.view.render(), repo);
  assert.equal(h.writes.length, 0, "the first Closed icon poll must not stage mill's SVG with stale Open proof");
  assert.deepEqual(markImages(closed), [], "the Closed orchard row must not display mill's artwork");
});

const svgWith = content => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12">${content}</svg>`;

const exportSignature = "dGVzdC1zaWduYXR1cmU=";
const exportMetadata = `<metadata><recraft-signature>{"signed_by": "recraft", "signature_b64": "${exportSignature}", ` +
  '"signing_algo": "Ed25519", "generation_timestamp": 1, "identifier": "00000000-0000-0000-0000-000000000000"}' +
  "</recraft-signature></metadata>";
const withExportDisplay = svg => svg.replace(" viewBox=", ' style="display: block;" viewBox=');
const appendSvgContent = (svg, markup) => svg.replace("</svg>", `${markup}</svg>`);

test("Space marks stages only artwork from a supported SVG export", async t => {
  for (const [name, source] of [
    ["root display alone", withExportDisplay(orchardIcon)],
    ["metadata and signature alone", appendSvgContent(orchardIcon, exportMetadata)],
    ["root display and metadata together", appendSvgContent(withExportDisplay(orchardIcon), exportMetadata)],
  ]) {
    await t.test(name, async () => {
      const h = await projectMarkHost(() => source, "icon");
      const { path, content } = stagedMark(h, orchardRow(await visit(h, 2)));
      assert.deepEqual(h.writes, [`${profile}/${path}`], "write only the profile asset used by the row");
      assert.ok(content.includes(orchardIcon), "keep the original colors, geometry, opacity, and viewport");
      assert.doesNotMatch(content, /\bstyle\s*=|<\/?(?:metadata|recraft-signature)\b/);
      assert.ok(!content.includes(exportSignature), "no signature payload is staged");
    });
  }
});

test("Space marks rejects unsafe or malformed SVG export content", async t => {
  const exported = appendSvgContent(withExportDisplay(orchardIcon), exportMetadata);
  for (const [name, source] of [
    ["different display value", exported.replace("display: block;", "display: none;")],
    ["additional CSS declaration", exported.replace("display: block;", "display: block; opacity: .5;")],
    ["style on a shape", exported.replace("<rect ", '<rect style="display: block;" ')],
    ["script in metadata", exported.replace("</recraft-signature>", "<script>void 0</script></recraft-signature>")],
    ["external image beside metadata", appendSvgContent(exported,
      '<image href="https://example.invalid/icon.png" width="24" height="12"/>')],
    ["malformed signature closing tag", exported.replace("</recraft-signature>", "</metadata>")],
  ]) {
    await t.test(name, async () => {
      const h = await projectMarkHost(() => source, "icon");
      const row = orchardRow(await visit(h, 2));
      assert.ok(h.reads.length > 0, "exercise the icon lookup");
      assert.deepEqual(h.writes, [], "do not stage rejected input");
      assert.equal(markImages(row).length, 0);
      assert.equal(glyphFill(row, "S"), "#7461e0");
    });
  }
});

test("Space marks falls back to Letter for missing, unreadable, or unsafe repository SVG", async t => {
  for (const [name, readIcon] of [
    ["absent", () => null],
    ["read failure", () => { throw new Error("Icon file is unreadable"); }],
    ["malformed XML", () => orchardIcon.replace("</svg>", "</wrong>")],
    ["not SVG", () => "not an SVG image"],
    ["invalid path geometry", () => svgWith('<path d="invalid"/>')],
    ["invalid rectangle geometry", () => svgWith('<rect width="oops" height="10"/>')],
    ["invalid polygon geometry", () => svgWith('<polygon points="oops"/>')],
    ["invalid polyline geometry", () => svgWith('<polyline points="invalid"/>')],
    ["invalid line geometry", () => svgWith('<line x2="oops" stroke="black"/>')],
    ["shape illegally nested in a gradient", () => svgWith('<linearGradient><rect width="12" height="12"/></linearGradient>')],
    ["script", () => svgWith("<script>void 0</script>")],
    ["event handler on an accessible root", () => svgWith('<title id="a5-title">Orchard</title><rect width="24" height="12"/>')
      .replace("<svg ", '<svg role="img" aria-labelledby="a5-title" onclick="void 0" ')],
    ["external resource", () => svgWith('<image href="https://image.example.invalid/icon.png" width="24" height="12"/>')],
  ]) {
    await t.test(name, async () => {
      const h = await projectMarkHost(readIcon, "icon");
      const row = orchardRow(await visit(h, 2));
      assert.ok(h.reads.length > 0, "exercise the icon lookup rather than a path that skips it");
      assert.equal(h.writes.length, 0, "do not stage untrusted or missing content");
      assert.equal(markImages(row).length, 0);
      assert.equal(glyphFill(row, "S"), "#7461e0");
    });
  }
});

test("Space marks accepts an accessible SVG root with a title and description", async t => {
  const metadata = '<title id="a5-title">Orchard</title><desc id="a5-description">A two-color orchard mark.</desc>';
  for (const [name, aria] of [
    ["title and description references", 'aria-labelledby="a5-title a5-description"'],
    ["plain label and description reference", 'aria-label="Orchard &amp; grafting tools" aria-describedby="a5-description"'],
  ]) {
    await t.test(name, async () => {
      const source = svgWith(metadata + '<rect width="24" height="12" fill="#d16c31"/>')
        .replace("<svg ", `<svg role="img" ${aria} `);
      const h = await projectMarkHost(() => source, "icon");
      const row = orchardRow(await visit(h, 2));
      assert.ok(stagedMark(h, row).content.includes(source), "retain the safe accessibility metadata and artwork");
      assert.equal(glyphFill(row, "S"), null);
    });
  }
});

test("Space marks accepts a gradient in defs referenced by a visible shape", async () => {
  const gradient = '<defs><linearGradient id="mark"><stop offset="0" stop-color="#d16c31"/>' +
    '<stop offset="1" stop-color="#227e96"/></linearGradient></defs>';
  const shape = '<rect width="24" height="12" fill="url(#mark)"/>';
  const h = await projectMarkHost(() => svgWith(gradient + shape), "icon");
  const row = orchardRow(await visit(h, 2));
  assert.ok(stagedMark(h, row).content.includes(gradient + shape), "the local gradient and its consumer survive staging");
  assert.equal(glyphFill(row, "S"), null);
});

test("Space marks accepts valid polygon, polyline, and line artwork", async t => {
  for (const [name, shape] of [
    ["polygon", '<polygon points="1,10 12,1 23,10" fill="#d16c31"/>'],
    ["polyline", '<polyline points="1 10 12 1 23 10" fill="none" stroke="#227e96"/>'],
    ["line", '<line x2="23" y2="10" stroke="black"/>'],
  ]) {
    await t.test(name, async () => {
      const h = await projectMarkHost(() => svgWith(shape), "icon");
      const row = orchardRow(await visit(h, 2));
      assert.ok(stagedMark(h, row).content.includes(shape), "valid geometry survives staging");
      assert.equal(glyphFill(row, "S"), null);
    });
  }
});

test("Space marks looks up every eligible checkout even when earlier entries are due for refresh", async () => {
  const checkouts = Array.from({ length: 181 }, (_, n) => ({ ...repo, folder: `${repo.folder}-${n}` }));
  const folders = new Set(checkouts.map(row => row.folder));
  const reads = new Map();
  const h = await creationsHost({
    checkouts,
    layoutOptions: { space_marks: "icon" },
    identifyCheckout: ({ folder }) => folders.has(folder)
      ? serviceResult({ project: repo.project, root: folder })
      : serviceError("unregistered", "The live directory is not this registered repository."),
    readTextFile(path) {
      const iconSuffix = "/.waystation/icon.svg";
      if (!path.endsWith(iconSuffix)) return null;
      const folder = path.slice(0, -iconSuffix.length);
      if (folders.has(folder)) reads.set(folder, (reads.get(folder) ?? 0) + 1);
      return null;
    },
  });
  for (let turn = 0; turn < 75; turn++) await h.tick(1_000);
  assert.ok(reads.get(checkouts[0].folder) > 1, "the clock reached a refresh of previously checked entries");
  assert.deepEqual(checkouts.filter(({ folder }) => !reads.has(folder)), [],
    "the expiration of early entries must not starve a first lookup for the tail");
});

test("Space marks falls back to Letter when a valid icon cannot be staged", async () => {
  const h = await projectMarkHost(() => orchardIcon, "icon", { failStage: () => true });
  const row = orchardRow(await visit(h, 2));
  assert.ok(h.writes.length > 0, "exercise staging rather than a path that skips it");
  assert.equal(h.files.size, 0);
  assert.equal(markImages(row).length, 0);
  assert.equal(glyphFill(row, "S"), "#7461e0");
});

test("Space marks retains a verified icon across transient refresh failures and recovers", async t => {
  for (const [step, rejection] of [
    ["identify", "service_unreachable"],
    ["identify", "service_error"],
    ["identify", "verification_failed"],
    ["read", null],
    ["stage", null],
  ]) {
    await t.test(rejection ?? step, async () => {
      let failing = false;
      let file = orchardIcon;
      const h = await projectMarkHost(() => {
        if (failing && step === "read") throw new Error("Temporary read failure");
        return file;
      }, "icon", {
        startsOpen: false,
        identifyError: () => failing ? rejection : null,
        failStage: () => failing && step === "stage",
      });
      const readRow = async () => orchardRow(await visit(h, 2));
      const attempts = () => {
        if (step === "identify") return operationCalls(h, "creation.identify")
          .filter(({ params }) => params.folder === repo.folder).length;
        return step === "read" ? h.reads.length : h.writes.length;
      };
      const original = stagedMark(h, await readRow());

      const before = attempts();
      file = orchardIcon.replace("#d16c31", "#30834f");
      failing = true;
      await h.tick(60_000);
      const failedRefresh = await readRow();
      assert.ok(attempts() > before, `exercise the ${step} failure before checking the retained mark`);
      assert.deepEqual(markImages(failedRefresh).map(image => image.imagePath), [original.path],
        "keep displaying the last verified artwork, not a Letter or unverified replacement");
      assert.equal(h.files.size, 1);

      failing = false;
      await h.tick(60_000);
      const replacement = stagedMark(h, await readRow());
      assert.notEqual(replacement.path, original.path);
      assert.ok(replacement.content.includes(file));
    });
  }
});

test("Space marks clears a verified cached icon on a definitive refresh result", async t => {
  for (const [cause, rejection] of [
    ["unregistered checkout", "unregistered"],
    ["confirmed checkout change", "checkout_changed"],
    ["unsafe replacement", null],
  ]) {
    await t.test(cause, async () => {
      let changed = false;
      const h = await projectMarkHost(() => changed && cause === "unsafe replacement"
        ? svgWith('<script>void 0</script><rect width="24" height="12"/>') : orchardIcon, "icon", {
        startsOpen: false,
        identifyError: () => changed ? rejection : null,
      });
      stagedMark(h, orchardRow(await visit(h, 2)));

      changed = true;
      await h.tick(60_000);
      const row = orchardRow(await visit(h, 2));
      assert.equal(markImages(row).length, 0, "revoked identity or invalid artwork must not keep a cached mark");
      assert.equal(h.writes.length, 1, "nothing new was staged");
      assert.ok(glyphFill(row, "O"));
    });
  }
});

test("Space marks retains the Open icon through uncertain discovery without granting linked action proof", async () => {
  const remote = { id: "orchard-core", name: "remote-studio", state: "connected", temporary: false };
  const checkout = { ...repo, systemId: remote.id };
  let uncertain = false;
  const h = await projectMarkHost(() => orchardIcon, "icon", {
    checkout, remote,
    identifyError: () => uncertain ? "service_error" : null,
  });
  const original = stagedMark(h, markedOpenRow(await visit(h, 2)));
  const identifies = () => operationCalls(h, "creation.identify").filter(({ params }) => params.folder === repo.folder).length;
  const before = identifies();

  uncertain = true;
  await h.tick(60_000);
  const row = markedOpenRow(await visit(h, 2));
  assert.ok(identifies() > before, "the failed discovery is exercised before the Open row is checked");
  assert.deepEqual(markImages(row).map(image => image.imagePath), [original.path],
    "the mark stays with the actual Open Space, not merely its historical Closed row");
  await h.click("Shell identity");
  assert.deepEqual(operationCalls(h, "creation.resolve"), [], "the cached artwork does not give the native row a linked action");
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "marked-id"]]);
});

test("Cached project icons stay on the verified Open Space and Activity during an inconclusive machine catalog read", async () => {
  const remote = { id: "orchard-core", name: "remote-studio", state: "connected", temporary: false };
  const checkout = { ...repo, systemId: remote.id };
  let catalogUnavailable = false;
  let failures = 0;
  let file = orchardIcon;
  let project = checkout.project;
  const h = await projectMarkHost(() => file, "icon", {
    checkout, remote, currentProject: () => project,
    rememberCheckout: () => serviceError("writes_disabled", "This fixture does not remember new checkouts."),
    onMachineList() {
      if (!catalogUnavailable) return;
      failures++;
      throw new Error("Temporary machine catalog failure");
    },
  });
  const original = stagedMark(h, markedOpenRow(await visit(h, 2)));
  const title = "Remote graft check";
  const address = `${remote.name}/graft`;
  const consumerIO = [];
  const activity = await host({
    shared: h.state.shared, layout: h.state.layout, spaces: h.state.spaces, machines: h.state.machines, terminals: [],
    agents: [{ ...agent(address, "blocked", title), space: "marked-id" }],
    hc(args) { consumerIO.push(["hc", args]); },
    exec(file) { consumerIO.push(["exec", file]); },
    readTextFile(path, options) {
      if (path === profilePreferencePath) {
        assert.equal(options?.on ?? null, null, "the service preference is local");
        return null;
      }
      consumerIO.push(["read", path]);
      return null;
    },
    writeTextFile(path) { consumerIO.push(["write", path]); },
  });
  const activityRow = () => {
    const row = clickable(activity.view.render(), title);
    assert.ok(row, "the same remote agent remains actionable while Herdr still reports its machine ready");
    return row;
  };
  assertActivityIcon(activityRow(), original.path, "blocked");

  catalogUnavailable = true;
  await h.tick(60_000);
  const duringFailure = markedOpenRow(await visit(h, 2));
  assert.ok(failures > 0, "exercise the host's machine catalog failure");
  assert.deepEqual(markImages(duringFailure).map(image => image.imagePath), [original.path],
    "the last verified icon remains with the same native Open Space");
  await h.click("Shell identity");
  assert.deepEqual(operationCalls(h, "creation.resolve"), [], "the visual cache does not authorize a linked action");
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "marked-id"]]);
  const duringFailureActivity = activityRow();
  assertActivityIcon(duringFailureActivity, original.path, "blocked");
  await clickRow(activity, duringFailureActivity);
  assert.deepEqual(activity.calls.map(({ command, args }) => [command, args?.terminal]),
    [["pane.focus", address]], "the icon does not give Activity anything beyond its native pane action");

  catalogUnavailable = false;
  file = orchardIcon.replace("#d16c31", "#30834f");
  await h.tick(60_000);
  const recovered = stagedMark(h, markedOpenRow(await visit(h, 2)));
  assert.notEqual(recovered.path, original.path);
  assert.ok(recovered.content.includes(file), "a recovered catalog allows artwork to be verified and refreshed");
  assertActivityIcon(activityRow(), recovered.path, "blocked");

  project = "mill";
  await h.tick(60_000);
  const mismatched = await visit(h, 2);
  assert.equal(markImages(markedOpenRow(mismatched)).length, 0, "the Open Space cannot display a different project's icon");
  assert.equal(markImages(closedProjectRow(mismatched, checkout)).length, 0, "the historical Closed row loses the icon too");
  assertActivityFallback(activityRow(), "blocked", false);
  assert.deepEqual(consumerIO, [], "Activity never accesses the machine catalog, the checkout, or the icon file");
});

test("Space marks retains the icon on a surviving Space that joined a verified directory", async () => {
  const remote = { id: "orchard-core", name: "remote-studio", state: "connected", temporary: false };
  const checkout = { ...repo, systemId: remote.id };
  let uncertain = false;
  const h = await projectMarkHost(() => orchardIcon, "icon", {
    checkout, remote,
    identifyError: () => uncertain ? "service_error" : null,
  });
  const original = stagedMark(h, markedOpenRow(await visit(h, 2)));
  const secondOpen = tree => {
    const rows = actionableRows(tree, "Second shell").filter(row => row.down.right);
    assert.equal(rows.length, 1, "expected one native row for the second Space");
    return rows[0];
  };

  h.state.spaces.push(nativeSpace("second-id", checkout.folder, remote.name, { name: "Second shell" }));
  assert.equal(stagedMark(h, secondOpen(await visit(h, 2))).path, original.path,
    "the second Space already displayed the directory's verified mark");

  h.state.spaces = h.state.spaces.filter(space => space.id !== "marked-id");
  const identifies = () => operationCalls(h, "creation.identify").filter(({ params }) => params.folder === repo.folder).length;
  const before = identifies();
  uncertain = true;
  await h.tick(60_000);
  const survivor = secondOpen(await visit(h, 2));
  assert.ok(identifies() > before, "exercise the transient re-identification after the original Space closes");
  assert.deepEqual(markImages(survivor).map(image => image.imagePath), [original.path]);

  await h.click("Second shell");
  assert.deepEqual(operationCalls(h, "creation.resolve"), [], "the surviving Space retains no linked action proof");
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "second-id"]]);
});

test("Space marks discards cached and in-flight artwork when discovery verifies a different project", async () => {
  const replacement = { ...repo, project: "mill" };
  const known = [repo];
  let project = repo.project;
  let blockRead = false;
  const oldRead = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const h = await projectMarkHost(() => {
    if (!blockRead) return project === repo.project ? orchardIcon : null;
    blockRead = false;
    entered.resolve();
    return oldRead.promise;
  }, "icon", {
    known: () => known,
    currentProject: () => project,
    rememberCheckout: () => {
      if (!known.includes(replacement)) known.push(replacement);
      return serviceResult(replacement);
    },
  });
  stagedMark(h, markedOpenRow(await visit(h, 2)));

  // Separate the inventory poll from the icon refresh that will be held open.
  await h.tick(28_000);
  blockRead = true;
  let inFlight;
  try {
    inFlight = await holdNextIconRead(h, entered.promise);
    assert.ok(inFlight, "the old project's icon read is in flight");
    project = replacement.project;
    await h.tick(31_000);
    const tree = await visit(h, 2);
    assert.match(markedOpenRow(tree).label ?? "", /mill/, "discovery confirmed the replacement project");
    assert.equal(markImages(closedProjectRow(tree, repo)).length, 0, "the old Closed row immediately loses its cached mark");
    assert.equal(markImages(markedOpenRow(tree)).length, 0, "the new Open project must not inherit the old mark");
  } finally {
    oldRead.resolve(orchardIcon.replace("#d16c31", "#121212"));
    await inFlight?.completion;
  }
  const tree = h.view.render();
  assert.equal(markImages(closedProjectRow(tree, repo)).length, 0, "the old result cannot restore the revoked Closed mark");
  assert.equal(markImages(markedOpenRow(tree)).length, 0, "the old result cannot become artwork for the new project");
});

test("Space marks retains a Closed icon during a known core outage but not after alias reassignment", async () => {
  const remote = { id: "orchard-core", name: "orchard-remote", state: "connected", temporary: false };
  const checkout = { ...repo, systemId: remote.id };
  let file = orchardIcon;
  const h = await projectMarkHost(() => file, "icon", { checkout, remote, startsOpen: false });
  const closedCheckout = tree => closedProjectRow(tree, checkout);
  const original = stagedMark(h, closedCheckout(await visit(h, 2)));
  assert.ok(h.reads.every(on => on === remote.name), "read from the verified remote, not the local homonymous path");
  const readsBeforeOutage = h.reads.length;

  h.state.remote = [{ ...remote, state: "asleep" }];
  h.state.machines = h.state.machines.filter(slot => slot.name !== remote.name);
  await h.tick(60_000);
  const offline = closedCheckout(await visit(h, 2));
  assert.match(offline.label, /Unavailable/, "artwork does not make the route usable");
  assert.deepEqual(markImages(offline).map(image => image.imagePath), [original.path]);
  assert.equal(h.reads.length, readsBeforeOutage, "no icon file reads through an unavailable route");

  h.state.remote = [remote];
  h.state.machines.push({ name: remote.name, layout: "ready" });
  file = orchardIcon.replace("#d16c31", "#30834f");
  await h.tick(60_000);
  const recovered = stagedMark(h, closedCheckout(await visit(h, 2)));
  assert.notEqual(recovered.path, original.path);
  assert.ok(recovered.content.includes(file));

  h.state.remote = [{ ...remote, id: "replacement-core" }];
  const readsBeforeReassignment = h.reads.length;
  await h.tick(60_000);
  const reassigned = closedCheckout(await visit(h, 2));
  assert.equal(markImages(reassigned).length, 0, "a reused alias cannot carry the old core's mark");
  assert.equal(h.reads.length, readsBeforeReassignment, "never load through the same alias on a different core");
});

test("Space marks ignores an in-flight icon read from before a route outage", async () => {
  const remote = { id: "orchard-core", name: "orchard-remote", state: "connected", temporary: false };
  const checkout = { ...repo, systemId: remote.id };
  const oldRead = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let blockRead = false;
  let file = orchardIcon;
  const h = await projectMarkHost(() => {
    if (!blockRead) return file;
    blockRead = false;
    entered.resolve();
    return oldRead.promise;
  }, "icon", { checkout, remote, startsOpen: false });
  const row = tree => closedProjectRow(tree, checkout);
  const original = stagedMark(h, row(await visit(h, 2)));

  // Let the inventory poll finish at 30s from mount. The icon was first
  // loaded one tick later, so only its read should be in flight at the outage.
  await h.tick(28_000);
  blockRead = true;
  let inFlight;
  try {
    inFlight = await holdNextIconRead(h, entered.promise);
    assert.ok(inFlight, "the remote icon read has begun");
    h.state.remote = [{ ...remote, state: "asleep" }];
    h.state.machines = h.state.machines.filter(slot => slot.name !== remote.name);
    assert.match(row(h.view.render()).label, /Unavailable/);

    h.state.remote = [remote];
    h.state.machines.push({ name: remote.name, layout: "ready" });
    await h.tick(60_000);
    assert.doesNotMatch(row(h.view.render()).label, /Unavailable/, "the same core is back before the old read finishes");
  } finally {
    oldRead.resolve(orchardIcon.replace("#d16c31", "#121212"));
    await inFlight?.completion;
  }
  assert.equal(stagedMark(h, row(h.view.render())).path, original.path,
    "a response started on the old route cannot replace the verified cached icon");

  file = orchardIcon.replace("#d16c31", "#30834f");
  await h.tick(60_000);
  assert.ok(stagedMark(h, row(await visit(h, 2))).content.includes(file));
});

test("Space marks refreshes an unchanged, replaced, and removed repository icon", async () => {
  let file = orchardIcon;
  const h = await projectMarkHost(() => file, "icon");
  const original = stagedMark(h, orchardRow(await visit(h, 2)));
  const previousReads = h.reads.length;
  await h.tick(60_000);
  assert.equal(stagedMark(h, orchardRow(await visit(h, 2))).path, original.path);
  assert.ok(h.reads.length > previousReads, "the still-mounted sidebar rechecks the repository file");
  assert.equal(h.writes.length, 1, "unchanged content does not rewrite the staged image");

  file = orchardIcon.replace("#d16c31", "#30834f");
  await h.tick(60_000);
  const replacement = stagedMark(h, orchardRow(await visit(h, 2)));
  assert.notEqual(replacement.path, original.path, "changed content gets a new native image cache key");
  assert.ok(replacement.content.includes(file), "the new key points to the replacement artwork");
  assert.equal(h.writes.length, 2);

  file = null;
  await h.tick(60_000);
  const row = orchardRow(await visit(h, 2));
  assert.equal(markImages(row).length, 0);
  assert.equal(glyphFill(row, "S"), "#7461e0");
});

test("Creations leaves a rejected discovery as an ordinary native Space", async t => {
  for (const [code, message] of [
    ["unregistered", "Checkout origin is unregistered."],
    ["writes_disabled", "Checkout writes are disabled."],
  ]) {
    await t.test(code, async () => {
      const folder = "/checkout/unrecorded";
      const h = await creationsHost({
        initialSpaces: [nativeSpace("ordinary-id", folder, null, { name: "Ordinary checkout" })],
        rememberCheckout: () => serviceError(code, message),
      });
      assert.equal(actionableRows(await visit(h), "Ordinary checkout").length, 1);
      assert.deepEqual(remembers(h, folder), [{ folder, machine: null, systemId: repo.systemId }],
        "no replacement request or repeat attempt on each discovery poll");
      await h.click("Ordinary checkout");
      assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "ordinary-id"]]);
      h.state.spaces = [];
      assert.equal(actionableRows(h.view.render(), "Ordinary checkout").length, 0);
    });
  }
});

test("Creations loads configured projects when the Linux window arrives after mount", async () => {
  const h = await creationsHost({ window: null, checkouts: [repo] });
  assert.match(text(h.view.render()), /Ordinary shell/);
  assert.deepEqual(h.invocations, [], "do not start the configured adapter before the platform is known");

  h.state.window = { platform: "linux" };
  h.view.render();
  await h.settle();
  assert.deepEqual(h.invocations, [], "render must not launch the configured adapter");
  await h.tick();
  assert.ok(clickable(h.view.render(), repo.project));
  await h.tick();
  assert.ok(operationCalls(h, "creation.list").length, "inventory loads once the platform is available");
});

test("Creations must verify the checkout after the async machine read, before opening", async () => {
  let armed = false;
  let present = true;
  const h = await creationsHost({
    checkouts: [repo],
    onMachineList: () => { if (armed) present = false; },
    resolveCheckout: () => present ? serviceResult({ ...repo, machine: null })
      : serviceError("unavailable", "Checkout no longer exists."),
  });
  armed = true;
  await h.click(repo.project);
  assert.equal(present, false, "fixture removes the checkout during the machine read");
  assert.deepEqual(operationCalls(h, "creation.resolve").map(call => call.params), [repo],
    "the action must ask the adapter to verify the exact checkout");
  assert.deepEqual(h.calls, [], "a successful resolve from before the machine read cannot authorize opening");
});

test("Creations selects a checkout Space whose starting folder has a trailing separator", async () => {
  const openFolder = `${repo.folder}/`;
  const h = await creationsHost({
    checkouts: [repo], resolveCheckout: () => serviceResult({ ...repo, machine: null }),
    identifyCheckout: identifyLocalOrchard(openFolder),
  });
  h.state.spaces.push(nativeSpace("Checkout Space", openFolder, null, { name: repo.project }));
  assert.equal(actionableRows(await visit(h, 2), repo.project).length, 1);
  await h.click(repo.project);
  assert.deepEqual(h.calls.map(({ command, args }) => [command, args?.id]), [["space.select", "Checkout Space"]]);
});

test("Creations can reopen a newly launched Space immediately after it appears and closes", async () => {
  const h = await creationsHost({
    checkouts: [repo], resolveCheckout: () => serviceResult({ ...repo, machine: null }), now: () => 10_000,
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

function activityFoldFixture(agents = [
  agent("t1", "blocked", "Choose a direction"),
  agent("remote/t1", "done", "Finished the draft"),
  agent("t2", "working", "Explore the garden"),
  { ...agent("t3", "idle", "Idle pinned"), pinned: true },
]) {
  // Other fixed neighbors and dividers keep their height throughout these tests.
  const fixedChrome = 200;
  const observationsHeight = fixture => find(fixture.layout, "observations").size.px;
  const state = {
    storage: new Map(), shared: { layout: "waystation" }, layout: structuredClone(layout),
    viewportHeight: 600 + fixedChrome + find(layout, "observations").size.px,
    viewportSize() { return { width: 1000, height: this.viewportHeight }; },
    agents,
    machines: [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }],
    spaces: [], terminals: [],
    // Feed actual resize requests back as committed native layout snapshots.
    onRun(command, { id, px, weight } = {}) {
      if (command !== "layout.resize") return;
      const snapshot = structuredClone(this.layout);
      const panel = find(snapshot, id);
      assert.ok(panel, "a resize must specify a real panel");
      assert.ok(px === undefined ? Number.isFinite(weight) && weight > 0 : Number.isFinite(px) && weight === undefined,
        "a resize must specify either a pixel height or a positive weight");
      panel.size = px === undefined ? { weight }
        : { px: Math.min(panel.max ?? Infinity, Math.max(panel.min ?? 0, px)) };
      this.layout = snapshot;
    },
  };
  const availableHeight = (fixture = state) => fixture.viewportSize().height - fixedChrome - observationsHeight(fixture);
  const activityHeight = (fixture = state, budget = availableHeight(fixture)) => {
    const above = find(fixture.layout, "spaces");
    const activity = find(fixture.layout, "agents");
    assert.ok(above.size.weight > 0 && above.size.px === undefined, "Creations can take the released height");
    return activity.size.px ?? budget * activity.size.weight / (above.size.weight + activity.size.weight);
  };
  const measured = new WeakMap();
  const paint = async (mounted, fixture = state) => {
    for (let turn = 0; turn < 5; turn++) {
      const tree = mounted.view.render();
      const width = find(fixture.layout, "sidebar").size.px;
      const height = activityHeight(fixture);
      const previous = measured.get(mounted);
      if (previous?.width === width && previous.height === height) return tree;
      measured.set(mounted, { width, height });
      // layout() supplies the saved sizing rule, not the measured bounds of the block.
      const [observer] = elements(tree, node => typeof node.sizeChange === "function");
      assert.ok(observer, "the activity block observes native size changes");
      await observer.sizeChange({ width, height }, mounted.cx);
      await mounted.settle();
    }
    assert.fail("the activity block did not reach a stable size");
  };
  return { state, availableHeight, activityHeight, paint };
}

test("activity sections release sidebar space in either fold order and restore from the rail after remount", { skip: !custom }, async () => {
  const ready = "Ready for you";
  const possibilities = "Possibilities";
  const { state, availableHeight, activityHeight, paint: paintActivity } = activityFoldFixture();
  const h = await host(state);
  const paint = async (mounted, fixture) => {
    const tree = await paintActivity(mounted, fixture);
    assertFixedPanelDivider(fixture.layout, "observations");
    return tree;
  };
  const control = (tree, title, folded) => {
    const label = `${folded ? "Expand" : "Collapse"} ${title}`;
    const button = clickable(tree, label);
    assert.ok(button?.tabStop && !button.isDisabled, `expected a keyboard-reachable control: ${label}`);
    assert.match(text(button), /\b2\b/, `${title} keeps its count`);
    return button;
  };
  const check = (tree, folded) => {
    for (const [title, labels] of [[ready, ["Choose a direction", "Finished the draft"]],
      [possibilities, ["Explore the garden"]]]) {
      control(tree, title, folded.has(title));
      for (const label of labels) assert.equal(Boolean(clickable(tree, label)), !folded.has(title), label);
    }
    assert.ok(clickable(tree, "Idle pinned"), "folding keeps the pinned idle row visible");
    return tree;
  };
  const parent = findParent(state.layout, "agents");
  const index = parent.children.findIndex(node => node.id === "agents");
  assert.equal(parent.type, "column");
  assert.equal(parent.children[index - 1]?.id, "spaces");
  const preceding = assertFixedPanelDivider(state.layout, "observations");
  assert.ok(preceding.id === "agents" || (preceding === parent && index === parent.children.length - 1),
    "the activity block or its group sits immediately above Observations");
  const creationsSpace = () => availableHeight() - activityHeight();
  // Track the fixed row descriptions ahead of this heading. Only its own
  // section changes during a toggle; native padding and gaps are not measured here.
  const heightBefore = (tree, heading) => {
    let height = 0;
    const visit = node => {
      if (node === heading) return true;
      if (!node?.items) return false;
      if (Number.isFinite(node.layoutStyle.h) && !elements(node, child => child === heading).length) {
        height += node.layoutStyle.h;
      } else if (node.items.some(visit)) return true;
      return false;
    };
    assert.ok(visit(tree), "the heading is in the rendered activity list");
    return height;
  };
  const folded = new Set();
  let tree = check(await paint(h, state), folded);
  const expandedSpace = creationsSpace();
  const tallerBudget = availableHeight() + 120;
  const expandedHeightInTallerWindow = activityHeight(state, tallerBudget);
  let foldedRail;
  for (const [first, second] of [[ready, possibilities], [possibilities, ready]]) {
    for (const title of [first, second, first, second]) {
      const wasFolded = folded.has(title);
      const button = control(tree, title, wasFolded);
      const before = creationsSpace();
      const headingBefore = before + heightBefore(tree, button);
      await clickRow(h, button);
      if (wasFolded) folded.delete(title);
      else folded.add(title);
      tree = check(await paint(h, state), folded);
      const after = creationsSpace();
      assert.ok(wasFolded ? after < before : after > before,
        `${title}: folding releases space to Creations and reopening takes it back`);
      const headingAfter = after + heightBefore(tree, control(tree, title, !wasFolded));
      assert.ok(wasFolded ? headingAfter < headingBefore : headingAfter > headingBefore,
        `${title}: the heading moves toward Observations on fold and returns on reopen`);
      if (folded.size === 2) {
        foldedRail = { ...state, shared: { ...state.shared }, storage: new Map(state.storage), layout: structuredClone(state.layout) };
      }
    }
    assert.equal(creationsSpace(), expandedSpace, "reopening both restores the expanded allocation");
    assert.equal(activityHeight(state, tallerBudget), expandedHeightInTallerWindow,
      "the restored allocation still responds to window height as it did before folding");
  }
  assert.deepEqual(h.calls.filter(({ command, args }) => command !== "layout.resize" || args.id !== "agents"), [],
    "folding must not alter another panel, acknowledge, or focus anything");

  assert.ok(foldedRail);
  find(foldedRail.layout, "sidebar").size.px = 44;
  const remounted = await host(foldedRail);
  tree = check(await paint(remounted, foldedRail), new Set([ready, possibilities]));
  await clickRow(remounted, control(tree, ready, true));
  tree = check(await paint(remounted, foldedRail), new Set([possibilities]));
  await clickable(tree, "Finished the draft").click({}, remounted.cx);
  assert.deepEqual(remounted.calls.filter(({ command }) => command !== "layout.resize")
    .map(({ command, args }) => [command, args?.terminal]), [["pane.focus", "remote/t1"]]);
  foldedRail.layout = layout;
  foldedRail.shared.layout = "another-profile";
  assert.ok(clickable(remounted.view.render(), "Explore the garden"), "a different layout starts expanded");
});

test("activity reopening does not shrink the panel after the viewport contracts while folded", { skip: !custom }, async () => {
  const { state, activityHeight, paint } = activityFoldFixture();
  const h = await host(state);
  let tree = await paint(h);
  assert.equal(activityHeight(), 300, "the activity block starts with half the 600px budget");
  const collapse = clickable(tree, "Collapse Possibilities");
  assert.ok(collapse);
  await clickRow(h, collapse);
  tree = await paint(h);
  assert.ok(clickable(tree, "Expand Possibilities"));
  assert.ok(activityHeight() < 300, "folding initially releases space");

  state.viewportHeight -= 200;
  await paint(h);
  await h.tick(1_000);
  tree = await paint(h);
  const foldedHeight = activityHeight();
  const expand = clickable(tree, "Expand Possibilities");
  assert.ok(expand, "the viewport contracted while Possibilities remained folded");
  await clickRow(h, expand);
  tree = await paint(h);
  assert.ok(clickable(tree, "Explore the garden"));
  assert.ok(activityHeight() >= foldedHeight,
    `reopening shrank Activity from ${foldedHeight}px to ${activityHeight()}px`);
  assert.equal(activityHeight(), 200, "reopening restores half the new 400px budget");
});

test("activity folding keeps the pinned idle row fully visible when the remaining list fits", { skip: !custom }, async () => {
  const ready = Array.from({ length: 5 }, (_, index) => agent(`r${index}`, "blocked", `Ready agent ${index}`));
  const working = Array.from({ length: 4 }, (_, index) => agent(`w${index}`, "working", `Working agent ${index}`));
  const pin = { ...agent("p1", "idle", "Idle pinned"), pinned: true };
  const { state, availableHeight, activityHeight, paint } = activityFoldFixture([...ready, ...working, pin]);
  const observations = find(state.layout, "observations");
  const openHeight = observations.size.px;
  observations.size.px = observations.min;
  const viewport = state.viewportSize();
  assert.equal(availableHeight(), 736);
  const h = await host(state);
  const collapse = clickable(await paint(h), "Collapse Ready for you");
  assert.ok(collapse);
  assert.equal(activityHeight(), 368);
  await clickRow(h, collapse);

  // The wide list describes fixed-height rows inside vertical containers.
  // Project those rows into the unscrolled viewport, including insets.
  const contentBounds = (node, pinAction, top = 0) => {
    const { h, pt = 0, pb = 0, gap = 0, border_t = 0 } = node.layoutStyle;
    if (Number.isFinite(h)) {
      return { height: h, pin: elements(node, child => child === pinAction).length ? [top, top + h] : null };
    }
    let height = pt + border_t;
    let pinBounds = null;
    for (const [index, child] of node.items.filter(item => item?.items).entries()) {
      if (index) height += gap;
      const bounds = contentBounds(child, pinAction, top + height);
      height += bounds.height;
      pinBounds ??= bounds.pin;
    }
    return { height: height + pb, pin: pinBounds };
  };
  const assertPinFits = tree => {
    assert.ok(clickable(tree, "Expand Ready for you"));
    for (const row of ready) assert.ok(!clickable(tree, row.title), `${row.title} is folded away`);
    for (const row of working) assert.ok(clickable(tree, row.title), `${row.title} stays listed`);
    const pinAction = clickable(tree, "Unpin: Idle pinned");
    assert.ok(pinAction);
    const bounds = contentBounds(tree, pinAction);
    assert.ok(bounds.pin, "the pin is in a fixed-height row");
    const [top, bottom] = bounds.pin;
    const height = activityHeight();
    const epsilon = 1e-6; // Weighted heights can pick up floating-point error.
    assert.ok(top >= 0 && bottom <= height + epsilon,
      `the pinned row at ${top}–${bottom}px is clipped by the ${height}px activity block`);
    assert.ok(bounds.height <= height + epsilon, "all remaining rows and the bottom inset fit without scrolling");
    assert.ok(height < availableHeight() / 2, "folding releases space beyond the remaining content");
  };
  assertPinFits(await paint(h));

  // Opening the fixed neighbor reduces Activity's budget without resizing the window.
  const opened = structuredClone(state.layout);
  find(opened, "observations").size.px = openHeight;
  state.layout = opened;
  assert.deepEqual(state.viewportSize(), viewport);
  assert.equal(availableHeight(), 600);
  assertPinFits(await paint(h));
});

test("activity folding releases spare height even when Ready for you only has a pin", { skip: !custom }, async () => {
  const ready = "Ready for you";
  const possibilities = "Possibilities";
  const { state, activityHeight, paint } = activityFoldFixture([
    { ...agent("p1", "blocked", "Pinned attention"), pinned: true },
    agent("t2", "working", "Ordinary work"),
  ]);
  const h = await host(state);
  let tree = await paint(h);
  const expandedHeight = activityHeight(); // 300px, with only two rows and two headings.
  for (const [first, second] of [[ready, possibilities], [possibilities, ready]]) {
    const folded = new Set();
    for (const title of [first, second, first, second]) {
      const reopening = folded.has(title);
      const action = clickable(tree, `${reopening ? "Expand" : "Collapse"} ${title}`);
      assert.ok(action, `${title} has its own fold control`);
      const before = activityHeight();
      await clickRow(h, action);
      if (reopening) folded.delete(title);
      else folded.add(title);
      tree = await paint(h);
      assert.ok(reopening ? activityHeight() > before : activityHeight() < before,
        `${title} ${reopening ? "takes back" : "releases"} space when toggled in the ${first}-first order`);
      assert.ok(clickable(tree, "Unpin: Pinned attention"), "the only Ready row stays available");
      assert.equal(Boolean(clickable(tree, "Ordinary work")), !folded.has(possibilities));
    }
    assert.equal(activityHeight(), expandedHeight, "reopening both restores the allocation");
  }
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
