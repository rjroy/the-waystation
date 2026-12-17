// Run with: node --experimental-vm-modules --test herdr/tests/wick-magazine.test.mjs
// Description-level Herdr host: real mod, fake GPUI, time, layout and adapter.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import vm from "node:vm";
import {
  addMagazineIllustration, copy as magazineCopy, magazineAddress, magazineBundle, magazineReaderPage,
  magazineScope, portfolio as magazinePortfolio, privateSentinel, sealMagazinePage,
  unsupportedConnection,
} from "../../tests/herdr-wick-magazine-fixtures.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const layoutSource = JSON.parse(await readFile(resolve(root, "layouts/waystation.json"), "utf8"));
const epoch = Date.parse("2026-12-13T12:02:00Z");
const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const alpha = { project: "alpha", projects: ["alpha"] };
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
  project = "alpha", zoom = 1, initiallySelected = true,
  contentHeight = () => 2_400, separateObserverStorage = false, observerOnly = false,
} = {}) {
  const layout = structuredClone(layoutSource);
  const nodes = node => [node, ...(node.children ?? []).flatMap(nodes)];
  const routing = nodes(layout).find(node => node.id === "spaces").content.props;
  const spacer = nodes(layout).find(node => node.id === "work-bottom");
  const observerBlock = spacer && nodes(spacer).find(node =>
    node.type === "block" && node.content?.mod === "wick-dashboard" && node.content.props?.observer === true);
  const spaceId = "fixture-space", tabId = "fixture-magazine", paneId = "fixture-magazine-pane";
  const shellTabId = "fixture-shell";
  const props = { space: spaceId, tab: tabId, pane: paneId };
  const calls = [], sweeps = [], commands = [], failures = [], timers = new Set(), shared = new Map();
  const probeKey = `waystation.wick-magazine-probe.v1:${spaceId}`;
  const frames = { reader: 0, observer: 0 };
  let viewProps = props;
  let selected = !observerOnly && initiallySelected, rendering = false, tree, painted = "", now = epoch, focus;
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

  const api = {
    layout: () => layout, layoutOptions: () => ({}), props: () => viewProps,
    settings: () => ({ zoom }),
    window: () => ({ platform: "linux", active: true, visible: true }),
    placement: () => null,
    theme: () => new Proxy({}, { get: (_target, token) => String(token) }),
    machines: () => [{ name: null, layout: "ready" }],
    spaces: () => [{ id: spaceId, name: "Fixture space", active: true, machine: null, tabs: [
      { id: shellTabId, active: !selected, name: "Shell", panes: 1 },
      ...(observerOnly ? [] : [{ id: tabId, active: selected, name: "Wick Magazine", panes: 1 }]),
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
    appHome: () => "/fixture/magazine-profile",
    readTextFile: async () => null, // No saved URL override.
    writeTextFile: async () => assert.fail("the reader cannot write profile settings"),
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
        if (request.operation === "magazine.releaseGraphics") {
          const origin = { ...request, operation: "magazine.graphics" };
          assert.ok(calls.some(({ painted: _painted, ...issued }) => isDeepStrictEqual(issued, origin)),
            "graphics cleanup uses the originating graphics request's URL, selector and address");
        } else {
          assert.deepEqual(request, {
            url: current.url, ...(current.project === undefined ? {} : { project: current.project }),
            operation: request.operation, params: request.params,
          }, "reads use the live layout URL and selector, not the tab or terminal");
        }
        if (request.operation === "magazine.sweepGraphics") {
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
      frames.reader++;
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
    writeMagazineProbe: request => api.setShared(probeKey, request),
    readMagazineProbe: () => api.shared(probeKey),
    frames: () => ({ ...frames }),
    render: () => tree, painted: () => painted,
    select: value => { selected = value; frame(); },
    resize: (width, height = size.height) => { size = { width, height }; frame(); },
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

const saw = (h, prose) => h.painted().includes(prose);
const imagePaths = h => elements(h.render()).filter(node => node.kind === "image").map(node => node.input);
const assetPath = (number, extension = "svg") => `wick-assets/${number.toString(16).padStart(64, "0")}.${extension}`;
const magazineTab = { project: null };
const magazineContents = /\bcontents\b/i;
const inspectSource = /\b(?:inspect|show|view)\b.*\bsource/i;
const magazineDenied = { ok: false, error: { code: "edition_unavailable", message: "Fixture authorization denied" } };
const magazineRequests = (h, name) => h.calls.filter(call => call.operation === `magazine.${name}`);

function magazineTransport({ manifest, pages }, override = () => undefined) {
  return {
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
        default: assert.fail(`unexpected adapter operation ${operation}`);
      }
    },
  };
}

function assertOnlyMagazineRequests(h) {
  assert.deepEqual(h.calls.filter(call => !call.operation.startsWith("magazine.")), [],
    "native reading must not request Dashboard content or generation");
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
  assert.equal(h.frames().reader, 0);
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
      assertOnlyMagazineRequests(h);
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
  assertOnlyMagazineRequests(h);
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
  assertOnlyMagazineRequests(h);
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
  assertOnlyMagazineRequests(h);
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
      assertOnlyMagazineRequests(h);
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
  assertOnlyMagazineRequests(h);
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
    // The long article overflows; its loading placeholder fits in the
    // viewport and clamps a reused handle to zero.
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

test("MAG-04 a short loading layout after terminal switching cannot replace a saved magazine offset", async () => {
  const { h, saved, restored, matchesBookmark, longText } = await scrolledMagazine();
  h.select(false);
  await h.step(250);
  h.select(true);
  assert.ok(!saw(h, longText), "the old article is not painted while reverifying");
  await h.until(restored, "the authorized article at the original within-page position");
  assert.ok(matchesBookmark(saved()), "the saved bookmark survives switching tabs");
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
  assertOnlyMagazineRequests(h);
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
  assertOnlyMagazineRequests(h);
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

test("Wick Magazine rejects an invalid document even when the manifest and page digests agree", async () => {
  const bundle = magazineBundle();
  const story = bundle.pages[1];
  const unsupportedProse = "Uncited content must not appear in native reading.";
  story.document.children.push({ type: "text", role: "fact", text: unsupportedProse, refs: [] });
  bundle.manifest.stories[0].pages[0].digest = sealMagazinePage(story).digest;
  const h = await host(magazineTransport(bundle).respond, magazineTab);

  await enterStory(h, magazineCopy.short);
  await h.until(() => /couldn.t read|not available|invalid/i.test(h.painted()), "rejection of the sealed invalid story");
  assert.ok(!saw(h, unsupportedProse) && !saw(h, magazineCopy.shortFact));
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

test("Wick Magazine clears the open story and source on graphics denial, not connection failure", async t => {
  for (const [name, reply, revoked] of [
    ["edition denied", magazineDenied, true],
    ["connection dropped", disconnected, false],
  ]) {
    await t.test(name, async () => {
      const pending = gate();
      const transport = magazineTransport(magazineBundle(), ({ operation }) => {
        if (operation === "magazine.graphics") return pending.reply;
      });
      const h = await host(transport.respond, magazineTab);
      await enterStory(h, magazineCopy.short);
      await h.until(() => h.action(inspectSource) && magazineRequests(h, "graphics").length === 1,
        "the source control while figure authorization is pending");
      magazineKey(h, inspectSource);
      await h.until(() => saw(h, magazinePortfolio.alpha.excerpt), "the opened source");

      pending.release(reply);
      const notice = revoked ? /not available in this scope/i : /(?:image|graphic|figure).*unavailable/i;
      await h.until(() => notice.test(h.painted()), "the outcome of graphics authorization");
      assert.equal(saw(h, magazineCopy.shortFact), !revoked);
      assert.equal(saw(h, magazineCopy.shortAlt), !revoked);
      assert.equal(saw(h, magazinePortfolio.alpha.excerpt), !revoked);
      assert.equal(Boolean(h.action(inspectSource)), !revoked);
      assert.deepEqual(imagePaths(h), []);
    });
  }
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
  assert.deepEqual(h.commands, [], "missing graphics leave a native reading experience without opening a browser");
  assertOnlyMagazineRequests(h);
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
  assertOnlyMagazineRequests(h);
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
      assertOnlyMagazineRequests(h);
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
  assertOnlyMagazineRequests(h);
});

test("cold Magazine entry does not try Dashboard on an empty feed, denial, or transport failure", async t => {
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
      assertOnlyMagazineRequests(h);
    });
  }
});

test("the native Magazine offers no Dashboard archive or live briefing controls", async () => {
  const bundle = magazineBundle();
  const transport = magazineTransport(bundle);
  // If an old reader makes a Dashboard request, record and reject it without
  // hiding the controls this test checks.
  const h = await host(request => request.operation.startsWith("dashboard.") ? disconnected : transport.respond(request),
    magazineTab);
  const dashboardControls = /\bdashboard\b|\breplay edition\b|\breturn to live\b|^refresh$/i;
  function assertNoDashboardControls(surface) {
    const controls = elements(h.render()).filter(node => node.kind === "button" || node.attributes.has("on_click"));
    const labels = controls.flatMap(node => [text(node), node.attributes.get("accessibility_label") ?? ""]);
    assert.deepEqual(labels.filter(label => dashboardControls.test(label)), [], `${surface} exposes a Dashboard control`);
    assert.doesNotMatch(h.painted(), /\blive briefing\b|\bdashboard archive\b/i);
  }

  await h.until(() => saw(h, bundle.manifest.title), "the native Magazine cover");
  assertNoDashboardControls("Cover");
  await enterStory(h, magazineCopy.short);
  await h.until(() => saw(h, magazineCopy.shortFact), "the native story");
  assertNoDashboardControls("Story");
  magazineKey(h, magazineContents);
  await h.until(() => saw(h, bundle.manifest.title) && h.action(new RegExp(magazineCopy.short, "i")),
    "return to the native contents");
  assertNoDashboardControls("Contents");
  assertOnlyMagazineRequests(h);
  assert.deepEqual(h.commands, [], "reading the native Magazine never requires a browser or command launch");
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
      const sweep = { url: originalOrigin, operation: "magazine.sweepGraphics", params: {} };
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
      assertOnlyMagazineRequests(h);
    });
  }
});
