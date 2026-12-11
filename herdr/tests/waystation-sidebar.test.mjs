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
  const node = { items: [], click: null, down: {}, up: {}, label: null, tip: null, fill: null };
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
        if (key === "on_mouse_up") target.up[args[0]] = args[1];
        if (key === "accessibility_label") target.label = args[0];
        if (key === "tooltip") target.tip = args[0];
        if (key === "bg") target.fill = args[0];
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
  const cx = {
    notify() { if (rendering) throw new Error("cx.notify() is not allowed during the render phase"); },
    stop_propagation() {},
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
    setShared: () => null,
    closeOverlay: () => null,
    openOverlay: args => calls.push({ command: "overlay", args }),
    exec: (file, args, options) => state.exec?.(file, args, options) ?? null,
    hc: args => state.hc?.(args) ?? null,
    keys: () => [],
    updates: () => ({ app: {}, mode: "" }),
    watchFolder: () => null,
  };
  const ui = { View: class {}, div: makeElement, h_flex: makeElement,
    v_flex: makeElement, image: makeElement, svg: makeElement,
    Button: { new: makeElement },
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
  return { view, calls, cx, settle, tick };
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

const repo = { project: "orchard", systemId: "linux-core", folder: "/checkout/orchard" };
const windowsRepo = { project: repo.project, systemId: "windows-core", folder: "C:\\Work Area\\orchard" };
const nativeSpace = (id, folder, machine = null, fields = {}) => ({
  id, folder, machine, name: id, active: false, tabs: [], ...fields,
});
const json = value => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });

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
