// Run with: node --experimental-vm-modules --test herdr/tests/wick-dashboard.test.mjs
// Description-level Herdr host: real mod, fake GPUI, time, layout and adapter.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import vm from "node:vm";
import {
  archiveSource, evidence as publicationEvidence, excerpt, factText, figure, imaginationText,
  interpretationText, invalidPublications, notebook, page,
} from "../../tests/herdr-wick-publication-fixtures.mjs";
import {
  addMagazineIllustration, copy as magazineCopy, magazineAddress, magazineBundle, magazineReaderPage,
  magazineScope, portfolio as magazinePortfolio, privateSentinel, readerDestinationKey, sealMagazinePage,
  unsupportedConnection,
} from "../../tests/herdr-wick-magazine-fixtures.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const layoutSource = JSON.parse(await readFile(resolve(root, "layouts/waystation.json"), "utf8"));
const day = "2026-12-13";
const capturedAt = Date.parse(`${day}T12:00:00Z`);
const epoch = capturedAt + 120_000;
const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const alpha = { project: "alpha", projects: ["alpha"] };
const portfolio = { project: null, projects: ["alpha", "beta"] };
const original = { project: "oldalpha", projects: ["oldalpha"] };
const empty = { project: null, projects: [] };
const firstRun = { id: id(101), deadline: epoch + 300_000 };
const nextRun = { id: id(102), deadline: epoch + 300_000 };
const zeroLabel = "Orchard field trials and cold-weather nursery notes";
const nonzeroLabel = "Comparative soil and nutrient measurements";

function edition(number, scope, brief, blocks = [], series = []) {
  return {
    id: id(number), scope, capturedAt: capturedAt + number * 1_000, publishedAt: capturedAt + number * 1_000 + 500,
    document: { version: 1, brief: { text: brief, refs: scope.projects.slice(0, 1) }, blocks },
    evidence: {
      projects: scope.projects.map(project => ({ project })),
      issues: scope.projects.map(project => ({ id: `${project}-1`, project })),
      series,
    },
  };
}

const paragraph = text => ({ type: "text", text, refs: [] });
const bars = { type: "bars", series: "open", title: "Open" };
const counts = [{ id: "open", unit: "issues", values: [
  { label: zeroLabel, value: 0 }, { label: nonzeroLabel, value: 7 },
] }];
const saved = edition(1, alpha, "Read the orchard briefing before starting work.", [
  paragraph("Reserve a dry shelf for the field samples."),
]);
const published = edition(2, alpha, "The new orchard briefing covers the frost damage.");
const otherScope = edition(3, portfolio, "The portfolio briefing compares both field sites.");
const latest = (scope, edition = null, run = null, outcome = null) => ({ scope, available: true, edition, run, outcome });
const refresh = (scope, status, run = null, latestEditionId = null) => ({ scope, status, run, latestEditionId });
const disconnected = Symbol("adapter transport failed");

function gate() {
  let release;
  const reply = new Promise(resolve => { release = resolve; });
  return { reply, release };
}

function elements(node) {
  return node?.items ? [node, ...node.items.flatMap(elements)] : [];
}

function text(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node?.items?.map(text).join(" ").replace(/\s+/g, " ").trim() ?? "";
}

function element(kind, content, input) {
  const node = { kind, items: content === undefined ? [] : [content], input, attributes: new Map() };
  const builder = new Proxy(node, {
    get(target, key) {
      if (key === "then") return undefined;
      if (key in target) return target[key];
      return (...args) => {
        if (key === "child") node.items.push(args[0]);
        else if (key === "children") node.items.push(...args[0]);
        else if (key === "when") {
          if (args[0]) args[1](builder);
        } else node.attributes.set(key, args[0] ?? true);
        return builder;
      };
    },
  });
  return builder;
}

const command = "/fixture/bin/node";
const prefix = ["/fixture/Waystation Tools/waystation-herdr.mjs"];
const originalOrigin = "https://orchard.fixture.invalid:8443";
const modifiers = { shift: false, control: false, alt: false, platform: false, function: false };
const keyEvent = key => ({ key, keystroke: key, modifiers, is_held: false });

async function host(respond, {
  project = "alpha", zoom = 1, sidebarHidden = false, destination, initiallySelected = true,
  contentHeight = () => 2_400, separateObserverStorage = false, observerOnly = false,
} = {}) {
  const layout = structuredClone(layoutSource);
  const nodes = node => [node, ...(node.children ?? []).flatMap(nodes)];
  const routing = nodes(layout).find(node => node.id === "spaces").content.props;
  if (sidebarHidden) nodes(layout).find(node => node.id === "sidebar").hidden = true;
  const spacer = nodes(layout).find(node => node.id === "work-bottom");
  const observerBlock = spacer && nodes(spacer).find(node =>
    node.type === "block" && node.content?.mod === "wick-dashboard" && node.content.props?.observer === true);
  const spaceId = "fixture-space", tabId = "fixture-dashboard", paneId = "fixture-dashboard-pane";
  const shellTabId = "fixture-shell";
  const props = { space: spaceId, tab: tabId, pane: paneId };
  const calls = [], sweeps = [], commands = [], failures = [], timers = new Set(), shared = new Map();
  const destinationKey = readerDestinationKey(spaceId);
  const probeKey = `waystation.wick-magazine-probe.v1:${spaceId}`;
  if (destination) shared.set(destinationKey, destination);
  const frames = { dashboard: 0, observer: 0 };
  let viewProps = props;
  let selected = !observerOnly && initiallySelected, rendering = false, tree, painted = "", now = epoch, focus, uuid = 1_000;
  let size = { width: 840, height: 480 }, measured = new Map();
  const configure = (origin, pin) => {
    routing.waystationService = { command, args: prefix, url: origin, ...(pin === null ? {} : { project: pin }) };
  };
  configure(originalOrigin, project);

  function task(fn) {
    try {
      Promise.resolve(fn(cx)).catch(error => failures.push(error));
    } catch (error) {
      failures.push(error);
    }
  }

  function timer(delay, fn, repeat = false) {
    const entry = { due: now + delay, delay, fn, repeat, owner: viewProps };
    timers.add(entry);
    return { cancel: () => timers.delete(entry) };
  }

  const cx = {
    notify() { assert.equal(rendering, false, "GPUI does not allow notify during render"); },
    spawn: task,
    timer: { after: (ms, fn) => timer(ms, fn), every: (ms, fn) => timer(ms, fn, true) },
    sleep: ms => new Promise(resolve => timer(ms, resolve)),
    focus_handle() {
      const handle = { focus: () => { focus = handle; }, is_focused: () => focus === handle };
      return handle;
    },
    stop_propagation() {},
    open_url: url => commands.push(["open_url", url]),
  };

  const scrollPositions = new WeakMap();
  function scrollHandle() {
    const state = { y: 0, height: 0, reveal: null, nextOffset: null };
    const handle = {
      offset: () => ({ x: 0, y: state.y }),
      viewport_size: () => ({ width: size.width / zoom, height: size.height / zoom }),
      content_size: () => ({ width: size.width / zoom, height: state.height }),
      scroll_to_item(index) { state.reveal = index; },
    };
    scrollPositions.set(handle, state);
    return handle;
  }

  function applyScrollLayout(node) {
    const handle = node.attributes.get("track_scroll");
    const state = scrollPositions.get(handle);
    if (!state) return;
    const viewport = handle.viewport_size().height;
    if (state.nextOffset !== null) {
      state.y = state.nextOffset;
      state.nextOffset = null;
    }
    state.height = Math.max(viewport, contentHeight(node));
    state.y = Math.min(state.y, state.height - viewport);
    if (state.reveal == null) return;
    const index = state.reveal;
    state.reveal = null;
    const child = node.items[index];
    assert.ok(child?.attributes, "scroll_to_item addresses a direct child in the laid-out scroll area");
    // Model the explicit child geometry used by the native scroll marker.
    // Herdr 0.1.21 scroll.rs measures the requested child at prepaint and
    // schedules the offset change on the next window frame.
    const top = child.attributes.get("top") ?? 0;
    const height = child.attributes.get("h") ?? child.attributes.get("size") ?? 1;
    const bottom = top + height;
    let next = state.y;
    if (height > viewport || top < state.y) next = top;
    else if (bottom > state.y + viewport) next = bottom - viewport;
    next = Math.max(0, Math.min(next, state.height - viewport));
    if (next !== state.y) state.nextOffset = next;
  }

  function inputState({ value = "", placeholder = "" } = {}) {
    const handlers = new Map();
    return {
      placeholder,
      value: () => value,
      set_value: next => { value = next; },
      on(event, handler) { handlers.set(event, handler); return true; },
      focus() {}, blur() {}, release: () => true,
      type(next) { value = next; task(() => handlers.get("change")?.({}, cx)); },
      submit() {
        if (!handlers.has("submit")) return false;
        task(() => handlers.get("submit")({}, cx));
        return true;
      },
    };
  }

  const api = {
    layout: () => layout, layoutOptions: () => ({}), props: () => viewProps,
    settings: () => ({ zoom }),
    window: () => ({ platform: "linux", active: true, visible: true }),
    placement: () => null,
    theme: () => new Proxy({}, { get: (_target, token) => String(token) }),
    machines: () => [{ name: null, layout: "ready" }],
    spaces: () => [{ id: spaceId, name: "Fixture space", active: true, machine: null, tabs: [
      { id: shellTabId, active: !selected, name: "Shell", panes: 1 },
      ...(observerOnly ? [] : [{ id: tabId, active: selected, name: "Wick Dashboard", panes: 1 }]),
    ] }],
    focused: () => ({
      space: spaceId, tab: selected ? tabId : shellTabId,
      pane: selected ? paneId : "fixture-shell-pane", terminal: selected ? null : "fixture-shell",
    }),
    panes: () => [
      ...(observerOnly ? [] : [{ pane: paneId, mod: "wick-dashboard", tab: tabId, terminal: null, focused: selected }]),
      { pane: "fixture-shell-pane", terminal: "fixture-shell", tab: shellTabId, focused: !selected },
    ],
    nextCommand: () => new Promise(() => {}),
    checking: () => false,
    appHome: () => "/fixture/dashboard-profile",
    readTextFile: async () => null, // These dashboard-only fixtures have no saved URL override.
    writeTextFile: async () => assert.fail("the dashboard cannot write profile settings"),
    shared: key => structuredClone(shared.get(key) ?? null),
    setShared: (key, value) => { shared.set(key, structuredClone(value)); return null; },
    run: (...args) => { commands.push(args); return null; },
    exec: async (file, args, options) => {
      try {
        const request = JSON.parse(args.at(-1));
        const current = routing.waystationService;
        assert.equal(file, command);
        assert.deepEqual([...args].slice(0, -1), prefix);
        assert.equal(options?.on ?? null, null, "the configured adapter runs locally");
        const release = /^(dashboard|magazine)\.releaseGraphics$/.exec(request.operation);
        if (release) {
          const origin = { ...request, operation: `${release[1]}.graphics` };
          assert.ok(calls.some(({ painted: _painted, ...issued }) => isDeepStrictEqual(issued, origin)),
            "graphics cleanup uses the originating graphics request's URL, selector and address");
        } else {
          assert.deepEqual(request, {
            url: current.url, ...(current.project === undefined ? {} : { project: current.project }),
            operation: request.operation, params: request.params,
          }, "reads use the live layout URL and selector, not the tab or terminal");
        }
        if (request.operation === "dashboard.sweepGraphics") {
          sweeps.push(request);
          return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" };
        }
        calls.push({ ...request, painted });
        const result = await respond(request);
        if (result === disconnected) return { code: 1, stdout: "", stderr: "Fixture connection dropped" };
        if (result?.ok === false) return { code: 0, stdout: JSON.stringify(result), stderr: "" };
        return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
      } catch (error) {
        failures.push(error);
        return { code: 1, stdout: "", stderr: "Fixture adapter failed" };
      }
    },
  };

  const ui = {
    View: class {}, div: () => element("div"), h_flex: () => element("row"), v_flex: () => element("column"),
    Button: { new: () => element("button") },
    InputState: { new: inputState }, Input: { new: state => element("input", undefined, state) },
    ScrollHandle: { new: scrollHandle },
    TextView: {
      html: (_id, value) => element("text", value.replace(/<[^>]*>/g, "")),
      markdown: (_id, value) => element("text", value),
    },
    svg: () => element("svg"),
    image: path => element("image", undefined, path),
  };
  const storage = new Map();
  const observerStorage = new Map();
  const localStore = () => separateObserverStorage && viewProps?.observer ? observerStorage : storage;
  const randomUUID = () => id(++uuid);
  const context = vm.createContext({
    console, Date: class extends Date {
      constructor(...values) { super(...(values.length ? values : [now])); }
      static now() { return now; }
    },
    URL, crypto: { randomUUID },
    localStorage: {
      getItem: key => localStore().get(key) ?? null, setItem: (key, value) => localStore().set(key, String(value)),
      removeItem: key => localStore().delete(key),
    },
  });
  const builtins = new Map(Object.entries({
    herdr: api, "gpui-kit": ui, "gpui-base": ui,
    crypto: { createHash, randomUUID, webcrypto: { randomUUID } },
  }).map(([name, exports]) => [
    name, new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context, identifier: name }),
  ]));
  const sources = new Map();
  function source(path) {
    if (!sources.has(path)) {
      sources.set(path, readFile(path, "utf8").then(code => new vm.SourceTextModule(code, { context, identifier: path })));
    }
    return sources.get(path);
  }
  const mod = await source(resolve(root, "mods/wick-dashboard/main.js"));
  await mod.link((name, importer) => {
    if (name.startsWith(".")) return source(resolve(dirname(importer.identifier), name));
    assert.ok(builtins.has(name), `unexpected native module ${name}`);
    return builtins.get(name);
  });
  await mod.evaluate();

  function withProps(nextProps, fn) {
    const previous = viewProps;
    viewProps = nextProps;
    try { return fn(); }
    finally { viewProps = previous; }
  }

  function createView(nextProps) {
    return withProps(nextProps, () => {
      const view = new mod.namespace.default(nextProps);
      view.init?.(nextProps, cx);
      return view;
    });
  }

  const observerProps = observerBlock?.content.props;
  // The layout copy and tab copy are distinct views of the same loaded module.
  const observer = observerProps && createView(observerProps);
  let view = observerOnly ? null : createView(props);

  function describe(copy, props) {
    rendering = true;
    try { return withProps(props, () => copy.render(cx)); }
    finally { rendering = false; }
  }

  function frame() {
    if (selected) {
      frames.dashboard++;
      tree = describe(view, props);
    }
    if (observer) {
      frames.observer++;
      describe(observer, observerProps);
    }
    if (!selected) return;
    painted = text(tree);
    const nextMeasurements = new Map();
    elements(tree).forEach((node, index) => {
      applyScrollLayout(node);
      const measure = node.attributes.get("on_size_change");
      if (!measure) return;
      const identity = node.attributes.get("id") ?? index;
      nextMeasurements.set(identity, size);
      if (measured.get(identity) !== size) task(() => measure(size, cx));
    });
    measured = nextMeasurements;
  }

  async function advanceTasks(ms = 100) {
    now += ms;
    for (const entry of [...timers]) {
      if (!timers.has(entry) || entry.due > now) continue;
      if (entry.repeat) entry.due = now + entry.delay;
      else timers.delete(entry);
      // Native callbacks run in the registering view, including its storage scope.
      task(cx => withProps(entry.owner, () => entry.fn(cx)));
    }
    // Drain native exec/task continuations without awaiting intentionally stalled work.
    for (let turn = 0; turn < 24; turn++) await Promise.resolve();
    if (failures.length) throw failures[0];
  }

  async function step(ms = 100) {
    await advanceTasks(ms);
    frame();
    if (failures.length) throw failures[0];
  }

  async function until(predicate, description) {
    for (let turn = 0; turn < 40; turn++) {
      await step();
      if (predicate()) return;
    }
    assert.fail(`Expected ${description}. Rendered: ${painted}. Requests: ${calls.map(call => call.operation).join(", ")}`);
  }

  function action(label, within = tree) {
    return elements(within).reverse().find(node => {
      const attr = node.attributes;
      return attr.has("on_click") && !attr.get("disabled")
        && (label.test(text(node)) || label.test(attr.get("accessibility_label") ?? ""));
    });
  }

  function click(label) {
    const node = action(label);
    assert.ok(node, `expected enabled ${label} control in ${painted}`);
    task(() => node.attributes.get("on_click")({ click_count: 1, modifiers }, cx));
  }

  function scroll() {
    const handles = elements(tree).map(node => node.attributes.get("track_scroll")).filter(Boolean);
    assert.equal(handles.length, 1, "use one scroll surface for the reading page");
    return handles[0];
  }

  function userScroll(y) {
    const handle = scroll();
    const node = elements(tree).find(node => node.attributes.get("track_scroll") === handle);
    const state = scrollPositions.get(handle);
    const offset = Math.max(0, Math.min(y, handle.content_size().height - handle.viewport_size().height));
    const onWheel = node.attributes.get("on_scroll_wheel");
    if (onWheel) {
      const event = { position: { x: 0, y: 0 }, delta: { x: 0, y: (state.y - offset) * zoom },
        touch_phase: "moved", modifiers };
      task(() => onWheel(event, cx));
    }
    state.y = offset;
  }

  function dragScrollbarTo(y) {
    const handle = scroll();
    // The native overlay changes the retained offset without a wheel event
    // on the reader. This describes the result of moving the scrollbar thumb.
    scrollPositions.get(handle).y = Math.max(0, Math.min(y, handle.content_size().height - handle.viewport_size().height));
  }

  frame();
  return {
    calls, sweeps, commands, step, until, action, click, scroll, userScroll, dragScrollbarTo, configure, advanceTasks,
    paintFrame: frame,
    scrollMovementPending: () => scrollPositions.get(scroll()).nextOffset !== null,
    storedValues: () => [...storage.values()],
    declareDestination: destination => api.setShared(destinationKey, destination),
    writeMagazineProbe: request => api.setShared(probeKey, request),
    readMagazineProbe: () => api.shared(probeKey),
    frames: () => ({ ...frames }),
    recurringTimers: () => [...timers].filter(timer => timer.repeat).length,
    render: () => tree, painted: () => painted,
    select: value => { selected = value; frame(); },
    resize: (width, height = size.height) => { size = { width, height }; frame(); },
    close() { view.close?.(); },
    remount() {
      view.close?.();
      measured = new Map();
      view = createView(props);
      frame();
    },
    key(node, key) {
      node.attributes.get("track_focus")?.focus();
      if (node.attributes.has("on_key_down")) task(() => node.attributes.get("on_key_down")(keyEvent(key), cx));
      else if (node.kind === "button" && key === "enter") {
        task(() => node.attributes.get("on_click")?.({ click_count: 1, modifiers }, cx));
      }
    },
  };
}

const operation = (h, name) => h.calls.filter(call => call.operation === `dashboard.${name}`);
const saw = (h, prose) => h.painted().includes(prose);

const dashboardHost = (respond, options) => host(respond, { ...options, destination: "dashboard" });

async function clickRefresh(h) {
  await h.until(() => h.action(/^Refresh$/i), "an enabled Refresh action");
  h.click(/^Refresh$/i);
}

test("Wick Dashboard paints the stored brief before refresh and keeps the page in place until View", async () => {
  const initial = gate(), admitted = gate(), updated = gate();
  let latestReads = 0, waits = 0;
  const h = await dashboardHost(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest": return ++latestReads === 1 ? initial.reply : latest(alpha, published);
      case "dashboard.refresh": return admitted.reply;
      case "dashboard.wait":
        assert.deepEqual(params, { runId: firstRun.id });
        return ++waits === 1 ? { scope: alpha, status: "pending" } : updated.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  });
  await h.until(() => operation(h, "latest").length === 1, "the initial edition read");
  assert.deepEqual(operation(h, "latest")[0].params, {});
  assert.equal(operation(h, "refresh").length, 0, "a pending read may not start generation");
  initial.release(latest(alpha, saved));

  await h.until(() => saw(h, saved.document.brief.text) && h.action(/^Refresh$/i), "the saved page before Refresh");
  assert.equal(operation(h, "refresh").length, 0, "opening the saved page does not start generation");
  h.click(/^Refresh$/i);
  await h.until(() => saw(h, saved.document.brief.text) && operation(h, "refresh").length === 1,
    "the saved page while refresh admission is stalled");
  const [manual] = operation(h, "refresh");
  assert.ok(manual.painted.includes(saved.document.brief.text), "the saved text had already been rendered when refresh was sent");
  assert.deepEqual(manual.params, { trigger: "manual", requestId: manual.params.requestId });
  assert.match(manual.params.requestId, uuidPattern);
  h.userScroll(350);
  admitted.release(refresh(alpha, "started", firstRun, saved.id));
  await h.until(() => waits === 2, "a second wait after a pending result");
  assert.equal(h.scroll().offset().y, 350);
  assert.equal(operation(h, "refresh").length, 1, "rerenders and waits do not start another refresh");

  updated.release({ scope: alpha, status: "published", editionId: published.id });
  await h.until(() => /new edition ready/i.test(h.painted()) && h.action(/^View$/i), "the View affordance for the newer edition");
  assert.equal(latestReads, 2, "publication causes one new read");
  assert.ok(saw(h, saved.document.brief.text));
  assert.ok(!saw(h, published.document.brief.text));
  assert.equal(h.scroll().offset().y, 350, "publication never moves the reading position");
  h.click(/^View$/i);
  await h.until(() => saw(h, published.document.brief.text) && h.scroll().offset().y === 0,
    "the reader-selected newer edition at the top after native layout");
  assert.ok(!saw(h, saved.document.brief.text));
  assert.equal(h.scroll().offset().y, 0, "View starts the new page at the top");
  assert.equal(operation(h, "refresh").length, 1);
});

test("Wick Dashboard manual Refresh is a distinct request and preserves a good page when it fails", async () => {
  const stalled = gate();
  let refreshes = 0;
  const h = await dashboardHost(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest": return latest(alpha, saved);
      case "dashboard.refresh": return ++refreshes === 1
        ? refresh(alpha, "fresh", null, saved.id) : refresh(alpha, "started", nextRun, saved.id);
      case "dashboard.wait":
        assert.deepEqual(params, { runId: nextRun.id });
        return stalled.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  });
  await clickRefresh(h);
  await h.until(() => operation(h, "refresh").length === 1 && h.action(/^Refresh$/i), "the first Refresh confirms a fresh saved edition");
  h.userScroll(275);
  h.click(/^Refresh$/i);
  await h.until(() => operation(h, "wait").length === 1, "the admitted manual run");
  const [first, second] = operation(h, "refresh");
  for (const { params } of [first, second]) {
    assert.deepEqual(params, { trigger: "manual", requestId: params.requestId });
    assert.match(params.requestId, uuidPattern);
  }
  assert.notEqual(first.params.requestId, second.params.requestId);
  assert.ok(saw(h, saved.document.brief.text));
  stalled.release({ scope: alpha, status: "failed" });
  await h.until(() => /fail|couldn.t|unable/i.test(h.painted()) && h.action(/^Refresh$|^Retry$/i), "a retryable update failure");
  assert.ok(saw(h, saved.document.brief.text), "the last good edition remains readable");
  assert.equal(h.scroll().offset().y, 275);
  assert.equal(operation(h, "refresh").length, 2, "failure does not retry unprompted");
});

test("Wick Dashboard shows a retryable first failure rather than leaving a loading page", async () => {
  const stalled = gate();
  const h = await dashboardHost(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest": return latest(alpha);
      case "dashboard.refresh":
        assert.equal(params.trigger, "manual");
        return refresh(alpha, "started", firstRun);
      case "dashboard.wait":
        assert.deepEqual(params, { runId: firstRun.id });
        return stalled.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  });
  await clickRefresh(h);
  await h.until(() => operation(h, "wait").length === 1 && /preparing|first briefing/i.test(h.painted()),
    "the first-briefing state while the run is pending");
  stalled.release({ scope: alpha, status: "failed" });
  await h.until(() => /fail|couldn.t|unable/i.test(h.painted()) && h.action(/^Refresh$|^Retry$/i),
    "the retryable first-edition failure");
  assert.doesNotMatch(h.painted(), /loading|preparing/i);
  assert.equal(operation(h, "refresh").length, 1);
});

test("Wick Dashboard explains an empty project inventory without waiting for a run", async () => {
  const h = await dashboardHost(({ operation }) => {
    if (operation === "dashboard.latest") return latest(empty);
    assert.fail(`no project can start ${operation}`);
  }, { project: null });
  await h.until(() => /no (registered )?projects|empty (project|portfolio)/i.test(h.painted()),
    "an honest explanation that the portfolio has no projects");
  await h.step(2_000);
  assert.equal(operation(h, "latest").length, 1);
  assert.equal(operation(h, "refresh").length, 0);
  assert.equal(operation(h, "wait").length, 0);
});

test("Wick Dashboard does not render invalid documents from the adapter", async t => {
  const rejected = "This edition must not be shown.";
  const cases = [
    ["unknown version", document => { document.version = 2; }],
    ["malformed references", document => { document.brief.refs = ["https://not-evidence.invalid"]; }],
    ["embedded data URL", document => { document.brief.text += " data:text/plain,unexpected"; }],
    ["oversized document", document => { document.blocks = [paragraph("x".repeat(70 * 1_024))]; }],
  ];
  for (const [name, corrupt] of cases) {
    await t.test(name, async () => {
      const bundle = edition(11, alpha, rejected);
      corrupt(bundle.document);
      const h = await dashboardHost(({ operation }) => {
        assert.equal(operation, "dashboard.latest", "an invalid initial read may not trigger a run");
        return latest(alpha, bundle);
      });
      await h.until(() => operation(h, "latest").length === 1 && /invalid|fail|couldn.t|unable|not available/i.test(h.painted()),
        "an error reading the malformed edition");
      assert.ok(!saw(h, rejected));
    });
  }
});

test("WD-01 Wick Dashboard accepts plain prose containing Metadata:", async () => {
  const brief = "Metadata: review the migration.";
  const document = edition(12, alpha, brief);
  const h = await dashboardHost(({ operation }) => {
    if (operation === "dashboard.latest") return latest(alpha, document);
    assert.fail(`unexpected ${operation}`);
  });
  await h.until(() => saw(h, brief), "legitimate Metadata: prose displayed as literal text");
});

test("WD-02 Wick Dashboard clears an invalidated live edition and its View action, but preserves the page on transport failure", async t => {
  const old = edition(14, alpha, "The old orchard briefing contains last season's notes.");
  old.evidence.projects[0].name = "Former Orchard";
  const queued = edition(15, alpha, "The queued orchard briefing contains another old note.");
  queued.evidence.projects[0].name = "Former Orchard";
  const unavailableId = id(16);

  // The service can invalidate the live edition when the epoch or inventory
  // changes without changing the visible scope's slug. All replies use alpha.
  for (const [name, manualResult, readResult, preservesPage] of [
    ["publication lookup returns no live edition", refresh(alpha, "fresh", null, unavailableId), latest(alpha), false],
    ["refresh reports no live edition", { ...refresh(alpha, "deferred"), retryAt: epoch + 60_000 }, latest(alpha), false],
    ["recovery lookup returns no live edition", disconnected, latest(alpha, null, null, { status: "unknown" }), false],
    ["publication lookup loses transport", refresh(alpha, "fresh", null, unavailableId), disconnected, true],
  ]) {
    await t.test(name, async () => {
      let reads = 0;
      let manualRequestId;
      const h = await dashboardHost(({ operation, params }) => {
        switch (operation) {
          case "dashboard.latest":
            if (++reads === 1) return latest(alpha, old, firstRun);
            if (reads === 2) return latest(alpha, queued);
            if (manualResult === disconnected) assert.deepEqual(params, { requestId: manualRequestId });
            return readResult;
          case "dashboard.refresh":
            assert.equal(params.trigger, "manual");
            manualRequestId = params.requestId;
            return manualResult;
          case "dashboard.wait":
            assert.deepEqual(params, { runId: firstRun.id });
            return { scope: alpha, status: "published", editionId: queued.id };
          default: assert.fail(`unexpected ${operation}`);
        }
      });
      await h.until(() => h.action(/^View$/i) && h.action(/^Refresh$/i), "a buffered edition while the old page remains open");
      assert.equal(operation(h, "refresh").length, 0, "the buffered edition came from an already running update");
      assert.ok(saw(h, old.document.brief.text));
      assert.ok(saw(h, "Former Orchard"));
      h.userScroll(315);
      h.click(/^Refresh$/i);
      await h.until(() => manualRequestId && h.action(/^Refresh$/i), "the manual refresh attempt to finish");

      if (manualResult === disconnected || manualResult.latestEditionId) {
        assert.ok(reads >= 3, "the manual attempt reached the scripted follow-up read");
      }
      if (preservesPage) {
        assert.ok(saw(h, old.document.brief.text), "a failed connection is not an authoritative invalidation");
        assert.equal(h.scroll().offset().y, 315);
      } else {
        assert.ok(!saw(h, old.document.brief.text), "a successful null response invalidates the old edition");
        assert.ok(!saw(h, "Former Orchard"), "the old edition's project name must disappear");
        assert.ok(!saw(h, queued.document.brief.text));
        assert.doesNotMatch(h.painted(), /new edition ready/i);
        assert.ok(!h.action(/^View$/i), "a buffered edition from the invalidated view is no longer selectable");
      }
      assert.equal(operation(h, "refresh").length, 1);
    });
  }
});

test("WD-03 Wick Dashboard waits for an admitted run when reading its edition hint fails", async t => {
  for (const status of ["started", "joined"]) {
    await t.test(status, async () => {
      const wait = gate();
      const hint = id(17);
      let reads = 0;
      let transportFailures = 0;
      let publicationReady = false;
      let requestId;
      const h = await dashboardHost(({ operation, params }) => {
        switch (operation) {
          case "dashboard.latest":
            if (++reads === 1) return latest(alpha, saved);
            if (!publicationReady) {
              transportFailures++;
              return disconnected;
            }
            if (params.requestId) assert.deepEqual(params, { requestId });
            return latest(alpha, published, null, params.requestId
              ? { status: "published", editionId: published.id } : null);
          case "dashboard.refresh":
            assert.equal(params.trigger, "manual");
            requestId = params.requestId;
            return refresh(alpha, status, firstRun, hint);
          case "dashboard.wait":
            assert.deepEqual(params, { runId: firstRun.id });
            return wait.reply;
          default: assert.fail(`unexpected ${operation}`);
        }
      });
      await clickRefresh(h);
      await h.until(() => transportFailures > 0 && operation(h, "wait").length === 1,
        "a wait for the admitted run despite a failed newer-edition read");
      assert.ok(saw(h, saved.document.brief.text), "the previous briefing remains readable without the hinted edition");
      publicationReady = true;
      wait.release({ scope: alpha, status: "published", editionId: published.id });
      await h.until(() => h.action(/^View$/i), "the newly published edition offered after successful reconciliation");
      assert.ok(saw(h, saved.document.brief.text), "publication does not replace the page until View");
      h.click(/^View$/i);
      await h.until(() => saw(h, published.document.brief.text), "the edition from the original admitted run");
      assert.equal(operation(h, "refresh").length, 1, "the admitted refresh is never resubmitted");
    });
  }
});

test("Wick Dashboard clears the old scope and ignores an obsolete wait without polling hidden tabs", async () => {
  const obsolete = gate(), portfolioRead = gate();
  const h = await dashboardHost(({ operation, project, params }) => {
    if (project === undefined) {
      if (operation === "dashboard.latest") return portfolioRead.reply;
    } else {
      if (operation === "dashboard.latest") return latest(alpha, saved);
      if (operation === "dashboard.refresh") {
        assert.equal(params.trigger, "manual");
        return refresh(alpha, "started", firstRun, saved.id);
      }
      if (operation === "dashboard.wait") {
        assert.deepEqual(params, { runId: firstRun.id });
        return obsolete.reply;
      }
    }
    assert.fail(`unexpected ${operation} for ${project ?? "the portfolio"}`);
  });
  await clickRefresh(h);
  await h.until(() => operation(h, "wait").length === 1, "the old scoped wait");
  assert.ok(saw(h, saved.document.brief.text));
  h.select(false);
  const hiddenCount = h.calls.length;
  await h.step(2_000);
  assert.equal(h.calls.length, hiddenCount, "the hidden view starts no requests");
  h.configure(originalOrigin, null);
  h.select(true);
  await h.until(() => operation(h, "latest").some(call => !Object.hasOwn(call, "project")), "a read using the new layout pin");
  assert.ok(!saw(h, saved.document.brief.text), "old content disappears before the new scope replies");
  const oldCount = h.calls.filter(call => call.project === alpha.project).length;
  obsolete.release({ scope: alpha, status: "published", editionId: published.id });
  await h.step();
  assert.ok(!saw(h, published.document.brief.text));
  assert.doesNotMatch(h.painted(), /new edition ready/i);
  assert.equal(h.calls.filter(call => call.project === alpha.project).length, oldCount, "late results cannot re-read the previous scope");
  portfolioRead.release(latest(portfolio, otherScope));
  await h.until(() => saw(h, otherScope.document.brief.text), "the new scoped briefing");
});

test("Wick Dashboard does not chain a new wait when a pending reply arrives while hidden", async () => {
  const waiting = gate();
  const h = await dashboardHost(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest": return latest(alpha, saved);
      case "dashboard.refresh":
        assert.equal(params.trigger, "manual");
        return refresh(alpha, "started", firstRun, saved.id);
      case "dashboard.wait": return waiting.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  });
  await clickRefresh(h);
  await h.until(() => operation(h, "wait").length === 1, "a wait while the dashboard tab is selected");
  h.select(false);
  waiting.release({ scope: alpha, status: "pending" });
  await h.step(2_000);
  await h.step(2_000);
  assert.deepEqual(h.calls.map(call => call.operation), ["dashboard.latest", "dashboard.refresh", "dashboard.wait"],
    "a hidden view does not chain pending waits or refresh");
});

test("WD-05 Wick Dashboard revalidates after a 43 ms tab switch with its sidebar hidden", async () => {
  const reselect = gate(), obsoleteWait = gate();
  const current = edition(19, alpha, "This orchard briefing was current when the dashboard was reselected.");
  let reads = 0;
  let refreshes = 0;
  const h = await dashboardHost(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest":
        assert.deepEqual(params, {});
        return ++reads === 1 ? latest(alpha, saved) : reselect.reply;
      case "dashboard.refresh":
        assert.equal(params.trigger, "manual");
        return ++refreshes === 1 ? refresh(alpha, "started", firstRun, saved.id) : refresh(alpha, "fresh", null, current.id);
      case "dashboard.wait":
        assert.deepEqual(params, { runId: firstRun.id });
        return obsoleteWait.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  }, { sidebarHidden: true });

  await clickRefresh(h);
  await h.until(() => operation(h, "wait").length === 1, "the original selected tab waiting on a run");
  assert.ok(saw(h, saved.document.brief.text));
  const before = h.frames();
  const beforeSwitch = h.calls.length;
  h.select(false);
  await h.step(43);
  const hidden = h.frames();
  assert.equal(hidden.dashboard, before.dashboard, "the hidden dashboard never renders");
  assert.equal(h.calls.length, beforeSwitch, "the hidden view starts no adapter work");
  h.select(true);
  assert.ok(!saw(h, saved.document.brief.text), "the very first reselected frame hides the old page");
  assert.ok(hidden.observer > before.observer, "the work-bottom observer renders while the dashboard is hidden");
  assert.ok(h.frames().observer > hidden.observer, "the work-bottom observer renders on return");
  await h.until(() => reads === 2, "one new latest read on reselect");

  // The old wait did not complete until the dashboard was selected again.
  // It must not re-read, display an edition, or change the new selection's state.
  obsoleteWait.release({ scope: alpha, status: "published", editionId: published.id });
  await h.step();
  assert.equal(reads, 2, "the obsolete wait cannot cause a publication read");
  assert.ok(!saw(h, saved.document.brief.text));
  assert.ok(!saw(h, published.document.brief.text));
  assert.ok(!h.action(/^View$/i));

  reselect.release(latest(alpha, current));
  await h.until(() => saw(h, current.document.brief.text) && h.action(/^Refresh$/i),
    "the current edition after revalidation");
  assert.equal(reads, 2, "a 43 ms switch produces exactly one additional latest read");
  const idleRequests = h.calls.length;
  assert.equal(h.recurringTimers(), 0, "selection is observed through renders, not recurring idle polling");
  await h.step(5_000);
  assert.equal(h.calls.length, idleRequests);
  assert.equal(refreshes, 1, "reselecting and reverifying did not generate");
  h.click(/^Refresh$/i);
  await h.until(() => refreshes === 2 && h.action(/^Refresh$/i), "an explicit refresh after reselection");
  assert.equal(reads, 2, "a fresh response for the same edition does not need another read");
});

test("Wick Dashboard can retry verification after a transport failure even if updates were previously disabled", async () => {
  let reads = 0;
  const h = await dashboardHost(({ operation, params }) => {
    assert.equal(operation, "dashboard.latest", "verification and retry must not request generation");
    assert.deepEqual(params, {});
    switch (++reads) {
      case 1: return { ...latest(alpha, saved), available: false };
      case 2: return disconnected;
      case 3: return { ...latest(alpha, published), available: false };
      default: assert.fail("verification must not poll the service");
    }
  });
  await h.until(() => saw(h, saved.document.brief.text), "a verified saved page with updates disabled");
  assert.ok(!h.action(/^Refresh$/i), "generation is disabled while the service confirms it is unavailable");

  h.select(false);
  await h.step();
  h.select(true);
  await h.until(() => reads === 2 && /couldn.t read|read failed/i.test(h.painted()), "a failed latest verification after reopening");
  assert.ok(!saw(h, saved.document.brief.text), "an unverified saved page stays hidden");
  const retry = /^(?:Refresh|Retry\b.*)$/i;
  assert.ok(h.action(retry), "verification failure must leave an enabled read retry");
  h.click(retry);

  await h.until(() => saw(h, published.document.brief.text), "a verified saved page after retry");
  await h.step(1_000);
  assert.equal(operation(h, "latest").length, 3);
  assert.equal(operation(h, "refresh").length, 0);
  assert.ok(!h.action(/^Refresh$/i), "the reconfirmed unavailable state disables generation again");
});

test("Wick Dashboard lists recent editions without date entry and replays the chosen same-day edition", async () => {
  const archived = edition(21, original, "The old orchard names belong to this archived briefing.", [
    paragraph("Original first block."), bars, paragraph("Original last block."),
  ], counts);
  const ref = "source-archived-read";
  archived.document.brief.refs.push(ref);
  archived.evidence.sources = {
    [ref]: { tool: "wick_dashboard_read", project: "oldalpha", path: "docs/handoff.txt", excerpt: "Archived handoff." },
  };
  const alternate = edition(22, alpha, "A different edition from the same UTC day.");
  alternate.publishedAt += 60_000;
  const h = await dashboardHost(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest": return latest(alpha, saved);
      case "dashboard.history":
        assert.deepEqual(params, {});
        return { scope: alpha, editions: [alternate, archived].map(({ id, publishedAt }) => ({ id, publishedAt })) };
      case "dashboard.edition":
        assert.deepEqual(params, { editionId: archived.id });
        return { scope: alpha, edition: archived };
      default: assert.fail(`unexpected ${operation}`);
    }
  });
  await h.until(() => saw(h, saved.document.brief.text) && h.action(/replay edition/i), "the saved briefing and Replay edition control");
  const startReplay = h.calls.length;
  h.click(/replay edition/i);
  await h.step();
  assert.ok(!elements(h.render()).some(node => node.kind === "input"), "replay does not ask for a date or ID");
  const newestTime = /\b12:01\b/, olderTime = /\b12:00\b/;
  await h.until(() => h.action(newestTime) && h.action(olderTime), "two selectable recent editions with publication times");
  assert.match(text(h.action(newestTime)), newestTime, "the newer publication time is visible");
  assert.match(text(h.action(olderTime)), olderTime, "the older publication time is visible");
  assert.notEqual(h.action(newestTime), h.action(olderTime), "same-day editions have distinct controls");
  assert.match(h.painted(), /12:01.*12:00/, "the newest edition is first");
  assert.deepEqual(h.calls.slice(startReplay).map(({ operation }) => operation), ["dashboard.history"]);
  h.click(olderTime);
  await h.until(() => saw(h, archived.document.brief.text), "the chosen archive page, not the other same-day edition");
  assert.match(h.painted(), /replay/i);
  assert.match(h.painted(), /as of|captured/i);
  assert.match(h.painted(), /2026|Dec(?:ember)?\s+13|13\s+Dec(?:ember)?|12\/13|13\/12|12:00/i);
  assert.match(h.painted(), /oldalpha/i, "show the original scope, not today's pin");
  assert.match(h.painted(), /docs\/handoff\.txt/, "resolve the citation to its archived file, not an opaque ref");
  assert.doesNotMatch(h.painted(), new RegExp(ref));
  assert.match(h.painted(), /Original first block\..*Open.*Original last block\./s);
  assert.ok(saw(h, zeroLabel));
  assert.ok(!saw(h, alternate.document.brief.text));
  assert.ok(!h.action(/^Refresh$/i));
  h.select(false);
  await h.step(1_000);
  h.select(true);
  await h.step(1_000);
  assert.ok(saw(h, archived.document.brief.text));
  assert.deepEqual(h.calls.slice(startReplay).map(({ operation }) => operation), ["dashboard.history", "dashboard.edition"]);
});

test("Wick Dashboard explains empty recent history and lets the reader return to an older latest briefing", async () => {
  const older = edition(25, alpha, "The latest saved orchard briefing is more than a week old.");
  older.capturedAt -= 8 * 24 * 60 * 60_000;
  older.publishedAt -= 8 * 24 * 60 * 60_000;
  const h = await dashboardHost(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest": return { ...latest(alpha, older), available: false };
      case "dashboard.history":
        assert.deepEqual(params, {});
        return { scope: alpha, editions: [] };
      default: assert.fail(`empty history and disabled generation may not call ${operation}`);
    }
  });
  await h.until(() => saw(h, older.document.brief.text) && h.action(/replay edition/i), "the older saved briefing");
  h.click(/replay edition/i);
  await h.until(() => operation(h, "history").length === 1 && /no (?:recent )?(?:saved )?editions|no recent history/i.test(h.painted()),
    "an explanation that no recent archived editions are available");
  assert.ok(!elements(h.render()).some(node => node.kind === "input"), "empty history does not fall back to date entry");
  assert.ok(!h.action(/^Refresh$/i));
  const returnToLive = /return to live|back to live|latest briefing/i;
  h.click(returnToLive);
  await h.until(() => saw(h, older.document.brief.text) && !h.action(returnToLive),
    "the older latest briefing after leaving replay");
  assert.equal(operation(h, "refresh").length, 0);
  assert.equal(operation(h, "edition").length, 0, "return to live does not require an archived ID");
});

test("Wick Dashboard's native bar values stay available by keyboard and as narrow text without network activity", async () => {
  const chart = edition(10, alpha, "Check the saved issue counts.", [bars], counts);
  const h = await dashboardHost(({ operation }) => {
    if (operation === "dashboard.latest") return latest(alpha, chart);
    assert.fail(`chart interaction may not call ${operation}`);
  });
  await h.until(() => saw(h, zeroLabel), "the saved chart at wide width");
  const requestCount = h.calls.length;
  h.userScroll(320);
  const isMark = node => !text(node) && node.attributes.has("bg")
    && ["w", "w_full", "size", "flex_1"].some(dim => node.attributes.has(dim));
  const nonzeroRows = () => elements(h.render()).filter(node => text(node).includes(nonzeroLabel) && !text(node).includes(zeroLabel));
  assert.ok(nonzeroRows().some(row => elements(row).some(isMark)), "a nonzero value draws a native filled bar at wide width");
  const barLabel = node => `${node.attributes.get("accessibility_label") ?? ""} ${text(node)}`;
  const tabStop = node => !node.attributes.get("disabled") &&
    (node.kind === "button"
      ? node.attributes.get("tab_stop") !== false
      : node.attributes.get("tab_stop") === true && node.attributes.has("track_focus"));
  const target = elements(h.render()).reverse().find(node => tabStop(node) && barLabel(node).includes(zeroLabel));
  assert.ok(target, "the zero-value bar is reachable by keyboard");
  h.key(target, "enter");
  await h.step();
  assert.ok(elements(h.render()).some(node => {
    const label = barLabel(node);
    return label.includes(zeroLabel) && /\b0\b/.test(label) && !label.includes(nonzeroLabel);
  }), "keyboard inspection can identify the zero as a real value");

  h.resize(220);
  await h.step();
  assert.ok(!nonzeroRows().some(row => elements(row).some(isMark)), "the narrow view replaces bars with text");
  for (const [label, value] of [[zeroLabel, 0], [nonzeroLabel, 7]]) {
    assert.ok(elements(h.render()).some(node => {
      const row = text(node);
      return row.includes(label) && new RegExp(`\\b${value}\\b`).test(row)
        && !row.includes(label === zeroLabel ? nonzeroLabel : zeroLabel) && node.kind !== "svg";
    }), `the narrow fallback shows the full label and value in native text: ${label}`);
  }
  assert.equal(h.scroll().offset().y, 320, "chart exploration and resize leave the reading position intact");
  assert.equal(h.calls.length, requestCount);
  assert.deepEqual(h.commands, []);
});

test("WD-04 Wick Dashboard stacks two-column stories in a 400-unit pane at 2× zoom", async () => {
  const left = "Sort the field notes by plot.";
  const right = "Read the greenhouse log afterward.";
  const story = edition(18, alpha, "Compare the orchard reports.", [
    { type: "columns", left: [paragraph(left)], right: [paragraph(right)] },
  ]);

  for (const [zoom, direction] of [[1, "row"], [2, "column"]]) {
    const h = await dashboardHost(({ operation }) => {
      if (operation === "dashboard.latest") return latest(alpha, story);
      assert.fail(`unexpected ${operation}`);
    }, { zoom });
    // on_size_change reports window px, not the layout units used for widths.
    h.resize(800);
    await h.until(() => saw(h, left) && saw(h, right), "both columns of the saved story");
    const group = elements(h.render()).reverse().find(node => text(node).includes(left) && text(node).includes(right));
    assert.equal(group?.kind, direction, `${800 / zoom} layout units at ${zoom}× zoom`);
    assert.ok(text(group).indexOf(left) < text(group).indexOf(right), "stacking preserves the editorial order");
  }
});

function publication(number, document = notebook()) {
  return {
    ...edition(number, alpha, ""), document, evidence: structuredClone(publicationEvidence),
    schemaVersion: 2, rendererVersion: 2, promptVersion: 3,
  };
}

const readOnly = edition => ({ ...latest(alpha, edition), available: false });
const imagePaths = h => elements(h.render()).filter(node => node.kind === "image").map(node => node.input);
const assetPath = (number, extension = "svg") => `wick-assets/${number.toString(16).padStart(64, "0")}.${extension}`;
const graphics = (bundle, count, start = 1) => ({
  scope: alpha, editionId: bundle.id,
  assets: Array.from({ length: count }, (_, index) => ({ index, path: assetPath(start + index) })),
});

test("Wick Dashboard sweeps expired graphics once per configured service on mount without figures", async () => {
  const alternate = "https://second-orchard.fixture.invalid";
  const otherSaved = edition(47, alpha, "The second orchard has a text-only briefing.");
  const h = await dashboardHost(({ operation, url }) => {
    assert.equal(operation, "dashboard.latest", "text-only reading does not request graphics or generate an edition");
    return readOnly(url === alternate ? otherSaved : saved);
  });
  const firstText = saved.document.brief.text;
  const sweep = url => ({ url, project: "alpha", operation: "dashboard.sweepGraphics", params: {} });

  await h.until(() => saw(h, firstText), "the text-only saved page");
  await h.until(() => h.sweeps.length > 0, "startup housekeeping even without any figures");
  assert.deepEqual(h.sweeps, [sweep(originalOrigin)], "startup must not request deletion of active assets");

  for (const width of [240, 840]) {
    h.resize(width);
    await h.step(1_000);
  }
  h.remount();
  await h.until(() => saw(h, firstText) && operation(h, "latest").length === 2, "the remounted text-only page");
  await h.step(1_000);
  assert.deepEqual(h.sweeps, [sweep(originalOrigin)], "resize and remount in the same mod do not sweep again");

  h.configure(alternate, "alpha");
  await h.until(() => saw(h, otherSaved.document.brief.text), "the new service's text-only page");
  await h.until(() => h.sweeps.length >= 2, "housekeeping for the new service");
  h.configure(originalOrigin, "alpha");
  await h.until(() => saw(h, firstText), "the first service's page again");
  await h.step(1_000);
  assert.deepEqual(h.sweeps, [sweep(originalOrigin), sweep(alternate)]);
});

test("V2 native flow preserves order and opens archived source evidence by keyboard at wide and high zoom", async () => {
  const bundle = publication(31);
  for (const [zoom, direction] of [[1, "row"], [2, "column"]]) {
    const h = await dashboardHost(({ operation, params }) => {
      if (operation === "dashboard.latest") return readOnly(bundle);
      if (operation === "dashboard.graphics") {
        assert.deepEqual(params, { editionId: bundle.id });
        return graphics(bundle, 1);
      }
      assert.fail(`reading the saved page must not call ${operation}`);
    }, { zoom });
    h.resize(800);
    await h.until(() => saw(h, imaginationText) && imagePaths(h).length === 1, "native V2 content with its figure");
    const flow = elements(h.render()).reverse().find(node => text(node).includes(factText) && text(node).includes(imaginationText));
    assert.equal(flow?.kind, direction, `${800 / zoom} layout units at ${zoom}× zoom`);
    const native = text(flow);
    const ordered = [factText, "North bed", interpretationText, figure().caption, imaginationText];
    for (const label of [...ordered, figure().alt]) assert.ok(native.includes(label), `native reading copy: ${label}`);
    const positions = ordered.map(label => native.indexOf(label));
    assert.deepEqual(positions, positions.toSorted((a, b) => a - b), "canonical page order");
    assert.match(native, /\bfact\b/i);
    assert.match(native, /\binterpretation\b/i);
    assert.match(native, /\bimagination\b/i);
    assert.match(native, /\billustrative\b/i);
    assert.match(native, /\b8 saplings\b/i, "the native number and unit come from captured evidence");
    const emphasized = elements(flow).find(node => node.items.includes(interpretationText));
    const regular = elements(flow).find(node => node.items.includes(factText));
    assert.ok(emphasized?.attributes.get("text_size") > regular?.attributes.get("text_size"), "large type differs from default type");
    assert.equal(emphasized.attributes.get("text_color"), "accent", "palette resolves through the active theme");
    assert.ok(!saw(h, excerpt), "only show the source excerpt when inspected");
    const control = h.action(/\b(?:inspect|show|view)\b.*\bsource/i, flow);
    assert.ok(control, "a claim's sources have a native interactive control");
    assert.equal(control.kind, "button");
    assert.match(control.attributes.get("accessibility_label") ?? "", /\bsource/i);
    assert.notEqual(control.attributes.get("tab_stop"), false);
    h.key(control, "enter");
    await h.until(() => saw(h, excerpt), "source excerpt after keyboard activation");
    assert.match(h.painted(), /survey\.txt/);
    assert.deepEqual(h.calls.map(({ operation }) => operation), ["dashboard.latest", "dashboard.graphics"]);
    assert.deepEqual(h.commands, [], "inspect already captured evidence without launching a browser or command");
  }
});

test("Herdr renders standalone V2 issue metrics with distinct visible and accessible status labels", async t => {
  const countSeries = ["open", "closed"].map(id => ({
    id, unit: "issues", values: [{ label: "alpha", value: 7 }],
  }));
  for (const status of ["open", "closed"]) {
    await t.test(status, async () => {
      // Both host series contain an otherwise identical point. The page supplies
      // no heading or surrounding prose to disambiguate the chosen series.
      const bundle = publication(50, page({ type: "metric", series: status, point: 0, refs: ["alpha"] }));
      bundle.evidence.series = countSeries;
      const h = await dashboardHost(({ operation }) => {
        assert.equal(operation, "dashboard.latest");
        return readOnly(bundle);
      });
      await h.until(() => saw(h, "7 issues"), "the standalone issue count from captured evidence");
      const reading = elements(h.render()).find(node => node.attributes.get("id") === "wick-reading");
      assert.ok(reading);
      const metricText = text(reading);
      const expected = new RegExp(`\\b${status}\\b`, "i");
      const other = status === "open" ? /\bclosed\b/i : /\bopen\b/i;
      assert.match(metricText, /\balpha\b/i);
      assert.match(metricText, expected, "visible native reading copy identifies the status");
      assert.doesNotMatch(metricText, other, "the other series is not displayed");

      const accessible = elements(reading).map(node => node.attributes.get("accessibility_label") ?? "")
        .find(label => /\balpha\b/i.test(label) && /\b7\b/.test(label) && /\bissues\b/i.test(label));
      assert.match(accessible ?? "", expected, "the native metric label includes project, count, unit, and status");
      assert.doesNotMatch(accessible ?? "", other);
    });
  }
});

test("V2 figures in a committed edition use one coalesced batch even during a pending resize", async () => {
  const figures = Array.from({ length: 16 }, (_, index) => figure(`Route ${index + 1}`));
  const bundle = publication(32, page(...figures));
  const pending = gate();
  const h = await dashboardHost(({ operation, params }) => {
    if (operation === "dashboard.latest") return readOnly(bundle);
    if (operation === "dashboard.graphics") {
      assert.deepEqual(params, { editionId: bundle.id });
      return pending.reply;
    }
    assert.fail(`unexpected ${operation}`);
  });
  await h.until(() => operation(h, "graphics").length === 1, "one committed-edition graphics batch");
  assert.ok(saw(h, figures.at(-1).caption) && saw(h, figures.at(-1).alt), "the graphics request does not block reading");
  assert.deepEqual(imagePaths(h), []);
  for (const width of [240, 760, 400]) {
    h.resize(width);
    await h.step(1_000);
  }
  assert.equal(operation(h, "graphics").length, 1, "pending frames coalesce");
  const result = graphics(bundle, figures.length);
  pending.release(result);
  await h.until(() => imagePaths(h).length === figures.length, "all batch images");
  assert.deepEqual(imagePaths(h), result.assets.map(({ path }) => path), "use the validated canonical index order");
  h.resize(900);
  await h.step(1_000);
  assert.deepEqual(h.calls.map(({ operation }) => operation), ["dashboard.latest", "dashboard.graphics"]);
});

test("a mixed V1 and V2 archive stays readable with generation disabled and no V1 graphics reads", async () => {
  const old = edition(33, alpha, "Keep the original survey in the archive.", [
    paragraph("First archived paragraph."), paragraph("Second archived paragraph."),
  ]);
  const bundle = publication(34);
  bundle.capturedAt += 60_000;
  bundle.publishedAt += 60_000;
  const h = await dashboardHost(({ operation, params }) => {
    if (operation === "dashboard.latest") return readOnly(old);
    if (operation === "dashboard.history") return {
      scope: alpha, editions: [bundle, old].map(({ id, publishedAt }) => ({ id, publishedAt })),
    };
    if (operation === "dashboard.edition") {
      const selected = [old, bundle].find(({ id }) => id === params.editionId);
      assert.ok(selected);
      return { scope: alpha, edition: selected };
    }
    if (operation === "dashboard.graphics") {
      assert.deepEqual(params, { editionId: bundle.id });
      return graphics(bundle, 1);
    }
    assert.fail(`archive reading must not call ${operation}`);
  });
  await h.until(() => saw(h, old.document.brief.text), "the stored V1 page");
  for (const [time, marker] of [[/\b12:00:/, old.document.brief.text], [/\b12:01:/, imaginationText]]) {
    h.click(/^Replay edition$/i);
    await h.until(() => h.action(time), "the requested edition's archive control");
    h.click(time);
    await h.until(() => saw(h, marker), "the selected archived text");
    if (marker === old.document.brief.text) {
      assert.match(h.painted(), /First archived paragraph.*Second archived paragraph/);
      assert.equal(operation(h, "graphics").length, 0);
      h.click(/^Return to live$/i);
      await h.until(() => saw(h, old.document.brief.text) && h.action(/^Replay edition$/i), "V1 live page again");
    }
  }
  await h.until(() => imagePaths(h).length === 1, "a compiled image from the archived V2 geometry");
  assert.deepEqual(operation(h, "edition").map(({ params }) => params.editionId), [old.id, bundle.id]);
  assert.equal(operation(h, "graphics").length, 1);
});

test("late V2 graphics cannot alter a navigated page or a new service's display", async t => {
  for (const navigation of ["archive", "service"]) {
    await t.test(navigation, async () => {
      const stale = gate();
      const old = publication(35);
      const alternate = "https://other-orchard.fixture.invalid";
      const replacement = edition(36, alpha, "A different edition is now on display.");
      const h = await dashboardHost(({ operation, url }) => {
        if (operation === "dashboard.latest") return readOnly(url === alternate ? replacement : old);
        if (operation === "dashboard.graphics") return stale.reply;
        if (operation === "dashboard.history") return { scope: alpha, editions: [] };
        assert.fail(`unexpected ${operation}`);
      });
      await h.until(() => operation(h, "graphics").length === 1, "the old display's pending batch");
      if (navigation === "archive") {
        h.click(/^Replay edition$/i);
        await h.until(() => /no recent.*editions/i.test(h.painted()), "the archive after leaving the display");
      } else {
        h.configure(alternate, "alpha");
        await h.until(() => saw(h, replacement.document.brief.text), "the new service's edition");
      }
      const currentText = h.painted();
      stale.release(graphics(old, 1));
      await h.step(1_000);
      assert.equal(h.painted(), currentText);
      assert.deepEqual(imagePaths(h), []);
      assert.equal(operation(h, "graphics").length, 1);
    });
  }
});

test("Herdr rechecks V2 documents before rendering or requesting any figures", async t => {
  for (const [name, fixture] of invalidPublications) {
    await t.test(name, async () => {
      const document = fixture();
      const bundle = publication(37, document);
      if (name === "prior-edition fact") Object.assign(bundle.evidence.sources, archiveSource);
      const h = await dashboardHost(({ operation }) => {
        assert.equal(operation, "dashboard.latest");
        return readOnly(bundle);
      });
      await h.until(() => /invalid|couldn.t read|failed|unsupported/i.test(h.painted()), "a visible document error");
      assert.ok(!saw(h, factText));
      assert.deepEqual(imagePaths(h), []);
      assert.equal(operation(h, "graphics").length, 0);
    });
  }
});

test("Herdr keeps native equivalents but refuses untrusted or unavailable graphics batches", async t => {
  const bundle = publication(38, page(figure(), figure("Another route")));
  const cases = [
    ["traversal", reply => { reply.assets[1].path = "../outside.svg"; }],
    ["URL", reply => { reply.assets[1].path = "https://fixture.invalid/asset.svg"; }],
    ["duplicate index", reply => { reply.assets[1].index = 0; }],
    ["short mapping", reply => { reply.assets.pop(); }],
    ["wrong edition", reply => { reply.editionId = id(39); }],
    ["wrong scope", reply => { reply.scope = { project: "beta", projects: ["beta"] }; }],
    ["unavailable adapter", () => disconnected],
  ];
  for (const [name, corrupt] of cases) {
    await t.test(name, async () => {
      const result = graphics(bundle, 2);
      const reply = corrupt(result) ?? result;
      const h = await dashboardHost(({ operation }) => {
        if (operation === "dashboard.latest") return readOnly(bundle);
        if (operation === "dashboard.graphics") return reply;
        assert.fail(`unexpected ${operation}`);
      });
      await h.until(() => /(?:image|figure|graphic).*unavailable/i.test(h.painted()), "a native unavailable indicator");
      assert.ok(saw(h, figure().alt) && saw(h, "Another route"));
      assert.deepEqual(imagePaths(h), [], "reject the entire invalid batch before mounting any images");
      h.resize(220);
      await h.step(1_000);
      assert.equal(operation(h, "graphics").length, 1, "no retry on resize");
    });
  }
});

test("Herdr clears displayed prose and open sources after a graphics authorization denial, not a transport failure", async t => {
  const bundle = publication(48);
  const inspect = /\b(?:inspect|show|view)\b.*\bsource/i;
  for (const code of ["edition_unavailable", "unregistered", null]) {
    await t.test(code ?? "transport failure", async () => {
      const pending = gate();
      const h = await dashboardHost(({ operation }) => {
        if (operation === "dashboard.latest") return readOnly(bundle);
        if (operation === "dashboard.graphics") return pending.reply;
        assert.fail(`unexpected ${operation}`);
      });
      await h.until(() => operation(h, "graphics").length === 1 && h.action(inspect), "the pending batch and source control");
      h.click(inspect);
      await h.until(() => saw(h, excerpt), "the inspected source while authorization is pending");
      assert.ok(saw(h, factText));
      pending.release(code === null ? disconnected : { ok: false, error: { code, message: "Fixture authorization denied" } });
      await h.until(() => !saw(h, factText) || /image unavailable/i.test(h.painted()), "the graphics failure to be reflected");

      assert.equal(saw(h, factText), code === null, "only transient failure preserves prose");
      assert.equal(saw(h, excerpt), code === null, "only transient failure preserves inspected evidence");
      assert.equal(Boolean(h.action(inspect)), code === null, "source controls follow the authorization of the edition");
      assert.deepEqual(imagePaths(h), []);
    });
  }
});

test("Herdr releases a releasable graphics batch rejected for changed scope when the pane closes", async () => {
  const bundle = { ...publication(49), scope: portfolio };
  const changedScope = { project: null, projects: ["alpha"] };
  const reply = { ...graphics(bundle, 1), scope: changedScope, releasable: true };
  const pending = gate();
  const h = await dashboardHost(({ operation, params }) => {
    if (operation === "dashboard.latest") return { ...readOnly(bundle), scope: portfolio };
    if (operation === "dashboard.graphics") return pending.reply;
    if (operation === "dashboard.releaseGraphics") return { editionId: params.editionId };
    assert.fail(`unexpected ${operation}`);
  }, { project: null });

  await h.until(() => operation(h, "graphics").length === 1 && saw(h, factText), "the pending portfolio batch");
  pending.release(reply);
  await h.until(() => /image unavailable/i.test(h.painted()) || !saw(h, factText), "the changed-scope batch to be rejected");
  assert.deepEqual(imagePaths(h), [], "the rejected mapping was never mounted");
  h.close();
  await h.until(() => operation(h, "releaseGraphics").length > 0, "cleanup for the adapter-owned batch");
  await h.step(1_000);
  const releases = operation(h, "releaseGraphics");
  assert.equal(releases.length, 1);
  assert.deepEqual(releases[0].params, { editionId: bundle.id }, "cleanup uses the requested edition, not the rejected mapping");
});

const magazineTab = { project: null, destination: "magazine" };
const magazineContents = /\bcontents\b/i;
const inspectSource = /\b(?:inspect|show|view)\b.*\bsource/i;
const magazineDenied = { ok: false, error: { code: "edition_unavailable", message: "Fixture authorization denied" } };
const generateBrief = edition(67, magazineScope, "This is the live Dashboard, not the magazine.");
const magazineRequests = (h, name) => h.calls.filter(call => call.operation === `magazine.${name}`);

function magazineTransport({ manifest, pages }, override = () => undefined) {
  const runs = [];
  return {
    runs,
    respond(request) {
      const { operation, params } = request;
      switch (operation) {
        case "magazine.manifest":
          if (request.project !== undefined) return override(request) ?? magazineDenied;
          assert.deepEqual(params, Object.hasOwn(params, "editionId") ? { editionId: manifest.editionId } : {});
          return override(request) ?? { scope: manifest.scope, manifest };
        case "magazine.page":
        case "magazine.graphics": {
          const record = pages.find(page => page.storyId === params.storyId && page.pageId === params.pageId);
          assert.ok(record, `only request a manifest destination: ${JSON.stringify(params)}`);
          assert.deepEqual(params, magazineAddress(record), "bind each read to the issue, story, page and digest");
          return override(request) ?? (operation === "magazine.page" ? record : {
            ...params, scope: manifest.scope, assets: [{ index: 0, path: assetPath(record.storyId === "moth" ? 71 : 72) }],
          });
        }
        case "magazine.releaseGraphics": return { editionId: params.editionId };
        case "dashboard.latest": return latest(magazineScope, generateBrief);
        case "dashboard.refresh":
          runs.push(params);
          return refresh(magazineScope, "started", firstRun, generateBrief.id);
        case "dashboard.wait": return { scope: magazineScope, status: "pending" };
        default: assert.fail(`unexpected adapter operation ${operation}`);
      }
    },
  };
}

function noDashboardReads(h, transport) {
  assert.equal(operation(h, "latest").length, 0, "never visit the live Dashboard first");
  assert.equal(operation(h, "refresh").length, 0, "no refresh with generation available");
  assert.deepEqual(transport.runs, [], "no generation run admitted");
  assert.ok(!saw(h, generateBrief.document.brief.text));
}

async function enterStory(h, title) {
  const name = new RegExp(title, "i");
  await h.until(() => h.action(name) || h.action(magazineContents), "magazine story or contents control");
  if (!h.action(name)) {
    h.key(h.action(magazineContents), "enter");
    await h.until(() => h.action(name), `contents entry for ${title}`);
  }
  h.key(h.action(name), "enter");
}

function magazineKey(h, label) {
  const action = h.action(label);
  assert.ok(action, `expected magazine keyboard control ${label}`);
  h.key(action, "enter");
}

test("P3-01 the real reader observer proves fresh support without mounting a Wick tab or calling the adapter", async () => {
  const h = await host(request => assert.fail(`observer must not call ${request.operation}`), { observerOnly: true });
  const expired = { phase: "probe", nonce: id(611), expiresAt: epoch };
  h.writeMagazineProbe(expired);
  await h.step(1);
  await h.step(1);
  assert.deepEqual(h.readMagazineProbe(), expired, "the observer must not acknowledge an expired challenge");

  const first = { phase: "probe", nonce: id(612), expiresAt: epoch + 100 };
  const replacement = { ...first, nonce: id(613), expiresAt: epoch + 101 };
  h.writeMagazineProbe(first);
  h.paintFrame(); // Observer sees the first request, but its reply timer has not fired.
  h.writeMagazineProbe(replacement);
  await h.advanceTasks(1);
  assert.deepEqual(h.readMagazineProbe(), replacement, "a scheduled acknowledgement cannot overwrite a new challenge");
  h.paintFrame();
  await h.advanceTasks(1);
  assert.deepEqual(h.readMagazineProbe(), { ...replacement, phase: "ready" });
  assert.ok(h.frames().observer > 0);
  assert.equal(h.frames().dashboard, 0);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.sweeps, []);
});

test("Wick Magazine renders V2 in keyboard reading order, reflows, and isolates colliding page-local refs", async t => {
  for (const [width, direction] of [[840, "row"], [390, "column"]]) {
    await t.test(`${width} layout units`, async () => {
      const transport = magazineTransport(magazineBundle());
      const h = await host(transport.respond, magazineTab);
      h.resize(width);
      await enterStory(h, magazineCopy.short);
      await h.until(() => saw(h, magazineCopy.shortAlt) && imagePaths(h).length === 1, "illustrated moth page");
      const flow = elements(h.render()).reverse()
        .find(node => text(node).includes(magazineCopy.shortFact) && text(node).includes(magazineCopy.shortReading));
      assert.equal(flow?.kind, direction, "V2 flow reflows without changing its reading order");
      assert.match(text(flow), /turns toward.*3 readers.*movement may point.*Attention at the margin/);
      const control = h.action(inspectSource, flow);
      assert.ok(control, "source is exposed as a native action");
      assert.notEqual(control.attributes.get("tab_stop"), false);
      h.key(control, "enter");
      await h.until(() => saw(h, magazinePortfolio.alpha.excerpt), "the short's source by keyboard");
      magazineKey(h, magazineContents);
      await h.until(() => h.action(new RegExp(magazineCopy.feature, "i")), "return to contents");
      const entries = [magazineCopy.short, magazineCopy.feature].map(title => h.action(new RegExp(title, "i")));
      assert.ok(entries.every(node => node && node.attributes.get("tab_stop") !== false), "both entries are keyboard stops");
      const controls = elements(h.render());
      assert.ok(controls.indexOf(entries[0]) < controls.indexOf(entries[1]), "focus order follows contents order");
      await enterStory(h, magazineCopy.feature);
      await h.until(() => saw(h, magazineCopy.featureFact) && saw(h, "11 backups"), "independent feature and its own metric");
      assert.ok(!saw(h, "3 readers") && !saw(h, magazinePortfolio.alpha.excerpt));
      magazineKey(h, inspectSource);
      await h.until(() => saw(h, magazinePortfolio.beta.excerpt), "feature source for the same local ref");
      assert.ok(!saw(h, magazinePortfolio.alpha.excerpt) && !saw(h, unsupportedConnection) && !saw(h, privateSentinel));
      noDashboardReads(h, transport);
    });
  }
});

test("Wick Magazine moves next and previous, then reauthorizes the exact resumed page before painting it", async () => {
  const bundle = magazineBundle();
  const newHead = magazineBundle({ number: 4 }).manifest;
  const pending = gate();
  let restoring = false;
  const transport = magazineTransport(bundle, ({ operation, params }) => {
    if (restoring && operation === "magazine.manifest" && !params.editionId) {
      return { scope: newHead.scope, manifest: newHead };
    }
    if (restoring && operation === "magazine.page") {
      assert.deepEqual(params, magazineAddress(bundle.pages.at(-1)), "resume the same page, not the feature's first page");
      return pending.reply;
    }
  });
  const h = await host(transport.respond, magazineTab);
  const next = /\bnext\b/i, previous = /\b(?:previous|prev)\b/i;
  await enterStory(h, magazineCopy.feature);
  await h.until(() => saw(h, magazineCopy.featureFact) && h.action(next), "feature and next control");
  h.key(h.action(next), "enter");
  await h.until(() => saw(h, magazineCopy.secondFact) && h.action(previous), "second feature page");
  h.key(h.action(previous), "enter");
  await h.until(() => saw(h, magazineCopy.featureFact) && h.action(next), "previous page");
  h.click(next);
  await h.until(() => saw(h, magazineCopy.secondFact), "saved reading position");
  h.select(false);
  restoring = true;
  const before = magazineRequests(h, "page").length;
  h.remount();
  h.select(true);
  await h.until(() => magazineRequests(h, "page").length > before, "authorized reload of the bookmark");
  assert.ok(!saw(h, magazineCopy.secondFact), "a bookmark cannot contain or paint publication content");
  pending.release(bundle.pages.at(-1));
  await h.until(() => saw(h, magazineCopy.secondFact), "resumed page after the read");
  noDashboardReads(h, transport);
});

test("P3-02 a resumed reader can find a newer issue without leaving the saved story until asked", async () => {
  const a = magazineBundle();
  const b = magazineBundle({ number: 23 });
  const latestTitle = "Signals from the new issue";
  const newCover = b.pages[0];
  newCover.document.children[0].text = latestTitle;
  sealMagazinePage(newCover);
  Object.assign(b.manifest.cover, { digest: newCover.digest });
  b.manifest.title = latestTitle;
  const first = magazineTransport(a);
  const second = magazineTransport(b);
  const lookup = gate();
  let published = false;
  const h = await host(request => {
    const { operation, params } = request;
    if (published && operation === "magazine.manifest" && !params.editionId) return lookup.reply;
    return (params.editionId === b.manifest.editionId ? second : first).respond(request);
  }, magazineTab);

  await enterStory(h, magazineCopy.feature);
  await h.until(() => h.action(/\bnext\b/i), "the initial feature page");
  h.click(/\bnext\b/i);
  await h.until(() => saw(h, magazineCopy.secondFact), "a saved position inside issue A");
  h.select(false);
  published = true;
  const from = h.calls.length;
  h.remount();
  h.select(true);
  await h.until(() => saw(h, magazineCopy.secondFact), "the restored story in A despite the new head");

  const checkedLatest = () => h.calls.slice(from).some(call =>
    call.operation === "magazine.manifest" && !call.params.editionId);
  const checkLatest = /(?:check|find|look|see).*\b(?:new(?:er|est)?|latest)\b.*\b(?:issue|edition)/i;
  if (!checkedLatest()) magazineKey(h, checkLatest);
  await h.until(checkedLatest, "a manifest lookup without the saved edition ID");
  assert.ok(saw(h, magazineCopy.secondFact), "checking for a new issue must retain the authorized reading place");
  lookup.release({ scope: b.manifest.scope, manifest: b.manifest });
  const readLatest = /(?:open|read|view|switch).*\b(?:new(?:er|est)?|latest)\b.*\b(?:issue|edition)/i;
  await h.until(() => h.action(readLatest), "offer issue B without opening it");
  assert.ok(h.calls.slice(from).some(call => call.operation === "magazine.manifest" &&
    call.params.editionId === a.manifest.editionId), "keep A authorized by its exact edition ID");
  assert.ok(saw(h, magazineCopy.secondFact));
  assert.ok(!magazineRequests(h, "page").some(call => call.params.editionId === b.manifest.editionId));
  magazineKey(h, readLatest);
  await h.until(() => saw(h, latestTitle) && magazineRequests(h, "page").some(call =>
    call.params.editionId === b.manifest.editionId), "issue B after explicit reader selection");
  assert.ok(!saw(h, magazineCopy.secondFact));
  noDashboardReads(h, first);
  assert.deepEqual(second.runs, []);
});

test("checking for a newer issue offers an expanded portfolio after separately reauthorizing the open issue", async () => {
  const old = magazineBundle();
  const newer = magazineBundle({ number: 38 });
  newer.manifest.scope = { project: null, projects: [...old.manifest.scope.projects, "workshop"] };
  for (const page of newer.pages) page.scope = newer.manifest.scope;
  const title = "The expanded portfolio issue";
  newer.manifest.title = title;
  newer.pages[0].document.children[0].text = title;
  newer.manifest.cover.digest = sealMagazinePage(newer.pages[0]).digest;
  const second = magazineTransport(newer);
  const exact = gate();
  let published = false;
  const first = magazineTransport(old, ({ operation, params }) => {
    if (!published || operation !== "magazine.manifest") return;
    if (params.editionId === old.manifest.editionId) return exact.reply;
    return { scope: newer.manifest.scope, manifest: newer.manifest };
  });
  const h = await host(request => (
    request.params.editionId === newer.manifest.editionId ? second : first
  ).respond(request), magazineTab);
  await enterStory(h, magazineCopy.short);
  await h.until(() => saw(h, magazineCopy.shortFact) && h.action(inspectSource), "old portfolio story open");
  magazineKey(h, inspectSource);
  await h.until(() => saw(h, magazinePortfolio.alpha.excerpt), "old story's source open");

  const from = h.calls.length;
  const open = /\bopen\b.*\bnewer issue\b/i;
  published = true;
  magazineKey(h, /\bcheck\b.*\bnewer issue\b/i);
  const checks = () => h.calls.slice(from).filter(call => call.operation === "magazine.manifest").map(call => call.params);
  await h.until(() => checks().length >= 2, "latest manifest followed by the exact old edition");
  assert.deepEqual(checks(), [{}, { editionId: old.manifest.editionId }]);
  assert.ok(saw(h, magazineCopy.shortFact) && saw(h, magazinePortfolio.alpha.excerpt));
  assert.ok(!h.action(open), "do not offer the new issue before the exact old edition is authorized");

  exact.release({ scope: old.manifest.scope, manifest: old.manifest });
  await h.until(() => h.action(open), "offer the new portfolio issue without leaving the old story");
  assert.ok(saw(h, magazineCopy.shortFact) && saw(h, magazinePortfolio.alpha.excerpt));
  const fetchedNew = () => magazineRequests(h, "page").filter(call => call.params.editionId === newer.manifest.editionId);
  assert.deepEqual(fetchedNew(), []);
  magazineKey(h, open);
  await h.until(() => saw(h, title) && fetchedNew().length === 1, "the new cover opens on explicit selection");
  assert.deepEqual(fetchedNew()[0].params, magazineAddress(newer.pages[0]));
  assert.ok(!saw(h, magazineCopy.shortFact) && !saw(h, magazinePortfolio.alpha.excerpt));
});

test("P3-02 latest lookup preserves the open source on transport failure but clears it on revocation", async () => {
  const issue = magazineBundle();
  const drop = gate(), revoked = gate();
  let latestReply;
  const transport = magazineTransport(issue, ({ operation, params }) => {
    if (latestReply && operation === "magazine.manifest" && !Object.hasOwn(params, "editionId")) return latestReply;
  });
  const h = await host(transport.respond, magazineTab);
  await enterStory(h, magazineCopy.short);
  await h.until(() => saw(h, magazineCopy.shortFact) && h.action(inspectSource), "issue A and its source control");
  magazineKey(h, inspectSource);
  await h.until(() => saw(h, magazinePortfolio.alpha.excerpt), "issue A's source inspector");
  const check = /\bcheck\b.*\bnewer issue\b/i;
  const latestRequests = () => magazineRequests(h, "manifest").filter(call => !Object.hasOwn(call.params, "editionId")).length;
  const initialLatest = latestRequests();
  const inspectedPages = magazineRequests(h, "page").length;
  latestReply = drop.reply;
  magazineKey(h, check);
  await h.until(() => latestRequests() === initialLatest + 1, "an explicit latest check");
  drop.release(disconnected);
  await h.until(() => /couldn.t check|check.*failed|try again/i.test(h.painted()) && h.action(check),
    "a retryable latest lookup failure");
  assert.ok(saw(h, magazineCopy.shortFact), "a connection failure does not revoke A");
  assert.ok(saw(h, magazinePortfolio.alpha.excerpt), "a connection failure preserves the open inspector");
  assert.equal(magazineRequests(h, "page").length, inspectedPages, "the failure did not reopen the story");

  latestReply = revoked.reply;
  magazineKey(h, check);
  await h.until(() => latestRequests() === initialLatest + 2, "a second latest check");
  revoked.release(magazineDenied);
  await h.until(() => /denied|not available|unavailable/i.test(h.painted()), "the explicit edition_unavailable denial");
  assert.ok(!saw(h, magazineCopy.shortFact) && !saw(h, magazinePortfolio.alpha.excerpt));
  assert.ok(!h.action(inspectSource) && !h.action(check), "no old page or inspector remains interactive");
  assert.equal(magazineRequests(h, "page").length, inspectedPages, "do not try to restore a revoked page");
  noDashboardReads(h, transport);
});

test("X01 an empty or replaced same-scope head does not prove the displayed issue is still authorized", async t => {
  for (const newHead of ["empty after epoch change", "B after checkout binding change"]) {
    await t.test(newHead, async () => {
      const a = magazineBundle();
      const latest = newHead.startsWith("empty") ? null : magazineBundle({ number: 37 }).manifest;
      const unavailableNow = gate(), deniedSince = gate();
      let exactReply;
      const transport = magazineTransport(a, ({ operation, params }) => {
        if (!exactReply || operation !== "magazine.manifest") return;
        if (params.editionId === a.manifest.editionId) return exactReply;
        if (!Object.hasOwn(params, "editionId")) return { scope: a.manifest.scope, manifest: latest };
      });
      const h = await host(transport.respond, magazineTab);
      await enterStory(h, magazineCopy.short);
      await h.until(() => h.action(inspectSource), "the visible story in A");
      magazineKey(h, inspectSource);
      await h.until(() => saw(h, magazinePortfolio.alpha.excerpt), "the open inspector in A");
      const check = /\bcheck\b.*\bnewer issue\b/i;
      const exactChecks = () => magazineRequests(h, "manifest")
        .filter(({ params }) => params.editionId === a.manifest.editionId).length;
      const initial = exactChecks();

      exactReply = unavailableNow.reply;
      magazineKey(h, check);
      await h.until(() => exactChecks() === initial + 1, "reauthorization of displayed A despite an unchanged slug list");
      unavailableNow.release(disconnected);
      await h.until(() => h.action(check), "return from the transient exact lookup failure");
      assert.ok(saw(h, magazineCopy.shortFact) && saw(h, magazinePortfolio.alpha.excerpt), "transient failure preserves A and its inspector");

      exactReply = deniedSince.reply;
      magazineKey(h, check);
      await h.until(() => exactChecks() === initial + 2, "retry of the same exact A authorization");
      deniedSince.release(magazineDenied);
      await h.until(() => /denied|not available|unavailable/i.test(h.painted()), "denial of A's exact edition ID");
      assert.ok(!saw(h, magazineCopy.shortFact) && !saw(h, magazinePortfolio.alpha.excerpt));
      assert.ok(!h.action(inspectSource));
      assert.ok(!magazineRequests(h, "page").some(call => call.params.editionId === latest?.editionId),
        "do not replace the denied story with B without reader action");
      noDashboardReads(h, transport);
    });
  }
});

test("MAG-04 a remounted magazine restores the reading offset only after its page is authorized", async () => {
  const bundle = magazineBundle();
  const story = bundle.manifest.stories[1];
  const long = bundle.pages.find(record => record.pageId === story.pages[0].pageId);
  long.document.children.push(...Array.from({ length: 48 }, (_, index) => ({
    type: "text", role: "imagination", refs: [],
    text: `Field exercise ${index + 1}. Imagine placing the untouched copy on a separate shelf.`,
  })));
  story.pages[0].digest = sealMagazinePage(long).digest;
  const pending = gate();
  let remounting = false;
  const transport = magazineTransport(bundle, ({ operation, params }) => {
    if (remounting && operation === "magazine.page") {
      assert.deepEqual(params, magazineAddress(long));
      return pending.reply;
    }
  });
  const h = await host(transport.respond, magazineTab);
  await enterStory(h, magazineCopy.feature);
  await h.until(() => saw(h, "Field exercise 48"), "a long magazine page");
  const position = 730;
  h.userScroll(position);
  await h.step(250);
  assert.equal(h.scroll().offset().y, position, "the initial position is within the page, not at its top or bottom");

  const pageReads = magazineRequests(h, "page").length;
  remounting = true;
  h.remount();
  await h.until(() => magazineRequests(h, "page").length > pageReads, "fresh authorization of the saved page");
  await h.step(250);
  assert.equal(h.scroll().offset().y, 0, "no bookmark movement while page authorization is pending");
  assert.ok(!saw(h, "Field exercise 48"), "cached prose is not shown while authorization is pending");
  pending.release(long);
  await h.until(() => saw(h, "Field exercise 48") && Math.abs(h.scroll().offset().y - position) <= 1,
    "authorized page at the saved position within one layout unit");
  noDashboardReads(h, transport);
});

function storedMagazineOffset(h, record) {
  return h.storedValues().map(raw => {
    try { return JSON.parse(raw); } catch { return null; }
  }).find(value => value?.editionId === record.editionId && value?.storyId === record.storyId &&
    value?.pageId === record.pageId)?.offset;
}

async function scrolledMagazine({ position = 101.22, separateObserverStorage = false } = {}) {
  const bundle = magazineBundle();
  const feature = bundle.pages[2];
  const longText = "This is the final restore rehearsal.";
  feature.document.children = feature.document.children.filter(node => node.type !== "figure");
  feature.document.children.push(...Array.from({ length: 25 }, (_, index) => ({
    type: "text", role: "imagination", refs: [],
    text: index === 24 ? longText : `Rehearsal ${index + 1}. Imagine using a separate copy for every restore.`,
  })));
  bundle.manifest.stories[1].pages[0].digest = sealMagazinePage(feature).digest;
  const h = await host(magazineTransport(bundle).respond, {
    ...magazineTab, separateObserverStorage,
    // The long article overflows; its loading placeholder and the short
    // Dashboard fit in the viewport and clamp a reused handle to zero.
    contentHeight: scrollArea => text(scrollArea).includes(longText) ? 1_320 : 120,
  });
  const saved = () => storedMagazineOffset(h, feature);
  const matchesBookmark = value => Math.abs(value - position) <= 1;
  const restored = () => saw(h, longText) && matchesBookmark(h.scroll().offset().y);
  await enterStory(h, magazineCopy.feature);
  await h.until(() => saw(h, longText), "the long story is open");
  await h.step(100);
  if (position !== 0) {
    h.userScroll(position);
    await h.until(() => matchesBookmark(saved()), "the native wheel position is bookmarked");
  }
  return { h, saved, restored, matchesBookmark, longText };
}

test("MAG-04 short loading and Dashboard layouts cannot replace a saved magazine offset", async t => {
  for (const destination of ["terminal", "Dashboard"]) {
    await t.test(destination, async () => {
      const { h, saved, restored, matchesBookmark, longText } = await scrolledMagazine();
      if (destination === "terminal") {
        h.select(false);
        await h.step(250);
        h.select(true);
      } else {
        h.declareDestination("dashboard");
        h.select(true);
        await h.until(() => saw(h, generateBrief.document.brief.text), "the short live Dashboard");
        assert.ok(matchesBookmark(saved()), "the Dashboard cannot overwrite the article's bookmark");
        h.declareDestination("magazine");
        h.select(true);
      }
      assert.ok(!saw(h, longText), "the old article is not painted while reverifying");
      await h.until(restored, "the authorized article at the original within-page position");
      assert.ok(matchesBookmark(saved()), "the saved bookmark survives switching destinations");
    });
  }
});

test("MAG-04 a prepainted reveal does not consume the bookmark before native movement", async () => {
  const { h, saved, restored, matchesBookmark, longText } = await scrolledMagazine();
  h.remount();
  await h.until(() => saw(h, longText) && h.scrollMovementPending(), "authorized story with native movement scheduled");
  assert.equal(h.scroll().offset().y, 0, "GPUI has measured the reveal but the next frame has not applied it");
  await h.advanceTasks();
  assert.ok(matchesBookmark(saved()), "tasks before the next frame cannot save the unconfirmed offset");
  // Close in the gap between prepaint measurement and the next native frame.
  h.remount();
  assert.ok(matchesBookmark(saved()), "closing before movement cannot replace the nonzero bookmark with top");
  await h.until(restored, "the next mount still restores the previous position");

  await h.step(100);
  h.userScroll(0);
  await h.until(() => saved() === 0, "a real user scroll to top replaces the bookmark");
  h.remount();
  await h.until(() => saw(h, longText), "the same article returns after the user's explicit scroll");
  await h.step(100);
  assert.equal(h.scroll().offset().y, 0);
  assert.equal(saved(), 0);
});

test("MAG-04 delayed illustrations do not truncate a near-bottom reading bookmark", async () => {
  const bundle = magazineBundle();
  const feature = bundle.pages[2];
  feature.document.children.push(...Array.from({ length: 30 }, (_, index) => ({
    type: "text", role: "imagination", refs: [], text: `Restore rehearsal ${index + 1}. Imagine reviewing the backup on paper.`,
  })));
  bundle.manifest.stories[1].pages[0].digest = sealMagazinePage(feature).digest;
  const delayed = gate();
  let resuming = false;
  const transport = magazineTransport(bundle, ({ operation, params }) => {
    if (resuming && operation === "magazine.graphics") {
      assert.deepEqual(params, magazineAddress(feature));
      return delayed.reply;
    }
  });
  const h = await host(transport.respond, {
    ...magazineTab,
    // Native captions and long prose remain in flow; mounted images add their layout height.
    contentHeight: scrollArea => 1_240 + elements(scrollArea)
      .filter(node => node.kind === "image")
      .reduce((height, image) => height + image.attributes.get("h"), 0),
  });
  await enterStory(h, magazineCopy.feature);
  await h.until(() => saw(h, "Restore rehearsal 30") && imagePaths(h).length === 1, "fully illustrated feature");
  const maxOffset = () => h.scroll().content_size().height - h.scroll().viewport_size().height;
  const bookmark = maxOffset() - 35;
  h.userScroll(bookmark);
  await h.step(250);
  assert.equal(h.scroll().offset().y, bookmark);

  const graphicsReads = magazineRequests(h, "graphics").length;
  resuming = true;
  h.remount();
  await h.until(() => saw(h, "Restore rehearsal 30") && saw(h, magazineCopy.featureAlt) &&
    magazineRequests(h, "graphics").length > graphicsReads, "authorized native text with its illustration still pending");
  for (let frame = 0; frame < 6; frame++) await h.step(100);
  assert.deepEqual(imagePaths(h), []);
  assert.ok(bookmark > maxOffset(), "the original position is beyond the temporary text-only scroll range");

  delayed.release({
    ...magazineAddress(feature), scope: bundle.manifest.scope, assets: [{ index: 0, path: assetPath(72) }],
  });
  await h.until(() => imagePaths(h).length === 1 && Math.abs(h.scroll().offset().y - bookmark) <= 1,
    "the resumed illustrated page reaches its original near-bottom position");
  assert.ok(maxOffset() > bookmark);
  noDashboardReads(h, transport);
});

test("MAG-05 reader movement in authorized text supersedes a bookmark waiting for illustrations", async t => {
  for (const [name, latestOffset, exit] of [
    ["new position", 185, null],
    ["intentional return to top", 0, null],
    ["two wheel gestures return to top before the save timer", 0, null],
    ["close before the save timer", 185, "close"],
    ["switch to terminal before the save timer", 185, "terminal"],
  ]) {
    await t.test(name, async () => {
      const bundle = magazineBundle();
      const feature = bundle.pages[2];
      const lastLine = "Imagine the separate copy still on the shelf.";
      feature.document.children.push(...Array.from({ length: 28 }, () => ({
        type: "text", role: "imagination", refs: [], text: lastLine,
      })));
      bundle.manifest.stories[1].pages[0].digest = sealMagazinePage(feature).digest;
      const pending = gate();
      let resuming = false;
      const transport = magazineTransport(bundle, ({ operation }) => {
        if (resuming && operation === "magazine.graphics") return pending.reply;
      });
      const h = await host(transport.respond, {
        ...magazineTab,
        contentHeight: area => text(area).includes(lastLine) ? 1_240 + elements(area)
          .filter(node => node.kind === "image").reduce((height, image) => height + image.attributes.get("h"), 0) : 120,
      });
      const saved = () => storedMagazineOffset(h, feature);
      await enterStory(h, magazineCopy.feature);
      await h.until(() => saw(h, lastLine) && imagePaths(h).length === 1, "fully illustrated article");
      await h.step(100);
      const oldOffset = 580;
      h.userScroll(oldOffset);
      await h.until(() => saved() === oldOffset, "initial saved bookmark");

      const graphicsReads = magazineRequests(h, "graphics").length;
      resuming = true;
      h.remount();
      await h.until(() => saw(h, lastLine) && magazineRequests(h, "graphics").length > graphicsReads,
        "authorized scrollable article with graphics outstanding");
      assert.deepEqual(imagePaths(h), []);
      h.userScroll(185);
      assert.equal(h.scroll().offset().y, 185, "the first native wheel gesture actually moves the text");
      if (latestOffset === 0) {
        if (name === "intentional return to top") await h.step(100);
        h.userScroll(0);
        assert.equal(h.scroll().offset().y, 0, "a second native gesture intentionally goes back to top");
      }
      if (exit === "close") h.remount();
      if (exit === "terminal") h.select(false);
      await h.until(() => saved() === latestOffset, "reader movement is saved before graphics finish");
      if (exit === "terminal") h.select(true);

      pending.release({
        ...magazineAddress(feature), scope: bundle.manifest.scope, assets: [{ index: 0, path: assetPath(72) }],
      });
      await h.until(() => imagePaths(h).length === 1 && Math.abs(h.scroll().offset().y - latestOffset) <= 1,
        "the delayed illustration is mounted at the reader's new position");
      for (let frame = 0; frame < 8; frame++) await h.step(100);
      assert.ok(Math.abs(h.scroll().offset().y - latestOffset) <= 1,
        "the old bookmark cannot move the reader after graphics arrive");
      assert.ok(Math.abs(saved() - latestOffset) <= 1);
    });
  }
});

test("MAG-05 a native reveal frame before the deferred wheel save cannot undo reader movement", async () => {
  const { h, saved, longText } = await scrolledMagazine();
  h.remount();
  await h.until(() => saw(h, longText) && h.scrollMovementPending(), "the old bookmark is measured and waiting for its next frame");
  assert.equal(h.scroll().offset().y, 0);

  const readerOffset = 240;
  h.userScroll(readerOffset);
  assert.equal(h.scroll().offset().y, readerOffset, "native wheel movement completed in the authorized article");
  // The already requested native frame can happen before the save timer is
  // due. Let immediate tasks run, then paint without advancing the clock.
  await h.advanceTasks(0);
  h.paintFrame();
  await h.until(() => Math.abs(saved() - readerOffset) <= 1 && Math.abs(h.scroll().offset().y - readerOffset) <= 1,
    "the wheel movement remains both visible and bookmarked after the queued reveal frame");
  h.remount();
  await h.until(() => saw(h, longText) && Math.abs(h.scroll().offset().y - readerOffset) <= 1,
    "remount restores the wheel position rather than the superseded bookmark");
});

test("MAG-05 terminal switching preserves native scrollbar movement across separate observer and reader storage", async () => {
  const { h, saved, longText } = await scrolledMagazine({ position: 0, separateObserverStorage: true });
  assert.ok(h.frames().observer > 0, "the layout observer is present");
  assert.equal(saved(), 0, "the reader namespace starts with a top bookmark");
  const dragOffset = 117;
  h.dragScrollbarTo(dragOffset);
  assert.equal(h.scroll().offset().y, dragOffset, "dragging the native thumb moves the reading area without wheel input");

  h.select(false);
  await h.step(250);
  h.select(true);
  const dragRestored = () => saw(h, longText) && Math.abs(h.scroll().offset().y - dragOffset) <= 1;
  await h.until(dragRestored, "the reader gets the dragged position after returning from the terminal");
  h.remount();
  await h.until(dragRestored, "the dragged position is also available to a fresh reader instance");
});

test("MAG-05 an unconfirmed reveal preserves the saved bookmark and does not disable later wheel saves", async t => {
  for (const next of ["close without movement", "scroll after the missed reveal"]) {
    await t.test(next, async () => {
      const { h, saved, restored, matchesBookmark, longText } = await scrolledMagazine();
      h.remount();
      await h.until(() => saw(h, longText) && h.scrollMovementPending(), "the old bookmark has a measured native reveal");
      assert.equal(h.scroll().offset().y, 0);

      // The next real layout can fit all the content. GPUI applies the
      // queued reveal on that frame but clamps the offset to the new range.
      h.resize(840, 1_500);
      assert.equal(h.scroll().content_size().height, h.scroll().viewport_size().height);
      for (let frame = 0; frame < 20; frame++) await h.step(100);
      assert.equal(h.scroll().offset().y, 0, "the requested nonzero movement never happened");
      assert.ok(matchesBookmark(saved()), "a passive zero cannot replace the prior pointer after the confirmation window");

      if (next === "close without movement") {
        h.remount();
        assert.ok(matchesBookmark(saved()), "closing on a passive zero preserves the bookmark");
        h.resize(840, 480);
        await h.until(restored, "the old bookmark is still usable in a normal viewport");
      } else {
        h.resize(840, 480);
        h.userScroll(240);
        await h.until(() => saved() === 240, "wheel input still saves on the same page after an unconfirmed reveal");
        for (let frame = 0; frame < 8; frame++) await h.step(100);
        assert.equal(h.scroll().offset().y, 240);
        assert.equal(saved(), 240, "the expired reveal cannot undo a later reading position");
      }
    });
  }
});

function rasterReply(page, number, assets = []) {
  return {
    ...magazineAddress(page), scope: page.scope, releasable: true, assets,
    illustration: { digest: page.illustration.digest, path: assetPath(number, "png") },
  };
}

const equivalentVisible = (h, { illustration: { alt, caption, credit } }) =>
  [alt, caption, credit].every(value => saw(h, value));

test("Wick Magazine mounts native raster on a diagram-free cover and beside a story diagram", async () => {
  const bundle = magazineBundle();
  const cover = addMagazineIllustration(bundle, 0);
  const story = addMagazineIllustration(bundle, 1);
  const pending = gate();
  const coverGraphics = rasterReply(cover, 81);
  const storyGraphics = rasterReply(story, 82, [{ index: 0, path: assetPath(71) }]);
  const transport = magazineTransport(bundle, ({ operation, params }) => {
    if (operation === "magazine.page") return magazineReaderPage(params.storyId === null ? cover : story);
    if (operation === "magazine.graphics") return params.storyId === null ? pending.reply : storyGraphics;
  });
  const h = await host(transport.respond, magazineTab);
  await h.until(() => magazineRequests(h, "graphics").length === 1 && equivalentVisible(h, cover),
    "pending cover raster with the full text equivalent");
  assert.deepEqual(imagePaths(h), []);

  pending.release(coverGraphics);
  await h.until(() => imagePaths(h).includes(coverGraphics.illustration.path), "the PNG passed to the native image builder");
  assert.deepEqual(imagePaths(h), [coverGraphics.illustration.path]);
  assert.ok(elements(h.render()).some(node => node.attributes.get("role") === "image" &&
    node.attributes.get("accessibility_label") === cover.illustration.alt &&
    elements(node).some(child => child.kind === "image" && child.input === coverGraphics.illustration.path)),
  "the native cover image has the descriptor's accessible alternative");

  await enterStory(h, magazineCopy.short);
  await h.until(() => imagePaths(h).length === 2, "the story raster and its independent diagram");
  assert.deepEqual(new Set(imagePaths(h)), new Set([storyGraphics.illustration.path, storyGraphics.assets[0].path]));
  assert.ok(equivalentVisible(h, story) && saw(h, magazineCopy.shortAlt));
  assert.ok(!equivalentVisible(h, cover));
  noDashboardReads(h, transport);
});

test("Wick Magazine does not request graphics or paint metadata for an unsealed illustration", async () => {
  const bundle = magazineBundle();
  const cover = addMagazineIllustration(bundle, 0);
  const reply = structuredClone(magazineReaderPage(cover));
  reply.illustration.alt = "Unsealed alternative from a different issue.";
  const transport = magazineTransport(bundle, ({ operation }) => operation === "magazine.page" ? reply : undefined);
  const h = await host(transport.respond, magazineTab);
  await h.until(() => /couldn.t read wick magazine|not available in this scope/i.test(h.painted()), "rejection of the modified page");
  assert.ok(!saw(h, reply.illustration.alt) && !saw(h, cover.illustration.caption));
  assert.equal(magazineRequests(h, "graphics").length, 0);
  assert.deepEqual(imagePaths(h), []);
});

test("Wick Magazine refuses unverifiable raster replies and retains the native text equivalent", async t => {
  for (const [name, invalid] of [
    ["wrong image digest", reply => ({ ...reply, illustration: { ...reply.illustration, digest: "f".repeat(64) } })],
    ["wrong page identity", reply => ({ ...reply, pageId: "another-page" })],
    ["nonlocal image path", reply => ({ ...reply, illustration: {
      ...reply.illustration, path: "https://images.fixture.invalid/cover.png",
    } })],
    ["transport failure", () => disconnected],
  ]) {
    await t.test(name, async () => {
      const bundle = magazineBundle();
      const cover = addMagazineIllustration(bundle, 0);
      const transport = magazineTransport(bundle, ({ operation }) => {
        if (operation === "magazine.page") return magazineReaderPage(cover);
        if (operation === "magazine.graphics") return invalid(rasterReply(cover, 83));
      });
      const h = await host(transport.respond, magazineTab);
      await h.until(() => /(?:image|illustration|graphic).*unavailable/i.test(h.painted()), "native raster unavailable notice");
      assert.ok(equivalentVisible(h, cover));
      assert.deepEqual(imagePaths(h), []);
    });
  }
});

test("Wick Magazine rejects raster graphics from a different scope at the same page address", async () => {
  const bundle = magazineBundle();
  const cover = addMagazineIllustration(bundle, 0);
  const pending = gate();
  const transport = magazineTransport(bundle, ({ operation }) => {
    if (operation === "magazine.page") return magazineReaderPage(cover);
    if (operation === "magazine.graphics") return pending.reply;
  });
  const h = await host(transport.respond, magazineTab);
  await h.until(() => magazineRequests(h, "graphics").length === 1 && equivalentVisible(h, cover), "authorized cover text");
  pending.release({ ...rasterReply(cover, 84), scope: { project: null, projects: ["alpha"] } });
  await h.until(() => /not available in this scope/i.test(h.painted()), "cross-scope raster reply revoking the cover");
  assert.deepEqual(imagePaths(h), []);
  assert.ok(!saw(h, cover.illustration.alt) && !saw(h, bundle.manifest.title));
});

test("Wick Magazine ignores a late cover raster after navigating away or changing scope", async t => {
  for (const change of ["page", "scope"]) {
    await t.test(change, async () => {
      const bundle = magazineBundle();
      const cover = addMagazineIllustration(bundle, 0);
      const pending = gate(), narrowed = gate();
      const transport = magazineTransport(bundle, ({ operation, params, project }) => {
        if (operation === "magazine.manifest" && project === "beta") return narrowed.reply;
        if (params.storyId !== null) return;
        if (operation === "magazine.page") return magazineReaderPage(cover);
        if (operation === "magazine.graphics") return pending.reply;
      });
      const h = await host(transport.respond, magazineTab);
      await h.until(() => magazineRequests(h, "graphics").length === 1 && equivalentVisible(h, cover), "pending cover raster");
      const [origin] = magazineRequests(h, "graphics");
      assert.equal(Object.hasOwn(origin, "project"), false, "the pending cover request is unpinned");
      if (change === "page") {
        await enterStory(h, magazineCopy.short);
        await h.until(() => saw(h, magazineCopy.shortFact) && imagePaths(h).length === 1, "the next page's own diagram");
      } else {
        h.configure(originalOrigin, "beta");
        await h.until(() => magazineRequests(h, "manifest").some(call => call.url === originalOrigin && call.project === "beta"),
          "a new manifest read using the beta selector");
      }
      pending.release(rasterReply(cover, 85));
      await h.until(() => magazineRequests(h, "releaseGraphics").length > 0, "cleanup of the late raster");
      assert.deepEqual(magazineRequests(h, "releaseGraphics").map(({ painted: _painted, ...request }) => request), [
        { url: origin.url, operation: "magazine.releaseGraphics", params: magazineAddress(cover) },
      ], "release the original unpinned cover even after the selector changes");
      assert.deepEqual(imagePaths(h), change === "page" ? [assetPath(71)] : []);
      assert.ok(!saw(h, cover.illustration.alt) && !saw(h, cover.illustration.caption));
      if (change === "scope") {
        narrowed.release(magazineDenied);
        await h.until(() => /not available in this scope/i.test(h.painted()), "denial under the new pin");
      }
    });
  }
});

test("Wick Magazine fences late figure results and keeps native equivalents when graphics are missing", async () => {
  const bundle = magazineBundle();
  const late = gate();
  const transport = magazineTransport(bundle, ({ operation, params }) => {
    if (operation === "magazine.graphics") {
      if (params.storyId === "moth") return late.reply;
      return disconnected;
    }
  });
  const h = await host(transport.respond, magazineTab);
  await enterStory(h, magazineCopy.short);
  await h.until(() => magazineRequests(h, "graphics").length > 0 && saw(h, magazineCopy.shortAlt), "pending moth art with native text");
  await enterStory(h, magazineCopy.feature);
  await h.until(() => saw(h, magazineCopy.featureAlt) && /(?:image|graphic|figure).*unavailable/i.test(h.painted()),
    "the feature's missing graphics and its native equivalent");
  late.release({ ...magazineAddress(bundle.pages[1]), scope: magazineScope, assets: [{ index: 0, path: assetPath(73) }] });
  await h.step(1_000);
  assert.deepEqual(imagePaths(h), [], "obsolete graphics never mount on another story");
  assert.ok(saw(h, magazineCopy.featureFact) && !saw(h, magazineCopy.shortFact));
  noDashboardReads(h, transport);
});

test("Wick Magazine clears the inspector on a scope change before the new authority replies", async () => {
  const bundle = magazineBundle();
  const late = gate(), narrowed = gate();
  const transport = magazineTransport(bundle, ({ operation, project }) => {
    if (project === "beta" && operation === "magazine.manifest") return narrowed.reply;
    if (operation === "magazine.graphics") return late.reply;
  });
  const h = await host(transport.respond, magazineTab);
  await enterStory(h, magazineCopy.short);
  await h.until(() => h.action(inspectSource), "source action in original scope");
  h.click(inspectSource);
  await h.until(() => saw(h, magazinePortfolio.alpha.excerpt) && magazineRequests(h, "graphics").length === 1,
    "source inspector and in-flight graphics in original scope");
  h.configure(originalOrigin, "beta");
  await h.until(() => magazineRequests(h, "manifest").some(call => call.project === "beta"), "manifest read for the new pin");
  late.release({ ...magazineAddress(bundle.pages[1]), scope: magazineScope, assets: [{ index: 0, path: assetPath(73) }] });
  await h.step();
  assert.ok(!saw(h, magazineCopy.shortFact));
  assert.ok(!saw(h, magazinePortfolio.alpha.excerpt) && !h.action(inspectSource), "source and its control disappear");
  assert.deepEqual(imagePaths(h), []);
  narrowed.release(magazineDenied);
  await h.until(() => /denied|not available|unavailable/i.test(h.painted()), "magazine denial for the changed scope");
  noDashboardReads(h, transport);
});

test("MAG-03 a pinned magazine accepts only its exact scope or an adapter-confirmed alias", async t => {
  for (const [name, selector, configuredProject, accepted] of [
    ["direct pin", "alpha", undefined, true],
    ["unrelated pin", "beta", undefined, false],
    ["unconfirmed alias", "oldalpha", undefined, false],
    ["wrong alias binding", "beta", "oldalpha", false],
    ["verified alias", "oldalpha", "oldalpha", true],
  ]) {
    await t.test(name, async () => {
      const bundle = magazineBundle({ standalone: true });
      bundle.manifest.scope = alpha;
      for (const record of bundle.pages) record.scope = alpha;
      const transport = magazineTransport(bundle, request => {
        if (request.operation === "magazine.manifest") {
          assert.equal(request.project, selector, "forward the configured selector unchanged to the adapter");
          return { scope: alpha, manifest: bundle.manifest, ...(configuredProject ? { configuredProject } : {}) };
        }
      });
      const h = await host(transport.respond, { ...magazineTab, project: selector });
      await h.until(() => magazineRequests(h, "manifest").length > 0, "adapter receives the pinned read");
      if (accepted) {
        await enterStory(h, magazineCopy.short);
        await h.until(() => saw(h, magazineCopy.shortFact), "authorized canonical alpha page");
        assert.ok(magazineRequests(h, "page").every(call => call.project === selector),
          "page reads still use the configured selector for authorization");
      } else {
        await h.until(() => /denied|not available|unavailable|invalid|couldn.t read/i.test(h.painted()),
          "rejection of a manifest for a different project");
        assert.equal(magazineRequests(h, "page").length, 0, "reject before requesting even the cover");
        assert.ok(!saw(h, bundle.manifest.title) && !h.action(new RegExp(magazineCopy.short, "i")));
      }
      noDashboardReads(h, transport);
    });
  }
});

test("Wick Magazine ignores a late page after navigation and rejects a reply with the wrong story", async () => {
  const bundle = magazineBundle();
  const late = gate();
  let holdFeature = true;
  const transport = magazineTransport(bundle, ({ operation, params }) => {
    if (operation === "magazine.page" && params.storyId === "restore") {
      return holdFeature ? late.reply : { ...bundle.pages[2], storyId: "moth" };
    }
  });
  const h = await host(transport.respond, magazineTab);
  await enterStory(h, magazineCopy.feature);
  await h.until(() => magazineRequests(h, "page").some(call => call.params.storyId === "restore"), "pending feature");
  await enterStory(h, magazineCopy.short);
  await h.until(() => saw(h, magazineCopy.shortFact), "moth story after leaving the pending feature");
  late.release(bundle.pages[2]);
  await h.step();
  assert.ok(saw(h, magazineCopy.shortFact) && !saw(h, magazineCopy.featureFact), "obsolete page never paints");
  holdFeature = false;
  await enterStory(h, magazineCopy.feature);
  await h.until(() => /invalid|couldn.t read|failed|unavailable/i.test(h.painted()), "wrong-story reply is rejected");
  assert.ok(!saw(h, magazineCopy.featureFact) && !saw(h, magazinePortfolio.beta.excerpt));
  assert.ok(!magazineRequests(h, "graphics").some(call => call.params.storyId === "restore"));
  noDashboardReads(h, transport);
});

test("cold magazine entry never refreshes on empty feed, denial, or transport failure, even with generation enabled", async t => {
  for (const [name, reply, notice] of [
    ["empty", { scope: magazineScope, manifest: null }, /no magazine|no (?:issue|edition).*yet/i],
    ["denied", magazineDenied, /denied|not available|unavailable/i],
    ["read failure", disconnected, /couldn.t read|failed|try again|retry/i],
  ]) {
    await t.test(name, async () => {
      const transport = magazineTransport(magazineBundle(), ({ operation }) =>
        operation === "magazine.manifest" ? reply : undefined);
      const h = await host(transport.respond, { project: null, initiallySelected: false });
      h.select(true);
      await h.until(() => magazineRequests(h, "manifest").length > 0 && notice.test(h.painted()), `${name} magazine notice`);
      await h.step(1_000);
      assert.equal(magazineRequests(h, "page").length, 0);
      noDashboardReads(h, transport);
    });
  }
});

test("the default Magazine reader opens the Dashboard archive and returns without starting generation", async () => {
  const bundle = magazineBundle();
  const archived = edition(69, magazineScope, "This briefing is available only in the Dashboard archive.");
  const transport = magazineTransport(bundle);
  const h = await host(request => {
    switch (request.operation) {
      case "dashboard.history":
        assert.deepEqual(request.params, {});
        return { scope: magazineScope, editions: [{ id: archived.id, publishedAt: archived.publishedAt }] };
      case "dashboard.edition":
        assert.deepEqual(request.params, { editionId: archived.id });
        return { scope: magazineScope, edition: archived };
      case "dashboard.wait":
        assert.deepEqual(request.params, { runId: firstRun.id });
        return { scope: magazineScope, status: "failed" };
      default:
        return transport.respond(request);
    }
  }, { project: null });
  const archive = /\bdashboard archive\b/i;
  const archiveChoice = /^Replay edition published\b/i;
  const refreshAction = /^Refresh$/i;
  const returnMagazine = /^(?:(?:back|return) to )?(?:wick )?magazine$/i;

  await h.until(() => saw(h, bundle.manifest.title), "the default Magazine cover");
  assert.deepEqual(h.calls.map(({ operation }) => operation), ["magazine.manifest", "magazine.page"]);
  assert.ok(!h.action(refreshAction), "the Magazine reading view does not offer a generation action");
  await h.until(() => h.action(archive), "a Dashboard archive action inside the Magazine reader");
  magazineKey(h, archive);
  await h.until(() => h.action(archiveChoice), "the archived briefing offered for selection");
  magazineKey(h, archiveChoice);
  const returnLive = /^Return to live$/i;
  await h.until(() => saw(h, archived.document.brief.text) && h.action(returnLive), "the exact Dashboard archive edition");
  assert.ok(!h.action(refreshAction), "reading an archived briefing does not offer generation");
  assert.equal(operation(h, "history").length, 1);
  assert.equal(operation(h, "edition").length, 1);

  magazineKey(h, returnLive);
  await h.until(() => saw(h, generateBrief.document.brief.text) && h.action(refreshAction),
    "the live Dashboard with manual Refresh available");
  assert.deepEqual(transport.runs, [], "opening the archive and returning to live only read saved content");
  assert.equal(operation(h, "wait").length, 0);
  magazineKey(h, refreshAction);
  await h.until(() => operation(h, "wait").length === 1 && h.action(refreshAction), "the explicitly requested update finishes");
  const [manual] = transport.runs;
  assert.equal(transport.runs.length, 1);
  assert.deepEqual(manual, { trigger: "manual", requestId: manual.requestId });
  assert.match(manual.requestId, uuidPattern);

  await h.until(() => h.action(returnMagazine), "a route back to Magazine within the reader");
  magazineKey(h, returnMagazine);
  await h.until(() => saw(h, bundle.manifest.title) && !saw(h, generateBrief.document.brief.text), "the Magazine cover again");
  assert.ok(!h.action(refreshAction));
  assert.equal(transport.runs.length, 1, "returning to Magazine does not start another run");
});

test("reopening the Dashboard archive from Magazine restores the previously selected older edition", async () => {
  const bundle = magazineBundle();
  const older = edition(70, magazineScope, "The older briefing the reader chose to keep open.");
  const newer = edition(71, magazineScope, "A newer archived briefing the reader did not select.");
  const transport = magazineTransport(bundle);
  const restored = gate();
  let olderReads = 0;
  const h = await host(request => {
    switch (request.operation) {
      case "dashboard.history":
        assert.deepEqual(request.params, {});
        return { scope: magazineScope, editions: [newer, older].map(({ id, publishedAt }) => ({ id, publishedAt })) };
      case "dashboard.edition": {
        const selected = [older, newer].find(({ id }) => id === request.params.editionId);
        assert.ok(selected, "request an edition listed in the archive");
        if (selected === older && ++olderReads > 1) return restored.reply;
        return { scope: magazineScope, edition: selected };
      }
      default:
        return transport.respond(request);
    }
  }, { project: null });
  const archive = /^Dashboard archive$/i;
  const returnMagazine = /^Return to Magazine$/i;
  const oldChoice = new RegExp(older.id);
  const newChoice = new RegExp(newer.id);

  await h.until(() => saw(h, bundle.manifest.title) && h.action(archive), "the default Magazine cover and archive action");
  magazineKey(h, archive);
  await h.until(() => h.action(oldChoice) && h.action(newChoice), "both archived editions");
  magazineKey(h, oldChoice);
  await h.until(() => saw(h, older.document.brief.text) && h.action(returnMagazine), "the older selected briefing");

  magazineKey(h, returnMagazine);
  await h.until(() => saw(h, bundle.manifest.title) && h.action(archive), "the Magazine cover again");
  assert.ok(!saw(h, older.document.brief.text));
  assert.equal(olderReads, 1);
  magazineKey(h, archive);
  await h.until(() => olderReads === 2, "the saved older edition requested again without making another archive selection");
  assert.ok(!saw(h, older.document.brief.text), "the saved edition waits for fresh authorization");
  restored.release({ scope: magazineScope, edition: older });
  await h.until(() => saw(h, older.document.brief.text) && h.action(returnMagazine), "the older briefing restored in Replay");
  assert.ok(!saw(h, newer.document.brief.text));
  assert.deepEqual(operation(h, "edition").map(({ params }) => params), [{ editionId: older.id }, { editionId: older.id }]);
  assert.equal(operation(h, "wait").length, 0);
  noDashboardReads(h, transport);
});

test("first default Magazine selection sweeps idle graphics even when the feed is empty", async t => {
  for (const hasIssue of [true, false]) {
    await t.test(hasIssue ? "published issue" : "empty feed", async () => {
      const bundle = magazineBundle();
      const manifest = gate();
      const transport = magazineTransport(bundle, ({ operation }) =>
        operation === "magazine.manifest" ? manifest.reply : undefined);
      const h = await host(transport.respond, { project: null, initiallySelected: false });
      await h.step();
      assert.deepEqual(h.sweeps, [], "an unselected reader does not sweep the cache");
      assert.deepEqual(h.calls, []);

      h.select(true);
      await h.until(() => magazineRequests(h, "manifest").length === 1, "the first default Magazine manifest read");
      await h.until(() => h.sweeps.length > 0, "idle graphics housekeeping without waiting for the manifest response");
      const sweep = { url: originalOrigin, operation: "dashboard.sweepGraphics", params: {} };
      assert.deepEqual(h.sweeps, [sweep], "startup must request an idle-only sweep, not deletion of active assets");

      manifest.release({ scope: bundle.manifest.scope, manifest: hasIssue ? bundle.manifest : null });
      const reading = () => hasIssue ? saw(h, bundle.manifest.title) : /no (?:wick )?magazine/i.test(h.painted());
      await h.until(reading, "the Magazine cover or empty-feed notice");
      h.resize(420);
      h.select(false);
      await h.step(300);
      h.select(true);
      await h.until(() => magazineRequests(h, "manifest").length === 2 && reading(), "the same feed on reselection");
      assert.deepEqual(h.sweeps, [sweep], "resize and reselection do not repeat the sweep");
      assert.equal(magazineRequests(h, "page").length, hasIssue ? 2 : 0);
      assert.equal(operation(h, "wait").length, 0);
      noDashboardReads(h, transport);
    });
  }
});

test("reselecting an already opened Dashboard tab resolves the magazine destination before open effects", async t => {
  for (const prior of ["already selected", "behind the shell"]) {
    await t.test(prior, async () => {
      const transport = magazineTransport(magazineBundle());
      const h = await host(transport.respond, { project: null, initiallySelected: false });
      h.declareDestination("dashboard");
      h.select(true);
      await h.until(() => saw(h, generateBrief.document.brief.text) && h.action(/^Refresh$/i),
        "explicit Dashboard selection reads the live page");
      assert.equal(transport.runs.length, 0, "selecting Dashboard does not generate");
      assert.equal(operation(h, "wait").length, 0);
      h.click(/^Refresh$/i);
      await h.until(() => transport.runs.length === 1 && operation(h, "wait").length === 1,
        "explicit Refresh admits one run before switching destinations");
      assert.equal(operation(h, "refresh").length, 1);
      assert.equal(operation(h, "refresh")[0].params.trigger, "manual");

      const baseline = h.calls.length;
      if (prior === "behind the shell") h.select(false);
      h.declareDestination("magazine");
      h.select(true);
      await enterStory(h, magazineCopy.feature);
      await h.until(() => saw(h, magazineCopy.featureFact), "switch straight from a previously open Dashboard into the magazine");
      assert.ok(!h.calls.slice(baseline).some(call => /dashboard\.(?:latest|refresh|wait)/.test(call.operation)));
      assert.equal(transport.runs.length, 1);
      assert.ok(!saw(h, generateBrief.document.brief.text));

      h.select(false);
      await h.step(300);
      h.select(true); // Native tab selection alone, with no new sidebar destination write.
      await h.until(() => saw(h, magazineCopy.featureFact), "native reselection restores the magazine rather than generating");
      assert.ok(!h.calls.slice(baseline).some(call => /dashboard\.(?:latest|refresh|wait)/.test(call.operation)));
      assert.equal(transport.runs.length, 1);
    });
  }
});

test("MAG-02 Replay survives a magazine visit and Return to live reads without generating", async () => {
  const archived = edition(68, magazineScope, "The selected archive is not the live briefing.");
  const transport = magazineTransport(magazineBundle());
  const h = await dashboardHost(request => {
    switch (request.operation) {
      case "dashboard.history": return {
        scope: magazineScope, editions: [{ id: archived.id, publishedAt: archived.publishedAt }],
      };
      case "dashboard.edition":
        assert.deepEqual(request.params, { editionId: archived.id });
        return { scope: magazineScope, edition: archived };
      case "dashboard.wait": return { scope: magazineScope, status: "failed" };
      default: return transport.respond(request);
    }
  }, { project: null });
  await h.until(() => saw(h, generateBrief.document.brief.text) && h.action(/^Refresh$/i),
    "the live Dashboard with an enabled Refresh action");
  assert.equal(transport.runs.length, 0, "opening Dashboard reads without generating");
  h.click(/^Refresh$/i);
  await h.until(() => transport.runs.length === 1 && h.action(/^Refresh$/i), "a manual update before Replay finishes");
  assert.equal(transport.runs[0].trigger, "manual");
  h.click(/^Replay edition$/i);
  const archiveChoice = /^Replay edition published\b/i;
  await h.until(() => h.action(archiveChoice), "the saved archive entry");
  h.click(archiveChoice);
  const returnLive = /^Return to live$/i;
  await h.until(() => saw(h, archived.document.brief.text) && h.action(returnLive), "the selected archive in Replay mode");

  const baseline = h.calls.length;
  h.declareDestination("magazine");
  h.select(true);
  await enterStory(h, magazineCopy.short);
  await h.until(() => saw(h, magazineCopy.shortFact), "magazine between Dashboard Replay visits");
  h.declareDestination("dashboard");
  h.select(true);
  await h.until(() => saw(h, archived.document.brief.text) && h.action(returnLive), "the same archive restored in Replay mode");
  await h.step(500);
  assert.ok(!saw(h, generateBrief.document.brief.text));
  assert.ok(!h.calls.slice(baseline).some(call => /dashboard\.(?:latest|refresh|wait)/.test(call.operation)),
    "reopening Replay does not take the live Dashboard path");
  assert.equal(transport.runs.length, 1, "there is no new run before Return to live");

  const beforeReturn = h.calls.length;
  h.click(returnLive);
  await h.until(() => saw(h, generateBrief.document.brief.text) && h.action(/^Refresh$/i),
    "Return to live reads and paints the current Dashboard page");
  await h.step(500);
  assert.deepEqual(h.calls.slice(beforeReturn).map(({ operation }) => operation), ["dashboard.latest"],
    "Return to live reauthorizes the page without refreshing or waiting on a generation run");
  assert.equal(transport.runs.length, 1, "returning to live did not start a new run");

  h.click(/^Refresh$/i);
  await h.until(() => transport.runs.length === 2 && h.action(/^Refresh$/i),
    "explicit Refresh after returning to live admits a new run and finishes the wait");
  assert.equal(operation(h, "refresh").at(-1).params.trigger, "manual");
  assert.notEqual(transport.runs[0].requestId, transport.runs[1].requestId);
  assert.ok(saw(h, generateBrief.document.brief.text));
});
