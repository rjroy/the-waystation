import { createHash, randomUUID } from "crypto";
import { View, div } from "gpui-kit";
import { Button, Input, InputState, ScrollHandle, h_flex, v_flex } from "gpui-base";
import { appHome, checking, exec, layout, panes, props, readTextFile, settings, setShared, shared, spaces, theme, window } from "herdr";

const MOD = "wick-dashboard";
const TITLE = "Wick Dashboard";
const WAIT_INTERVAL = 250;
const DOCUMENT_BUDGET = 64 * 1024;
const EMPTY_SCOPE = "No registered projects in this scope.";
const LOADING = "Loading briefing…";
const FAILED = "Couldn’t read the briefing.";
const UNCONFIRMED = "Update unconfirmed.";
// Match the Creations preference wire format. Herdr does not permit importing
// code from another mod, and the Dashboard can be the first view to start.
const SERVICE_PREFERENCE = "waystation.local-service.v1";
let profileLoad;
let profileLoaded = false;

function decodeServicePreference(raw) {
  if (raw == null) return null;
  if (typeof raw !== "string" || raw.length > 512) return false;
  try {
    const [url, revision] = JSON.parse(raw);
    if (httpsOrigin(url) && (revision === null || (typeof revision === "string" && /^[0-9a-f-]{36}$/.test(revision))) &&
        JSON.stringify([url, revision]) === raw) return { url, revision };
  } catch {}
  return false;
}

async function loadProfilePreference() {
  const previous = shared(SERVICE_PREFERENCE) ?? null;
  let next = false;
  try {
    const path = `${appHome().replace(/[\\/]+$/, "")}/waystation-local-service.json`;
    const raw = await readTextFile(path, { on: null });
    if (decodeServicePreference(raw) !== false) next = raw;
  } catch {
    console.warn("[Wick Dashboard] Could not read the local service URL preference.");
  }
  if (previous === (shared(SERVICE_PREFERENCE) ?? null) && previous !== next) setShared(SERVICE_PREFERENCE, next);
  profileLoaded = true;
}

const uuid = value => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/.test(value);
const stamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const utc = value => new Date(value).toISOString();
const clockLabel = value => utc(value).split(".")[0].replace("T", " ") + " UTC";
const scopeFailure = error => ["unregistered", "scope_unverified", "verification_failed"].includes(error?.code);
const serviceKey = service => createHash("sha256")
  .update(JSON.stringify([service.command, service.args, service.url, service.project ?? null])).digest("hex");
const projectSlug = value => typeof value === "string" && /^[a-z0-9]+(?![\s\S])/.test(value) && value !== "global";
const issueId = value => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*(?![\s\S])/.test(value);

function dateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && utc(time).slice(0, 10) === value;
}

function check(value) {
  if (!value) throw new Error("Invalid dashboard reply");
}

// As in the Creations client, only the Spaces block can configure the local
// adapter. Herdr confines module imports to the mod's application directory.
function layoutService() {
  if (!profileLoaded) return null;
  const platform = window()?.platform;
  if (platform !== "linux" && platform !== "windows") return null;
  const pending = [layout()];
  while (pending.length) {
    const node = pending.pop();
    if (node?.id !== "spaces") {
      for (const child of node?.children ?? []) pending.push(child);
      continue;
    }
    const { content } = node;
    const service = content?.props?.waystationService;
    if (content?.mod !== "waystation-creations" || content.props?.part !== "spaces" || !object(service)) return null;
    const { command, args, project } = service;
    const preference = decodeServicePreference(shared(SERVICE_PREFERENCE));
    if (preference === false) return null;
    const url = preference?.url ?? service.url;
    const arg = value => typeof value === "string" && !value.includes("\0");
    if (!arg(command) || !command.trim() || !Array.isArray(args) || !args.every(arg) ||
        (project !== undefined && !projectSlug(project)) || !httpsOrigin(url, !preference)) return null;
    return { command, args: [...args], url, project, revision: preference?.revision ?? undefined };
  }
  return null;
}

// RFC 3492 decoding for a DNS-length A-label. Some URL runtimes pass invalid
// ASCII A-labels through unchanged; validate IDNA by round-tripping Unicode.
// Keep this in sync with Creations (Herdr isolates mod imports).
function decodeALabel(label) {
  const encoded = label.slice(4);
  const delimiter = encoded.lastIndexOf("-");
  const points = Array.from(encoded.slice(0, Math.max(0, delimiter)), char => char.charCodeAt(0));
  let index = 0, code = 128, bias = 72;
  for (let pos = delimiter + 1; pos < encoded.length;) {
    const prior = index;
    let weight = 1;
    for (let k = 36;; k += 36) {
      const char = encoded.charCodeAt(pos++);
      const digit = char >= 97 && char <= 122 ? char - 97 : char >= 48 && char <= 57 ? char - 22 : -1;
      if (digit < 0) return null;
      index += digit * weight;
      if (!Number.isSafeInteger(index)) return null;
      const threshold = Math.max(1, Math.min(26, k - bias));
      if (digit < threshold) break;
      weight *= 36 - threshold;
      if (!Number.isSafeInteger(weight)) return null;
    }
    const length = points.length + 1;
    code += Math.floor(index / length);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
    let delta = Math.floor((index - prior) / (prior === 0 ? 700 : 2));
    delta += Math.floor(delta / length);
    let offset = 0;
    while (delta > 455) { delta = Math.floor(delta / 35); offset += 36; }
    bias = offset + Math.floor(36 * delta / (delta + 38));
    index %= length;
    points.splice(index++, 0, code);
  }
  return points.length ? String.fromCodePoint(...points) : null;
}

function httpsOrigin(value, allowEmptyPort = false) {
  if (typeof value !== "string") return null;
  const match = /^https:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d*))?\/?(?![\s\S])/i.exec(value);
  if (!match || (match[2] === "" && !allowEmptyPort) || (match[2] && +match[2] === 0)) return null;
  try {
    const { hostname, origin } = new URL(value);
    const host = match[1].toLowerCase();
    if (host.startsWith("[")) return hostname.startsWith("[") ? origin : null;
    const labels = host.split(".");
    if (host !== hostname || host.length > 253 ||
        !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    if (labels.some(label => label.startsWith("xn--"))) {
      const unicode = labels.map(label => label.startsWith("xn--") ? decodeALabel(label) : label);
      if (unicode.includes(null) || new URL(`https://${unicode.join(".")}`).hostname !== host) return null;
    }
    return origin;
  } catch {
    return null;
  }
}

function sameService(a, b) {
  return a === b || Boolean(a && b && a.command === b.command && a.url === b.url && a.project === b.project &&
    a.revision === b.revision && a.args.length === b.args.length && a.args.every((arg, i) => arg === b.args[i]));
}

function validScope(scope, pinned) {
  return Array.isArray(scope?.projects) && scope.projects.every(projectSlug) &&
    new Set(scope.projects).size === scope.projects.length &&
    (pinned ? projectSlug(scope.project) && scope.projects.length === 1 && scope.projects[0] === scope.project :
      scope.project === null);
}

function sameScope(a, b) {
  if (!a || !b || a.project !== b.project || a.projects.length !== b.projects.length) return false;
  const members = new Set(a.projects);
  return b.projects.every(project => members.has(project));
}

const runInfo = run => uuid(run?.id) && stamp(run.deadline);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, ...keys) => object(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const nonempty = value => typeof value === "string" && Boolean(value.trim());
// Mirror the model-writable text rules in src/dashboard-document.mjs.
const unsafeCharacters = /[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const markup = /[<>`]|\]\s*\(|\*\*|^\s*#\s/u;
const link = /\/\/|\b(?:javascript|mailto|file|data):\S|\bwww\./iu;
const command = /\$\(|^\s*\$\s|(?:^|[;|&]\s*|\brun\s+)(?:sudo|bash|sh|curl|wget|rm|exec|powershell)\s/iu;
const plain = value => nonempty(value) && !unsafeCharacters.test(value) &&
  !markup.test(value) && !link.test(value) && !command.test(value.trim());

function fitsUtf8(text, limit) {
  if (text.length > limit) return false;
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > limit) return false;
  }
  return true;
}

const withinBudget = value => fitsUtf8(JSON.stringify(value), DOCUMENT_BUDGET);

// Herdr cannot import the shared Node validator from outside this mod.
const sourceTools = new Set([
  "wick_dashboard_tree", "wick_dashboard_read", "wick_dashboard_search", "wick_dashboard_git_status",
  "wick_dashboard_git_diff", "wick_dashboard_git_log", "wick_dashboard_issue", "wick_dashboard_observations",
  "wick_dashboard_knowledge", "wick_dashboard_prior_edition",
]);
const sourceRef = value => /^(?:source-|retrieved-source-)[A-Za-z0-9_-]{0,95}[A-Za-z0-9](?![\s\S])/.test(value);
const sourceField = (value, limit) => typeof value === "string" && fitsUtf8(value, limit) && !unsafeCharacters.test(value);
const sourcePath = value => sourceField(value, 512) && !/[\\:%<>`]|^~/u.test(value) &&
  value.split("/").every(part => part.trim() && part !== "." && part !== "..");

function editionSources(evidence, members, projects, issues) {
  const sources = new Map();
  if (!Object.hasOwn(evidence, "sources")) return sources;
  check(object(evidence.sources));
  for (const [ref, record] of Object.entries(evidence.sources)) {
    check(sourceRef(ref) && !projects.has(ref) && !issues.has(ref) && object(record));
    const hasProject = Object.hasOwn(record, "project");
    const hasPath = Object.hasOwn(record, "path");
    check(exact(record, "tool", "excerpt", ...(hasProject ? ["project"] : []), ...(hasPath ? ["path"] : [])) &&
      sourceTools.has(record.tool) && sourceField(record.excerpt, 4096) &&
      (hasProject ? members.has(record.project) : record.tool === "wick_dashboard_prior_edition") &&
      (!hasPath || sourcePath(record.path)));
    sources.set(ref, record);
  }
  return sources;
}

// The adapter verifies scope and aliases against the service. Recheck the
// bounded, renderer-facing language before exposing any text or chart.
function validateEdition(edition, scope, replay = false) {
  check(uuid(edition?.id) && stamp(edition.capturedAt) && stamp(edition.publishedAt) &&
    edition.publishedAt >= edition.capturedAt && validScope(edition.scope, scope.project !== null) &&
    (replay || sameScope(edition.scope, scope)) &&
    (!Object.hasOwn(edition, "rendererVersion") || edition.rendererVersion === 1));
  const { document, evidence } = edition;
  check(Array.isArray(evidence?.projects) && Array.isArray(evidence.issues) &&
    Array.isArray(evidence.series) && withinBudget(evidence));
  const members = new Set(edition.scope.projects);
  const projects = new Map(), issues = new Map(), series = new Map();
  for (const record of evidence.projects) {
    check(members.has(record?.project) && !projects.has(record.project) &&
      (record.name === undefined || nonempty(record.name)));
    projects.set(record.project, record);
  }
  for (const record of evidence.issues) {
    check(issueId(record?.id) && members.has(record.project) && !issues.has(record.id) &&
      (record.name === undefined || nonempty(record.name)) &&
      (record.blocked_by === undefined || Array.isArray(record.blocked_by)));
    issues.set(record.id, record);
  }
  for (const record of issues.values()) check(record.blocked_by?.every(id => issues.has(id)) ?? true);
  for (const record of evidence.series) {
    check(nonempty(record?.id) && nonempty(record.unit) && !series.has(record.id) &&
      Array.isArray(record.values) && record.values.every(point =>
        exact(point, "label", "value") && nonempty(point.label) && Number.isFinite(point.value)));
    series.set(record.id, record);
  }
  const sources = editionSources(evidence, members, projects, issues);
  const refs = values => Array.isArray(values) && values.every(ref => projects.has(ref) || issues.has(ref) || sources.has(ref));
  check(exact(document, "version", "brief", "blocks") && document.version === 1 &&
    Array.isArray(document.blocks) && withinBudget(document) &&
    exact(document.brief, "text", "refs") && plain(document.brief.text) && refs(document.brief.refs));
  let count = 0;
  function block(item, nested) {
    check(++count <= 32);
    switch (item?.type) {
      case "heading":
        check(exact(item, "type", "text") && plain(item.text));
        break;
      case "text":
      case "question":
      case "comparison":
        check(exact(item, "type", "text", "refs") && plain(item.text) && refs(item.refs));
        break;
      case "bars":
      case "metrics":
        check(exact(item, "type", "series", "title") && series.has(item.series) && plain(item.title));
        break;
      case "dependencies":
        check(exact(item, "type", "title", "refs") && plain(item.title) && Array.isArray(item.refs) &&
          item.refs.length > 0 && item.refs.every(id => issues.has(id)));
        break;
      case "columns":
        check(!nested && exact(item, "type", "left", "right"));
        for (const column of [item.left, item.right]) {
          check(Array.isArray(column) && column.length > 0);
          for (const child of column) block(child, true);
        }
        break;
      default:
        check(false);
    }
  }
  for (const item of document.blocks) block(item, false);
  return { ...edition, projects, issues, series, sources };
}

function latestResult(reply, requestId) {
  check(reply.edition === null || object(reply.edition));
  check(reply.run === null || runInfo(reply.run));
  check(reply.available === undefined || typeof reply.available === "boolean");
  if (reply.outcome !== null) {
    check(uuid(requestId));
    validateOutcome(reply.outcome, true);
  }
  return { ...reply, edition: reply.edition === null ? null : validateEdition(reply.edition, reply.scope) };
}

function validateOutcome(reply, recovery = false) {
  switch (reply?.status) {
    case "pending": check(!recovery || runInfo(reply.run)); break;
    case "published": check(uuid(reply.editionId)); break;
    case "unknown": case "failed": case "stale": break;
    default: check(false);
  }
}

function validateRefresh(reply) {
  check(reply.latestEditionId === null || uuid(reply.latestEditionId));
  check(reply.retryAt === undefined || (["deferred", "busy"].includes(reply.status) && stamp(reply.retryAt)));
  if (["started", "joined"].includes(reply.status)) check(runInfo(reply.run));
  else {
    check(reply.run === null && ["fresh", "empty", "busy", "deferred"].includes(reply.status));
    if (reply.status === "empty") check(!reply.scope.projects.length && reply.latestEditionId === null);
  }
  return reply;
}

const copy = (value, size = 15, color) => div().min_w(0).whitespace_normal().text_size(size)
  .when(Boolean(color), el => el.text_color(color)).child(value);
const heading = (value, level = 2) =>
  copy(value, level === 1 ? 20 : 17).role("heading").aria_level(level).font_semibold();

function button(t, id, label, click, { disabled = false, primary = false } = {}) {
  return Button.new(id).flex().flex_none().min_w(0).h(26).px(7).items_center().rounded(4)
    .text_size(13).font_semibold().text_color(disabled ? t.muted : primary ? t.accent : t.foreground)
    .border(1).border_color("#00000000").hover(s => s.bg(t.hover)).focus(s => s.border_color(t.accent))
    .disabled(disabled).tab_stop(!disabled).accessibility_label(label).child(label)
    .on_click((_event, cx) => { if (!disabled) click(cx); });
}

function sources(t, edition, refs) {
  const labels = [...new Set(refs)].map(id => {
    const record = edition.sources.get(id);
    if (!record) return projectLabel(edition, id);
    const label = record.path ?? record.tool.slice("wick_dashboard_".length).replaceAll("_", " ");
    return record.project === undefined ? label : `${projectLabel(edition, record.project)}: ${label}`;
  });
  return copy(`Sources: ${labels.join(" · ")}`, 12, t.muted);
}

const literal = value => value.replace(/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ");
function projectLabel(edition, slug) {
  const name = edition?.projects.get(slug)?.name;
  return name && name !== slug ? `${literal(name)} (${slug})` : slug;
}

function chart(t, series, wide, id, title, inspection) {
  const block = v_flex().min_w(0).gap(4).child(heading(title));
  if (!series.values.length) return block.child(copy("No data", 13, t.muted));
  const max = series.values.reduce((max, point) => Math.max(max, Math.abs(point.value)), 0);
  const signed = series.values.some(point => point.value < 0);
  for (const [i, { label, value }] of series.values.entries()) {
    const name = literal(label);
    const display = `${value} ${literal(series.unit)}`;
    const row = v_flex().min_w(0).gap(2).child(copy(name, 13)).child(copy(display, 13, t.muted));
    if (wide) {
      const key = `${id}-${i}`;
      const measure = () => div().h_full().w(`${Math.abs(value) / max * 100}%`).bg(t.accent);
      const track = h_flex().w_full().h(5).bg(t.border);
      if (signed) {
        track.child(h_flex().flex_1().h_full().justify_end().when(value < 0, el => el.child(measure())))
          .child(div().w(1).h_full().bg(t.muted))
          .child(h_flex().flex_1().h_full().when(value > 0, el => el.child(measure())));
      } else if (value > 0) track.child(measure());
      row.child(track);
      // A focusable native row exposes the same value as the text equivalent.
      block.child(Button.new(`wick-bar-${key}`).flex().flex_col().w_full().items_start()
        .p(3).border(1).border_color("#00000000").focus(s => s.border_color(t.accent))
        .accessibility_label(`${name}: ${display}`).tab_stop(true).selected(inspection.key === key)
        .when(inspection.key === key, el => el.bg(t.selected))
        .on_click((_event, cx) => inspection.select(key, cx)).child(row.w_full()));
    } else block.child(row);
  }
  return block;
}

function renderBlock(t, edition, item, id, width, inspection) {
  switch (item.type) {
    case "heading": return heading(item.text);
    case "bars": return chart(t, edition.series.get(item.series), width >= 330, id, item.title, inspection);
    case "metrics": return chart(t, edition.series.get(item.series), false, id, item.title, inspection);
    case "dependencies":
      return v_flex().min_w(0).gap(4).child(heading(item.title)).children(item.refs.map(ref => {
        const issue = edition.issues.get(ref);
        const blockers = issue.blocked_by ?? [];
        return v_flex().min_w(0).child(copy(issue.name ? `${ref}: ${literal(issue.name)}` : ref))
          .child(copy(blockers.length ? `Blocked by ${blockers.join(", ")}` :
            "No blocker included in this snapshot.", 13, t.muted));
      }));
    case "columns": {
      const wide = width >= 680;
      const group = wide ? h_flex().items_start() : v_flex();
      const columnWidth = wide ? (width - 22) / 2 : width;
      return group.min_w(0).gap(wide ? 22 : 12).children([item.left, item.right].map((column, side) =>
        v_flex().min_w(0).gap(12).when(wide, el => el.flex_1())
          .children(column.map((child, i) =>
            renderBlock(t, edition, child, `${id}-${side}-${i}`, columnWidth, inspection)))));
    }
    default:
      return v_flex().min_w(0).gap(3)
        .when(item.type === "question", el => el.border_l(2).border_color(t.accent).pl(10)
          .child(copy("What if?", 13, t.accent).font_semibold()))
        .when(item.type === "comparison", el => el.child(copy("Comparison", 13, t.muted).font_semibold()))
        .child(copy(item.text).line_height("21px"))
        .when(item.refs.length > 0, el => el.child(sources(t, edition, item.refs)));
  }
}

// Layout and pane copies share this module, but never a service client or
// edition. Each observer compares its own window's previous selection.
const dashboardCopies = new Map();

function sampleSelection() {
  const tab = spaces().find(space => space.active)?.tabs.find(tab => tab.active);
  const zoomed = tab?.zoomed ? panes().find(pane => pane.tab === tab.id && pane.zoomed)?.pane ?? "" : null;
  return { tab: tab?.id ?? null, zoomed };
}

function shows(selection, view) {
  return Boolean(selection && view.tab && selection.tab === view.tab &&
    (selection.zoomed === null || selection.zoomed === view.identity));
}

export default class WickDashboard extends View {
  init(_props, cx) {
    this.observer = props()?.observer === true;
    if (this.observer) return;
    this.mode = "live";
    this.service = null;
    this.generation = 0;
    this.scroll = ScrollHandle.new();
    this.scrollFocus = cx.focus_handle();
    this.identity = props()?.pane ?? null;
    if (!checking() && !profileLoaded) cx.spawn(async cx => {
      await (profileLoad ??= loadProfilePreference());
      if (!this.closed) {
        this.queueVisit(cx);
        cx.notify();
      }
    });
  }

  observe(selection) {
    const previous = this.observed;
    this.observed = selection;
    if (!previous || (previous.tab === selection.tab && previous.zoomed === selection.zoomed)) return;
    for (const view of dashboardCopies.get(previous.tab) ?? []) {
      if (shows(previous, view) && !shows(selection, view)) view.generation++;
    }
  }

  bindTab(selection) {
    if (this.tab || !selection.tab) return;
    const candidates = panes().filter(pane => pane.tab === selection.tab && pane.mod === MOD);
    const pane = this.identity ? candidates.find(pane => pane.pane === this.identity) :
      candidates.find(pane => pane.focused) ?? (candidates.length === 1 ? candidates[0] : null);
    if (!pane) return;
    this.tab = selection.tab;
    this.identity = pane.pane;
    this.replayKey = JSON.stringify([MOD, this.tab, pane.pane, "replay"]);
    if (!dashboardCopies.has(this.tab)) dashboardCopies.set(this.tab, new Set());
    dashboardCopies.get(this.tab).add(this);
  }

  selected(selection = sampleSelection()) {
    const visible = shows(selection, this);
    if (!visible && this.wasSelected) this.generation++;
    this.wasSelected = visible;
    return visible;
  }

  current(job) {
    if (this.closed || job == null || this.job !== job) return false;
    if (!this.selected() || job.generation !== this.generation) {
      this.leaveSelection();
      return false;
    }
    if (!sameService(job.service, layoutService())) {
      this.leaveSelection();
      this.clearEdition();
      return false;
    }
    if (window()?.visible === false) {
      this.pauseWindow();
      return false;
    }
    return true;
  }

  start(cx, task) {
    const job = { service: this.service, generation: this.generation };
    this.job = job;
    cx.spawn(async cx => {
      try { await task(job, cx); }
      catch (error) {
        if (!this.current(job)) return;
        if (this.mode === "replay") this.replay.error = "Couldn’t read this archive selection.";
        else {
          if (scopeFailure(error)) this.clearEdition();
          this.status = FAILED;
        }
        console.warn(`[Wick Dashboard] ${job.operation ?? "request"} failed`, job.requestId ?? "");
      } finally {
        job.deadline?.cancel();
        if (this.current(job)) {
          this.job = null;
          this.verifying = false;
          cx.notify();
        }
      }
    });
  }

  async ask(job, operation, params, timeout = 10_000) {
    check(this.current(job));
    job.operation = operation;
    const { command, args, url, project } = job.service;
    const request = { url, ...(project === undefined ? {} : { project }), operation: `dashboard.${operation}`, params };
    const output = await exec(command, [...args, JSON.stringify(request)], { on: null, timeout });
    check(this.current(job) && typeof output?.stdout === "string" && output.stdout.length <= 1028 * 1024);
    const envelope = JSON.parse(output.stdout);
    if (envelope?.ok === false && typeof envelope.error?.code === "string") {
      throw Object.assign(new Error("Dashboard request rejected"), { code: envelope.error.code });
    }
    check(output.code === 0 && envelope?.ok === true);
    const reply = envelope.result;
    check(validScope(reply?.scope, job.service.project !== undefined));
    return reply;
  }

  clearEdition() {
    this.scope = null;
    this.clearPage();
  }

  clearPage() {
    if (this.edition) this.scrollTop();
    this.edition = this.newEdition = null;
  }

  scrollTop() {
    this.inspected = null;
    this.scrollTarget = 0;
    this.scroll.scroll_to_item(0);
  }

  cancelJob() {
    this.job?.deadline?.cancel();
    this.job = null;
    this.paintTicket = null;
    this.paintSeen = null;
    this.verifying = false;
  }

  leaveSelection() {
    this.seenSelection = false;
    this.resume = null;
    this.cancelJob();
  }

  pauseWindow() {
    if (!this.job) return;
    this.resume = { requestId: this.job.requestId, run: this.job.run, verifying: this.verifying };
    this.cancelJob();
  }

  queueVisit(cx) {
    if (this.visitTimer) return;
    // Defer effects until after the frame that describes the saved page.
    this.visitTimer = cx.timer.after(1, cx => {
      this.visitTimer = null;
      this.visit(cx);
    });
  }

  visit(cx) {
    if (this.closed || !this.tab) return;
    if (!this.selected()) {
      if (this.seenSelection) this.leaveSelection();
      return;
    }
    if (this.seenGeneration !== this.generation) this.leaveSelection();
    const service = layoutService();
    if (!sameService(this.service, service)) {
      this.generation++;
      this.service = service;
      this.leaveSelection();
      this.clearEdition();
      this.available = undefined;
      this.retryVerification = false;
      this.status = null;
      if (this.mode === "replay") {
        this.replay = {};
        this.input?.set_value("");
        if (service) this.saveReplay();
      }
      cx.notify();
    }
    if (!service) return;
    if (window()?.visible === false) {
      this.pauseWindow();
      return;
    }
    if (!this.seenSelection) {
      this.seenSelection = true;
      this.seenGeneration = this.generation;
      if (!this.restored) {
        this.restored = true;
        if (this.restoreReplay(cx)) return;
      }
      if (this.mode === "live") {
        this.read(cx, "open", true);
        return;
      }
    }
    if (this.resume) {
      const resume = this.resume;
      this.resume = null;
      if (this.mode === "live" && resume.verifying) this.read(cx, null, true);
      else if (this.mode === "live") this.start(cx, (job, cx) => this.reconcile(job, cx, resume));
      else cx.notify();
      return;
    }
    if (this.paintTicket?.generation === this.generation && this.paintSeen === this.paintTicket) {
      const { trigger, run } = this.paintTicket;
      this.paintTicket = this.paintSeen = null;
      if (run?.deadline > Date.now()) this.start(cx, (job, cx) => this.wait(job, cx, run));
      else if (run) {
        this.status = "Briefing update timed out.";
        cx.notify();
      } else this.updateEdition(cx, trigger);
    }
  }

  adopt(reply, replace) {
    if (!sameScope(this.scope, reply.scope)) this.clearEdition();
    this.scope = reply.scope;
    this.available = reply.available;
    if (reply.edition === null) {
      this.clearPage();
    } else if (replace) {
      if (this.edition?.id !== reply.edition.id) this.scrollTop();
      this.edition = reply.edition;
      this.newEdition = null;
    } else if (reply.edition.id !== this.edition?.id) {
      if (this.edition) this.newEdition = reply.edition;
      else this.edition = reply.edition;
    }
  }

  read(cx, trigger, verify) {
    this.status = LOADING;
    this.verifying = verify;
    this.start(cx, async job => {
      try {
        const reply = latestResult(await this.ask(job, "latest", {}));
        if (!this.current(job)) return;
        this.adopt(reply, verify);
        this.retryVerification = false;
        if (!reply.scope.projects.length) this.status = EMPTY_SCOPE;
        else if (reply.available === false && !reply.run) this.status = "Briefing updates are disabled.";
        else {
          this.status = null;
          if (trigger || reply.run) this.paintTicket = { trigger, run: reply.run, generation: job.generation };
        }
      } catch (error) {
        if (verify && this.current(job)) {
          this.clearEdition();
          this.available = undefined;
          this.retryVerification = true;
        }
        throw error;
      }
    });
    cx.notify();
  }

  updateEdition(cx, trigger) {
    this.status = "Checking for an update…";
    this.start(cx, async (job, cx) => {
      job.requestId = randomUUID();
      let reply;
      try {
        reply = validateRefresh(await this.ask(job, "refresh", { trigger, requestId: job.requestId }));
      } catch (error) {
        if (!this.current(job)) return;
        if (scopeFailure(error)) throw error;
        return this.reconcile(job, cx);
      }
      if (!this.current(job) || !this.keepScope(reply.scope)) return;
      if (reply.run) this.trackRun(job, cx, reply.run);
      if (reply.latestEditionId === null) this.clearPage();
      else if (reply.latestEditionId !== this.edition?.id &&
          reply.latestEditionId !== this.newEdition?.id) {
        try {
          await this.publication(job, reply.latestEditionId);
        } catch (error) {
          // The edition hint is a separate read, not the refresh acknowledgment.
          if (!this.current(job)) return;
          if (!job.run || scopeFailure(error)) throw error;
          console.warn("[Wick Dashboard] edition hint could not be read", job.requestId, job.run.id);
        }
        if (!this.current(job) || !sameScope(reply.scope, this.scope)) return;
      }
      if (job.run) return this.wait(job, cx, job.run);
      this.status = reply.status === "empty" ? EMPTY_SCOPE :
        reply.status === "busy" ? "Wick is busy." :
        reply.status === "deferred" ? "Update deferred." : null;
      if (reply.retryAt && reply.retryAt > Date.now()) this.status += ` Try again after ${clockLabel(reply.retryAt)}.`;
    });
    cx.notify();
  }

  keepScope(scope) {
    if (sameScope(this.scope, scope)) return true;
    this.clearEdition();
    this.status = "Scope changed. Refresh to read the current briefing.";
    return false;
  }

  async publication(job, editionId) {
    if (editionId === this.edition?.id || editionId === this.newEdition?.id) {
      this.status = null;
      return;
    }
    const reply = latestResult(await this.ask(job, "latest", {}));
    if (!this.current(job)) return;
    this.adopt(reply, false);
    this.status = reply.edition ? null : "The new edition is not available in this scope.";
  }

  trackRun(job, cx, run) {
    if (job.deadline && job.run?.id === run.id && job.run.deadline === run.deadline) return;
    job.deadline?.cancel();
    job.run = run;
    job.deadline = cx.timer.after(Math.max(1, run.deadline - Date.now()), cx => {
      if (!this.current(job)) return;
      this.cancelJob();
      this.status = "Briefing update timed out.";
      cx.notify();
    });
  }

  async wait(job, cx, run) {
    this.trackRun(job, cx, run);
    this.status = this.edition ? "Updating…" : "Wick is preparing the first briefing…";
    cx.notify();
    while (this.current(job) && Date.now() < run.deadline) {
      let reply;
      try {
        reply = await this.ask(job, "wait", { runId: run.id }, Math.min(7_000, Math.max(1, run.deadline - Date.now())));
        validateOutcome(reply);
      } catch (error) {
        if (!this.current(job)) return;
        if (Date.now() >= run.deadline) break;
        if (scopeFailure(error)) throw error;
        return this.reconcile(job, cx);
      }
      if (!this.current(job) || !this.keepScope(reply.scope)) return;
      if (reply.status === "published") {
        job.deadline?.cancel();
        job.deadline = null;
        job.run = null;
        try { await this.publication(job, reply.editionId); }
        catch (error) {
          if (scopeFailure(error)) throw error;
          if (this.current(job)) return this.reconcile(job, cx);
        }
        return;
      }
      if (reply.status === "unknown") return this.reconcile(job, cx);
      if (reply.status !== "pending") {
        this.status = reply.status === "failed" ? "Briefing update failed." :
          "The update is no longer current.";
        return;
      }
      const remaining = run.deadline - Date.now();
      if (remaining > 0) await cx.sleep(Math.min(WAIT_INTERVAL, remaining));
    }
    if (this.current(job)) this.status = "Briefing update timed out.";
  }

  async reconcile(job, cx, resumed) {
    this.status = UNCONFIRMED;
    if (job.reconciled || !this.current(job)) return;
    job.reconciled = true;
    job.requestId ??= resumed?.requestId;
    job.run ??= resumed?.run;
    const params = job.requestId ? { requestId: job.requestId } : {};
    const knownId = this.newEdition?.id ?? this.edition?.id;
    let reply;
    try {
      reply = latestResult(await this.ask(job, "latest", params), job.requestId);
    } catch (error) {
      if (scopeFailure(error)) throw error;
      if (this.current(job)) console.warn("[Wick Dashboard] update could not be confirmed", job.requestId ?? job.run?.id ?? "");
      return;
    }
    if (!this.current(job)) return;
    this.adopt(reply, false);
    const { outcome } = reply;
    if (outcome?.status === "published") {
      if (reply.edition) this.status = null;
      return;
    }
    if (outcome?.status === "failed" || outcome?.status === "stale") {
      this.status = outcome.status === "failed" ? "Briefing update failed." : "The update is no longer current.";
      return;
    }
    const run = outcome?.status === "pending" ? outcome.run : reply.run;
    if (run && (!job.run || job.run.id === run.id)) {
      const deadline = Math.min(run.deadline, job.run?.deadline ?? run.deadline);
      if (deadline > Date.now()) return this.wait(job, cx, { id: run.id, deadline });
    }
    if (reply.edition && reply.edition.id !== knownId) this.status = null;
  }

  mayAct(generation = this.seenGeneration) {
    return !this.closed && this.selected() && generation === this.generation &&
      this.seenGeneration === this.generation && window()?.visible !== false && this.service &&
      sameService(this.service, layoutService());
  }

  manual(cx) {
    if (!this.mayAct() || !this.seenSelection || this.mode !== "live" || this.job || this.paintTicket ||
        this.available === false) return;
    if (this.retryVerification) this.read(cx, null, true);
    else if (!this.scope?.projects.length) this.read(cx, "manual", false);
    else this.updateEdition(cx, "manual");
  }

  openNew(cx) {
    if (!this.mayAct() || this.mode !== "live" || !this.newEdition) return;
    this.edition = this.newEdition;
    this.newEdition = null;
    this.scrollTop();
    cx.notify();
  }

  replayInput() {
    if (this.input) return;
    this.input = InputState.new({ placeholder: "YYYY-MM-DD" });
    this.input.on("submit", (_event, cx) => this.findArchive(cx));
  }

  forgetReplay() {
    if (this.replayKey) localStorage.setItem(this.replayKey, "");
  }

  beginReplay(cx) {
    if (!this.mayAct() || this.mode !== "live") return;
    this.cancelJob();
    this.clearEdition();
    this.mode = "replay";
    this.replay = {};
    this.status = null;
    this.replayInput();
    this.input.set_value("");
    this.saveReplay();
    cx.notify();
  }

  saveReplay() {
    const { date, editionId } = this.replay;
    localStorage.setItem(this.replayKey, JSON.stringify({ service: serviceKey(this.service), date, editionId }));
  }

  restoreReplay(cx) {
    let stored;
    try { stored = JSON.parse(localStorage.getItem(this.replayKey)); } catch { return false; }
    if (typeof stored?.service !== "string") return false;
    this.mode = "replay";
    this.replay = {};
    this.replayInput();
    if (stored.service === serviceKey(this.service) && dateOnly(stored.date) && uuid(stored.editionId)) {
      this.input.set_value(stored.date);
      this.readArchive(cx, stored.date, stored.editionId);
    }
    else cx.notify();
    return true;
  }

  findArchive(cx) {
    if (!this.mayAct() || this.mode !== "replay" || this.job) return;
    const date = this.input.value().trim();
    if (!dateOnly(date)) {
      this.replay.error = "Enter a UTC date as YYYY-MM-DD.";
      cx.notify();
      return;
    }
    this.clearEdition();
    this.replay = { date };
    this.saveReplay();
    this.start(cx, async job => {
      const reply = await this.ask(job, "history", { date });
      check(Array.isArray(reply.editions) && reply.editions.every(entry =>
        uuid(entry?.id) && stamp(entry.publishedAt) && utc(entry.publishedAt).slice(0, 10) === date) &&
        new Set(reply.editions.map(entry => entry.id)).size === reply.editions.length);
      if (this.current(job)) this.replay = { date, entries: reply.editions };
    });
    cx.notify();
  }

  readArchive(cx, date, editionId) {
    if (!this.mayAct() || this.mode !== "replay" || this.job) return;
    this.replay.error = null;
    this.start(cx, async job => {
      const reply = await this.ask(job, "edition", { editionId });
      const edition = validateEdition(reply.edition, reply.scope, true);
      check(edition.id === editionId && utc(edition.publishedAt).slice(0, 10) === date);
      if (!this.current(job)) return;
      this.edition = edition;
      this.replay = { date, editionId };
      this.saveReplay();
      this.scrollTop();
    });
    cx.notify();
  }

  returnLive(cx) {
    if (!this.mayAct() || this.mode !== "replay") return;
    this.cancelJob();
    this.clearEdition();
    this.forgetReplay();
    this.mode = "live";
    this.replay = null;
    this.read(cx, "open", true);
  }

  scrollByKey(event, cx) {
    if (!this.scrollFocus.is_focused()) return;
    const key = event.keystroke;
    const up = key === "up" || key === "pageup";
    if (!up && key !== "down" && key !== "pagedown" && key !== "home" && key !== "end") return;
    const { height: viewport } = this.scroll.viewport_size();
    if (!viewport) return;
    const max = Math.max(0, this.scroll.content_size().height - viewport);
    const step = key.startsWith("page") ? viewport : 25;
    const offset = this.scroll.offset().y;
    const target = key === "home" ? 0 : key === "end" ? max :
      Math.max(0, Math.min(max, offset + (up ? -step : step)));
    if (target !== offset) {
      // Plain handles reveal a child rather than setting an offset.
      this.scrollTarget = target < offset ? target : target + viewport - 1;
      this.scroll.scroll_to_item(0);
      cx.notify();
    }
    cx.stop_propagation();
  }

  header(t, edition, scope, configured, status, narrow, generation) {
    const actions = h_flex().gap(2).flex_wrap().items_center();
    const act = method => cx => {
      if (this.mayAct(generation)) method.call(this, cx);
    };
    if (configured && this.mode === "replay") {
      actions.child(button(t, "wick-live", "Return to live", act(this.returnLive)));
    } else if (configured) {
      if (this.newEdition && edition) {
        actions.child(copy("New edition ready", 12, t.accent))
          .child(button(t, "wick-view", "View", act(this.openNew), { primary: true }));
      }
      const label = this.retryVerification ? "Retry verification" : "Refresh";
      actions.child(button(t, "wick-refresh", label, act(this.manual), {
        disabled: !this.seenSelection || this.seenGeneration !== generation ||
          this.available === false || Boolean(this.job || this.paintTicket),
      })).child(button(t, "wick-replay", "Replay edition", act(this.beginReplay)));
    }
    const title = narrow ? v_flex().gap(2) : h_flex().items_center().justify_between().gap(8);
    title.child(heading(this.mode === "replay" ? "Wick Dashboard · Replay" : TITLE, 1)).child(actions);
    const detail = narrow ? v_flex().gap(2) : h_flex().gap(8).flex_wrap().items_center();
    const meta = value => copy(value, 12, t.muted).when(narrow, el => el.line_height("15px"));
    if (scope) {
      const label = scope.project === null ? `All projects (${scope.projects.length})` : projectLabel(edition, scope.project);
      detail.child(copy(label, 13).font_semibold());
    }
    if (edition) detail.child(meta(`Published ${clockLabel(edition.publishedAt)}`))
      .child(meta(`As of ${clockLabel(edition.capturedAt)}`));
    if (edition && status) detail.child(meta(status));
    return v_flex().flex_none().gap(3).px(narrow ? 10 : 20).py(8).border_b(1).border_color(t.border)
      .child(title).child(detail);
  }

  renderArchive(t, generation) {
    const { date, entries, error } = this.replay;
    const searching = Boolean(this.job);
    const panel = v_flex().gap(8)
      .child(copy("Find an edition by its UTC publication date, then choose the exact edition ID.", 14, t.muted))
      .child(h_flex().gap(5).flex_wrap().items_center()
        .child(Input.new(this.input).min_w(115).w(142).h(27).disabled(searching).accessibility_label("UTC date"))
        .child(button(t, "wick-find", "Find", cx => {
          if (this.mayAct(generation)) this.findArchive(cx);
        }, { disabled: searching })));
    if (error) panel.child(copy(error, 14, t.muted));
    else if (searching) panel.child(copy("Reading archive…", 14, t.muted));
    if (entries?.length === 0) panel.child(copy("No editions published on that UTC date.", 14, t.muted));
    for (const entry of entries ?? []) {
      panel.child(Button.new(`wick-replay-${entry.id}`).flex().flex_col().items_start().min_w(0)
        .p(4).border(1).border_color("#00000000").hover(s => s.bg(t.hover)).focus(s => s.border_color(t.accent))
        .disabled(searching).tab_stop(!searching).accessibility_label(`Replay edition ${entry.id}`)
        .child(copy(clockLabel(entry.publishedAt), 13).font_semibold())
        .child(copy(entry.id, 12, t.muted))
        .on_click((_event, cx) => {
          if (this.mayAct(generation)) this.readArchive(cx, date, entry.id);
        }));
    }
    return panel;
  }

  render(cx) {
    const live = !checking() && !this.closed;
    const selection = live ? sampleSelection() : null;
    if (this.observer) {
      if (selection) this.observe(selection);
      return div().size_full();
    }
    if (selection) this.bindTab(selection);
    const selected = selection && this.selected(selection);
    const generation = this.generation;
    const currentSelection = selected && this.seenSelection && this.seenGeneration === generation;
    const t = theme();
    const latestService = layoutService();
    const configured = !this.closed && this.service !== null && sameService(this.service, latestService);
    const verified = this.mode === "replay" || (currentSelection && !this.verifying);
    const edition = configured && verified ? this.edition : null;
    const status = !profileLoaded ? LOADING :
      !latestService ? "Waystation dashboard service is not configured." :
      !configured ? LOADING :
      !verified ? LOADING : this.status ?? "No briefing yet.";
    const zoom = settings()?.zoom;
    const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const width = this.widthPx === undefined ? 840 : this.widthPx / scale;
    const narrow = width < 570;
    const pageWidth = Math.min(850, width - (narrow ? 20 : 52));
    const content = v_flex().w_full().max_w(850).min_w(0).gap(16).flex_none();
    if (edition) {
      const { brief, blocks } = edition.document;
      const inspection = {
        key: this.inspected,
        select: (key, cx) => {
          if (!this.mayAct(generation) || this.edition !== edition) return;
          this.inspected = this.inspected === key ? null : key;
          cx.notify();
        },
      };
      content.child(v_flex().gap(5).pb(14).border_b(1).border_color(t.border)
        .child(copy(brief.text, narrow ? 19 : 22).line_height(narrow ? "25px" : "29px").font_semibold())
        .when(brief.refs.length > 0, el => el.child(sources(t, edition, brief.refs))))
        .children(blocks.map((item, i) => renderBlock(t, edition, item, String(i), pageWidth, inspection)));
      const coverage = edition.evidence.coverage;
      if (coverage?.partial === true && Number.isSafeInteger(coverage.includedProjects) &&
          Number.isSafeInteger(coverage.totalProjects) && Number.isSafeInteger(coverage.includedIssues) &&
          Number.isSafeInteger(coverage.totalIssues)) {
        content.child(copy(`Evidence included ${coverage.includedProjects} of ${coverage.totalProjects} projects and ` +
          `${coverage.includedIssues} of ${coverage.totalIssues} issues.`, 12, t.muted));
      }
      if (this.mode === "replay" && edition.scope.project === null && edition.scope.projects.length) {
        content.child(copy(`Projects at capture: ${edition.scope.projects.map(slug => projectLabel(edition, slug)).join(" · ")}`,
          12, t.muted));
      }
    } else if (configured && this.mode === "replay") content.child(this.renderArchive(t, generation));
    else content.child(copy(status, 14, t.muted));
    if (selected) {
      const visible = window()?.visible !== false;
      const readyToPaint = visible && configured && verified && this.paintTicket?.generation === generation;
      if (readyToPaint) this.paintSeen = this.paintTicket;
      if ((!visible && this.job) || (visible && (
        !sameService(this.service, latestService) ||
        (configured && (!currentSelection || this.resume || readyToPaint))
      ))) this.queueVisit(cx);
    }
    return v_flex().id("wick-dashboard-root").size_full().min_w(0).min_h(0).font_family("Source Sans 3")
      .bg(t.background).text_color(t.foreground)
      .on_size_change(({ width }, cx) => {
        if (this.widthPx !== width) {
          this.widthPx = width;
          cx.notify();
        }
      })
      .child(this.header(t, edition, edition?.scope ?? (configured && verified ? this.scope : null),
        configured, edition ? this.status : null, narrow, generation))
      .child(v_flex().id("wick-reading").relative().flex_1().min_h(0).min_w(0)
        .items_center().px(narrow ? 10 : 20).py(14)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .role("scroll_view").accessibility_label("Wick briefing").track_focus(this.scrollFocus).tab_stop(true)
        .on_key_down((event, cx) => this.scrollByKey(event, cx))
        .child(div().id("wick-scroll-target").absolute().left(0).top(this.scrollTarget ?? 0).size(1))
        .child(content));
  }

  close() {
    this.closed = true;
    if (this.observer) return;
    const copies = dashboardCopies.get(this.tab);
    copies?.delete(this);
    if (copies?.size === 0) dashboardCopies.delete(this.tab);
    this.visitTimer?.cancel();
    this.cancelJob();
    this.input?.release();
    this.scrollFocus.release?.();
    this.scroll.release?.();
  }
}
