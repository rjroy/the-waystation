// Run with: node --experimental-vm-modules --test herdr/tests/wick-dashboard.test.mjs
// Description-level Herdr host: real mod, fake GPUI, time, layout and adapter.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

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

async function host(respond, { project = "alpha", zoom = 1, sidebarHidden = false } = {}) {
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
  const calls = [], commands = [], failures = [], timers = new Set(), shared = new Map();
  const frames = { dashboard: 0, observer: 0 };
  let viewProps = props;
  let selected = true, rendering = false, tree, painted = "", now = epoch, focus, uuid = 1_000;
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
    const entry = { due: now + delay, delay, fn, repeat };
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

  function scrollHandle() {
    let y = 0;
    return {
      offset: () => ({ x: 0, y }),
      viewport_size: () => ({ width: size.width / zoom, height: size.height / zoom }),
      content_size: () => ({ width: size.width / zoom, height: 2_400 }),
      scroll_to_item(index) { if (index === 0) y = 0; },
      scroll_to_bottom() { y = 2_400 - size.height / zoom; },
      userScroll(offset) { y = offset; },
    };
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
      { id: tabId, active: selected, name: "Wick Dashboard", panes: 1 },
    ] }],
    focused: () => ({
      space: spaceId, tab: selected ? tabId : shellTabId,
      pane: selected ? paneId : "fixture-shell-pane", terminal: selected ? null : "fixture-shell",
    }),
    panes: () => [
      { pane: paneId, mod: "wick-dashboard", tab: tabId, terminal: null, focused: selected },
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
        assert.deepEqual(request, {
          url: current.url, ...(current.project === undefined ? {} : { project: current.project }),
          operation: request.operation, params: request.params,
        }, "every request uses the live layout URL and selector, not its tab or terminal");
        calls.push({ ...request, painted });
        const result = await respond(request);
        if (result === disconnected) return { code: 1, stdout: "", stderr: "Fixture connection dropped" };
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
  };
  const storage = new Map();
  const randomUUID = () => id(++uuid);
  const context = vm.createContext({
    console, Date: class extends Date {
      constructor(...values) { super(...(values.length ? values : [now])); }
      static now() { return now; }
    },
    URL, crypto: { randomUUID },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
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
  const view = createView(props);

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
      const measure = node.attributes.get("on_size_change");
      if (!measure) return;
      const identity = node.attributes.get("id") ?? index;
      nextMeasurements.set(identity, size);
      if (measured.get(identity) !== size) task(() => measure(size, cx));
    });
    measured = nextMeasurements;
  }

  async function step(ms = 100) {
    now += ms;
    for (const entry of [...timers]) {
      if (!timers.has(entry) || entry.due > now) continue;
      if (entry.repeat) entry.due = now + entry.delay;
      else timers.delete(entry);
      task(entry.fn);
    }
    // Drain native exec/task continuations without awaiting intentionally stalled work.
    for (let turn = 0; turn < 24; turn++) await Promise.resolve();
    if (failures.length) throw failures[0];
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

  frame();
  return {
    calls, commands, step, until, action, click, scroll, configure,
    frames: () => ({ ...frames }),
    recurringTimers: () => [...timers].filter(timer => timer.repeat).length,
    render: () => tree, painted: () => painted,
    select: value => { selected = value; frame(); },
    resize: width => { size = { ...size, width }; frame(); },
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

test("Wick Dashboard paints the stored brief before refresh and keeps the page in place until View", async () => {
  const initial = gate(), admitted = gate(), updated = gate();
  let latestReads = 0, waits = 0;
  const h = await host(({ operation, params }) => {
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

  await h.until(() => saw(h, saved.document.brief.text) && operation(h, "refresh").length === 1,
    "the saved page while refresh admission is stalled");
  const [open] = operation(h, "refresh");
  assert.ok(open.painted.includes(saved.document.brief.text), "the saved text had already been rendered when refresh was sent");
  assert.deepEqual(open.params, { trigger: "open", requestId: open.params.requestId });
  assert.match(open.params.requestId, uuidPattern);
  h.scroll().userScroll(350);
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
  await h.until(() => saw(h, published.document.brief.text), "the reader-selected newer edition");
  assert.ok(!saw(h, saved.document.brief.text));
  assert.equal(h.scroll().offset().y, 0, "View starts the new page at the top");
  assert.equal(operation(h, "refresh").length, 1);
});

test("Wick Dashboard manual Refresh is a distinct request and preserves a good page when it fails", async () => {
  const stalled = gate();
  const h = await host(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest": return latest(alpha, saved);
      case "dashboard.refresh": return params.trigger === "open"
        ? refresh(alpha, "fresh", null, saved.id) : refresh(alpha, "started", nextRun, saved.id);
      case "dashboard.wait":
        assert.deepEqual(params, { runId: nextRun.id });
        return stalled.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  });
  await h.until(() => operation(h, "refresh").length === 1 && h.action(/^Refresh$/i), "a fresh saved edition with Refresh enabled");
  h.scroll().userScroll(275);
  h.click(/^Refresh$/i);
  await h.until(() => operation(h, "wait").length === 1, "the admitted manual run");
  const [open, manual] = operation(h, "refresh");
  assert.equal(open.params.trigger, "open");
  assert.deepEqual(manual.params, { trigger: "manual", requestId: manual.params.requestId });
  assert.match(manual.params.requestId, uuidPattern);
  assert.notEqual(manual.params.requestId, open.params.requestId);
  assert.ok(saw(h, saved.document.brief.text));
  stalled.release({ scope: alpha, status: "failed" });
  await h.until(() => /fail|couldn.t|unable/i.test(h.painted()) && h.action(/^Refresh$|^Retry$/i), "a retryable update failure");
  assert.ok(saw(h, saved.document.brief.text), "the last good edition remains readable");
  assert.equal(h.scroll().offset().y, 275);
  assert.equal(operation(h, "refresh").length, 2, "failure does not retry unprompted");
});

test("Wick Dashboard shows a retryable first failure rather than leaving a loading page", async () => {
  const stalled = gate();
  const h = await host(({ operation }) => {
    switch (operation) {
      case "dashboard.latest": return latest(alpha);
      case "dashboard.refresh": return refresh(alpha, "started", firstRun);
      case "dashboard.wait": return stalled.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  });
  await h.until(() => operation(h, "wait").length === 1 && /preparing|first briefing/i.test(h.painted()),
    "the first-briefing state while the run is pending");
  stalled.release({ scope: alpha, status: "failed" });
  await h.until(() => /fail|couldn.t|unable/i.test(h.painted()) && h.action(/^Refresh$|^Retry$/i),
    "the retryable first-edition failure");
  assert.doesNotMatch(h.painted(), /loading|preparing/i);
  assert.equal(operation(h, "refresh").length, 1);
});

test("Wick Dashboard explains an empty project inventory without waiting for a run", async () => {
  const h = await host(({ operation }) => {
    if (operation === "dashboard.latest") return latest(empty);
    if (operation === "dashboard.refresh") return refresh(empty, "empty");
    assert.fail(`no project can start ${operation}`);
  }, { project: null });
  await h.until(() => /no (registered )?projects|empty (project|portfolio)/i.test(h.painted()),
    "an honest explanation that the portfolio has no projects");
  await h.step(2_000);
  assert.equal(operation(h, "latest").length, 1);
  assert.ok(operation(h, "refresh").length <= 1);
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
      const h = await host(({ operation }) => {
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
  const h = await host(({ operation }) => {
    if (operation === "dashboard.latest") return latest(alpha, document);
    if (operation === "dashboard.refresh") return refresh(alpha, "fresh", null, document.id);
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
      const h = await host(({ operation, params }) => {
        switch (operation) {
          case "dashboard.latest":
            if (++reads === 1) return latest(alpha, old);
            if (reads === 2) return latest(alpha, queued);
            if (manualResult === disconnected) assert.deepEqual(params, { requestId: manualRequestId });
            return readResult;
          case "dashboard.refresh":
            if (params.trigger === "open") return refresh(alpha, "started", firstRun, old.id);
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
      assert.ok(saw(h, old.document.brief.text));
      assert.ok(saw(h, "Former Orchard"));
      h.scroll().userScroll(315);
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
      assert.equal(operation(h, "refresh").length, 2);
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
      const h = await host(({ operation, params }) => {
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
            assert.equal(params.trigger, "open");
            requestId = params.requestId;
            return refresh(alpha, status, firstRun, hint);
          case "dashboard.wait":
            assert.deepEqual(params, { runId: firstRun.id });
            return wait.reply;
          default: assert.fail(`unexpected ${operation}`);
        }
      });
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
  const h = await host(({ operation, project }) => {
    if (project === undefined) {
      if (operation === "dashboard.latest") return portfolioRead.reply;
      if (operation === "dashboard.refresh") return refresh(portfolio, "fresh", null, otherScope.id);
    } else {
      if (operation === "dashboard.latest") return latest(alpha, saved);
      if (operation === "dashboard.refresh") return refresh(alpha, "started", firstRun, saved.id);
      if (operation === "dashboard.wait") return obsolete.reply;
    }
    assert.fail(`unexpected ${operation} for ${project ?? "the portfolio"}`);
  });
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
  const h = await host(({ operation }) => {
    switch (operation) {
      case "dashboard.latest": return latest(alpha, saved);
      case "dashboard.refresh": return refresh(alpha, "started", firstRun, saved.id);
      case "dashboard.wait": return waiting.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  });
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
  const h = await host(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest":
        assert.deepEqual(params, {});
        return ++reads === 1 ? latest(alpha, saved) : reselect.reply;
      case "dashboard.refresh":
        assert.equal(params.trigger, "open");
        return ++refreshes === 1 ? refresh(alpha, "started", firstRun, saved.id) : refresh(alpha, "fresh", null, current.id);
      case "dashboard.wait":
        assert.deepEqual(params, { runId: firstRun.id });
        return obsoleteWait.reply;
      default: assert.fail(`unexpected ${operation}`);
    }
  }, { sidebarHidden: true });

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
});

test("Wick Dashboard can retry verification after a transport failure even if updates were previously disabled", async () => {
  let reads = 0;
  const h = await host(({ operation, params }) => {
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
  const h = await host(({ operation, params }) => {
    switch (operation) {
      case "dashboard.latest": return latest(alpha, saved);
      case "dashboard.refresh": return refresh(alpha, "fresh", null, saved.id);
      case "dashboard.history":
        assert.deepEqual(params, {});
        return { scope: alpha, editions: [alternate, archived].map(({ id, publishedAt }) => ({ id, publishedAt })) };
      case "dashboard.edition":
        assert.deepEqual(params, { editionId: archived.id });
        return { scope: alpha, edition: archived };
      default: assert.fail(`unexpected ${operation}`);
    }
  });
  await h.until(() => operation(h, "refresh").length === 1 && h.action(/replay edition/i), "the Replay edition control");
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
  const h = await host(({ operation, params }) => {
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
  const h = await host(({ operation }) => {
    if (operation === "dashboard.latest") return latest(alpha, chart);
    if (operation === "dashboard.refresh") return refresh(alpha, "fresh", null, chart.id);
    assert.fail(`chart interaction may not call ${operation}`);
  });
  await h.until(() => saw(h, zeroLabel) && operation(h, "refresh").length === 1, "the saved chart at wide width");
  const requestCount = h.calls.length;
  h.scroll().userScroll(320);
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
    const h = await host(({ operation }) => {
      if (operation === "dashboard.latest") return latest(alpha, story);
      if (operation === "dashboard.refresh") return refresh(alpha, "fresh", null, story.id);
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
