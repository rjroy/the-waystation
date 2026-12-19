import { randomUUID } from "crypto";
import { div } from "gpui-kit";
import { Button, h_flex, ScrollHandle, TextView, v_flex } from "gpui-base";
import {
  checking, closeOverlay, exec, home, layout, machines, notify, openOverlay, panes, run, setShared, shared, spaces, window,
} from "herdr";
import { cachedProjectIcons } from "./cached-icons.js";
import { displayProjectName, layoutService, projectName, projectSlug, sameService, supportedPlatform } from "./creation-cli.js";
import { icon } from "./menus.js";
import { displayText } from "./observations.js";
import { findNode, PANEL_HEADER, previewArt, previewArtSlot, sectionIcon, sectionTitle, SidebarPanelHeight } from "./sidebar.js";
import { wickClient } from "./wick-cli.js";

const BLOCK = "wick";
const TITLE = "What's next?";
const READER_MOD = "wick-dashboard"; // Keep the installed mod ID for restored tabs.
const MAGAZINE_TITLE = "Wick Magazine";
const ARCHIVE_TITLE = "Wick archive";
const EDITION_NAME_PATTERN = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].html";
const READER_TAB_TITLE = "Wick";
const LEGACY_READER_TAB_TITLE = "Wick Dashboard";
const MAGAZINE_PROBE_WAIT = 1_500;
const DEFAULT_HEIGHT = 132;
const PREVIEW_HEIGHT = 42;
const PREVIEW_LIMIT = 140;
const LIST_BOTTOM = 4;
const SCROLL_LINE = 24;
const REFRESH_INTERVAL = 30_000;
const READ_BATCH_SIZE = 4;
const INITIAL_FOCUS_INTERVAL = 100;

const visible = () => {
  const root = layout();
  const block = findNode(root, BLOCK);
  return Boolean(block && !block.hidden && !findNode(root, "sidebar")?.hidden);
};
const active = () => {
  const win = window();
  return supportedPlatform(win?.platform) && win.active !== false && win.visible !== false;
};

function readySpace() {
  const space = spaces().find(space => space.active);
  return space && machines().some(slot => slot.name === space.machine && slot.layout === "ready") ? space : null;
}

function wickTab(space) {
  const readerTabs = new Set(panes().filter(pane => pane.mod === READER_MOD).map(pane => pane.tab));
  return space.tabs.find(tab => readerTabs.has(tab.id));
}

function reportMagazineFailure(body) {
  const title = "Could not open Wick Magazine";
  console.warn(`[Wick Magazine] ${body}`);
  notify({ title, body, level: "error" });
}

async function openLocalMagazine() {
  const edition = `${home()}/.local/share/wick/latest.html`;
  let publication;
  try {
    publication = await exec("/usr/bin/test", ["-f", edition], { on: null });
  } catch {
    throw new Error("Could not check for the local Wick edition.");
  }
  if (publication.code === 1) return false;
  if (publication.code !== 0) {
    throw new Error(`Checking for the local Wick edition failed (exit code ${publication.code}).`);
  }

  await openLocalEdition(edition);
  return true;
}

async function openLocalEdition(edition) {
  let opener;
  try {
    opener = await exec("/usr/bin/xdg-open", [edition], { on: null });
  } catch {
    throw new Error("The desktop opener could not start or did not respond.");
  }
  if (opener.code !== 0) {
    throw new Error(`The desktop opener could not open the local Wick edition (exit code ${opener.code}).`);
  }
}

function editionDay(name) {
  if (name.length !== 15 || !/^\d{4}-\d{2}-\d{2}\.html$/u.test(name)) return null;
  const day = name.slice(0, 10);
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? day : null;
}

async function listLocalEditions(directory) {
  let result;
  try {
    // Match the entire basename before printing it: a name containing a newline
    // must not be able to masquerade as a separate dated file in stdout.
    result = await exec("/usr/bin/find",
      [directory, "-mindepth", "1", "-maxdepth", "1", "-type", "f",
        "-name", EDITION_NAME_PATTERN, "-printf", "%f\n"], { on: null });
  } catch {
    throw new Error("The local archive listing could not start or did not respond.");
  }
  if (result.code !== 0) throw new Error(`The local archive listing failed (exit code ${result.code}).`);
  return [...new Set(result.stdout.split("\n").map(editionDay).filter(Boolean))].sort().reverse();
}

function activateMagazine(space, tab) {
  // The reader can mount during tab.new or wake during tab.select.
  setShared(`waystation.wick-destination.v1:${space.id}`, "magazine");
  if (tab) {
    if (tab.name === LEGACY_READER_TAB_TITLE) run("tab.rename", { id: tab.id, name: READER_TAB_TITLE });
    run("tab.select", { id: tab.id });
  } else run("tab.new", { name: READER_TAB_TITLE, space: space.id, mod: READER_MOD });
}

function button(t, id, label, onClick) {
  return Button.new(id).flex().flex_none().min_w(0).items_center().h(26).rounded(6)
    .border(1).border_color("#00000000").text_color(t.foreground).text_size(12)
    .accessibility_label(label).tab_stop(true).cursor_pointer()
    .focus(s => s.border_color(t.accent)).hover(s => s.bg(t.hover)).on_click((_e, cx) => onClick(cx));
}

function text(t, value, color = t.foreground) {
  return div().min_w(0).text_size(12).line_height("17px").text_color(color).child(value);
}

function prose(t, value) {
  return displayText(value).split(/\n/).map(line => text(t, line).min_h(17).flex_none().whitespace_normal());
}

const escapeHtml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function recommendationLine(line, limit = Infinity) {
  const heading = /^ {0,3}(#{1,6})(?: +(.*?) *| *)$/u.exec(line);
  const level = heading?.[1].length ?? 0;
  const content = heading ? (heading[2] ?? "").replace(/(?:^| +)#+$/u, "") : line;
  const parts = [];
  const pending = [];
  let offset = 0;

  // Keep HTML-like tags intact as literal text. Only paired emphasis markers
  // become markup, and underscores inside identifiers cannot open or close it.
  for (const match of content.matchAll(/<!--.*?-->|<\/?[a-zA-Z](?:[^"'<>]|"[^"]*"|'[^']*')*>|\*+|_+/gu)) {
    const [marker] = match;
    const start = match.index;
    parts.push({ value: content.slice(offset, start) });
    const part = { value: marker };
    parts.push(part);
    offset = start + marker.length;
    if (marker.startsWith("<") || marker.length > 3) continue;
    const before = content.slice(Math.max(0, start - 2), start);
    const after = content.slice(offset, offset + 2);
    const beforeSpace = !before || /\s$/u.test(before);
    const afterSpace = !after || /^\s/u.test(after);
    const beforePunctuation = /[\p{P}\p{S}]$/u.test(before);
    const afterPunctuation = /^[\p{P}\p{S}]/u.test(after);
    const leftFlanking = !afterSpace && (!afterPunctuation || beforeSpace || beforePunctuation);
    const rightFlanking = !beforeSpace && (!beforePunctuation || afterSpace || afterPunctuation);
    const underscore = marker.startsWith("_");
    const canOpen = leftFlanking && (!underscore || !rightFlanking || beforePunctuation);
    const canClose = rightFlanking && (!underscore || !leftFlanking || afterPunctuation);

    const opener = pending.findIndex(candidate => candidate.value === marker);
    if (opener !== -1 && canClose) {
      const [open, close] = marker.length === 1 ? ["<em>", "</em>"]
        : marker.length === 2 ? ["<strong>", "</strong>"] : ["<strong><em>", "</em></strong>"];
      pending[opener].emphasis = { open, close };
      part.closesEmphasis = true;
      pending.length = opener;
    } else if (opener === -1 && canOpen) {
      if (marker === "*" && content[offset] === ".") {
        // Don't open emphasis on a filename wildcard. A valid closing marker
        // can still come directly before an extension, as in *the suffix*.js.
        const extension = /^\.[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/u.exec(content.slice(offset))?.[0];
        if (extension && content[offset + extension.length] !== "*") continue;
      }
      pending.push(part);
    }
  }
  parts.push({ value: content.slice(offset) });

  const visible = parts.filter(part => !part.emphasis && !part.closesEmphasis).map(part => part.value).join("");
  const characters = limit === Infinity ? null : [...visible];
  const truncated = characters !== null && characters.length > limit;
  let remaining = truncated ? limit - 1 : Infinity;
  let html = "";
  const closing = [];
  for (const part of parts) {
    if (!remaining) break;
    if (part.emphasis) {
      html += part.emphasis.open;
      closing.push(part.emphasis.close);
    } else if (part.closesEmphasis) {
      html += closing.pop();
    } else if (truncated) {
      const prefix = [...part.value].slice(0, remaining);
      remaining -= prefix.length;
      html += escapeHtml(prefix.join(""));
    } else {
      html += escapeHtml(part.value);
    }
  }
  if (truncated) html += "…";
  html += closing.reverse().join("");
  return { level, html, text: truncated ? `${characters.slice(0, limit - 1).join("")}…` : visible };
}

function selectableReason(t, value) {
  const lines = displayText(value).split("\n");
  const html = lines.map((line, index) => {
    const { level, html } = recommendationLine(line);
    // A heading already ends its line. An empty line still gets its own break.
    return level ? `<h${level}>${html}</h${level}>` : html + (index < lines.length - 1 ? "<br>" : "");
  }).join("");
  return div().min_w(0).flex_none().text_size(12).line_height("17px").text_color(t.foreground)
    .child(TextView.html("wick-reason", `<div>${html}</div>`).selectable(true).scrollable(false));
}

function preview(answer) {
  const line = displayText(answer.text).trim().split("\n", 1)[0];
  const { level, html, text } = recommendationLine(line, PREVIEW_LIMIT);
  return { html: `<span>${level ? `<strong>${html}</strong>` : html}</span>`, text };
}

export class WickSidebar {
  constructor(cx, preferenceReady = () => true) {
    this.height = new SidebarPanelHeight(BLOCK, DEFAULT_HEIGHT, PREVIEW_HEIGHT + LIST_BOTTOM);
    this.preferenceReady = preferenceReady;
    this.visit(cx);
    this.timer = cx.timer.every(1_000, cx => this.visit(cx));
  }

  current(scope) {
    return !this.closed && this.scope === scope && visible() &&
      sameService(scope.authority, layoutService());
  }

  visit(cx) {
    if (this.closed) return;
    const authority = this.preferenceReady() ? layoutService() : null;
    if (!sameService(authority, this.authority ?? null)) {
      this.authority = authority;
      this.scope = null;
      if (authority) {
        const scope = { authority };
        scope.cli = wickClient(authority, () => this.current(scope));
        this.scope = scope;
      }
      cx.notify();
    }
    const win = window();
    if (!visible() || !win || win.active === false || win.visible === false) {
      this.wasActive = false;
      return;
    }
    this.height.sync(findNode(layout(), BLOCK));
    if (!active()) { this.wasActive = false; return; }
    const visiting = !this.wasActive;
    this.wasActive = true;
    const scope = this.scope;
    if (scope && !scope.loading &&
        (visiting || scope.lastRead === undefined || Date.now() - scope.lastRead >= REFRESH_INTERVAL)) {
      this.load(scope, cx);
    }
  }

  load(scope, cx) {
    if (scope.loading) {
      // If reopening overlaps a poll, read again once it finishes rather than adopting
      // a reply that may predate reopening or launching competing read batches.
      scope.readAgain = true;
      return;
    }
    scope.readAgain = false;
    scope.loading = true;
    cx.notify();
    cx.spawn(async cx => {
      const rows = [];
      let failed = false;
      try {
        const { projects, projectNames } = await scope.cli.projectInventory();
        for (let offset = 0; offset < projects.length; offset += READ_BATCH_SIZE) {
          if (!this.current(scope) || !active()) {
            scope.loading = false;
            return;
          }
          const batch = projects.slice(offset, offset + READ_BATCH_SIZE);
          const results = await Promise.allSettled(batch.map(project => scope.cli.latest(project)));
          results.forEach((result, index) => {
            if (result.status === "rejected") failed = true;
            else if (result.value) rows.push({
              project: batch[index], iconProject: result.value.project, projectName: projectName(projectNames, batch[index]),
               preview: preview(result.value), latestIssueCreatedAt: result.value.latestIssueCreatedAt,
            });
          });
        }
      } catch { failed = true; }
      scope.loading = false;
      if (!this.current(scope)) return;
      if (scope.readAgain && active()) { this.load(scope, cx); return; }
      rows.sort((a, b) => {
        const left = a.latestIssueCreatedAt ?? "";
        const right = b.latestIssueCreatedAt ?? "";
        return left === right ? 0 : left < right ? 1 : -1;
      });
      scope.rows = rows;
      scope.failed = failed;
      scope.lastRead = Date.now();
      cx.notify();
    });
  }

  cancel() {
    this.closed = true;
    this.cancelMagazineProbe();
    this.scope = null;
    this.timer.cancel();
    this.height.persist();
  }

  cancelMagazineProbe() {
    const probe = this.magazineProbe;
    if (!probe) return;
    this.magazineProbe = null;
    probe.timer?.cancel();
    if (shared(probe.key)?.nonce === probe.nonce) setShared(probe.key, null);
  }

  openMagazine(cx) {
    if (checking() || !active() || this.closed || this.magazineOpening || this.magazineProbe) return;
    if (window()?.platform !== "linux") {
      this.openNativeMagazine(cx);
      return;
    }
    this.magazineOpening = true;
    cx.spawn(async cx => {
      let opened;
      try {
        opened = await openLocalMagazine();
      } catch (error) {
        reportMagazineFailure(error.message);
        return;
      } finally {
        this.magazineOpening = false;
      }
      if (!opened && !this.closed && active() && !this.openNativeMagazine(cx)) {
        reportMagazineFailure("No local edition is published. Switch to a ready Space to use the native reader.");
      }
    });
  }

  openArchive() {
    if (checking() || this.closed || !active() || !visible() || window()?.platform !== "linux") return;
    openOverlay({ mod: "waystation-creations", kind: "dialog", modal: true, width: 360, height: 420,
      props: { wickArchive: true } });
  }

  openNativeMagazine(cx) {
    const space = readySpace();
    if (!space) return false;
    const probe = {
      space: space.id, tab: wickTab(space)?.id, nonce: randomUUID(), deadline: Date.now() + MAGAZINE_PROBE_WAIT,
      key: `waystation.wick-magazine-probe.v1:${space.id}`,
    };
    this.magazineProbe = probe;
    setShared(probe.key, { phase: "probe", nonce: probe.nonce, expiresAt: probe.deadline });
    this.checkMagazineProbe(probe, cx);
    return true;
  }

  checkMagazineProbe(probe, cx) {
    if (this.closed || this.magazineProbe !== probe) return;
    const space = readySpace();
    const tab = space && wickTab(space);
    const reply = shared(probe.key);
    if (!active() || space?.id !== probe.space || tab?.id !== probe.tab ||
        reply?.nonce !== probe.nonce || reply.expiresAt !== probe.deadline) {
      this.cancelMagazineProbe();
    } else if (Date.now() >= probe.deadline) {
      this.cancelMagazineProbe();
      reportMagazineFailure("The native Wick reader did not respond. Make sure the Waystation mods are up to date.");
    } else if (reply.phase === "ready") {
      this.cancelMagazineProbe();
      activateMagazine(space, tab);
    } else {
      probe.timer = cx.timer.after(25, cx => this.checkMagazineProbe(probe, cx));
    }
  }

  open(scope, row) {
    if (!this.current(scope) || !active() || !scope.rows?.includes(row)) return;
    const { project, projectName } = row;
    openOverlay({ mod: "waystation-creations", kind: "dialog", width: 600, height: 480,
      props: { wickDialog: true, waystationService: scope.authority, project, ...(projectName ? { projectName } : {}) } });
  }

  toggle(cx) {
    const block = findNode(layout(), BLOCK);
    const scope = this.scope;
    if (!block || !visible() || window()?.visible === false) return;
    if (this.height.collapsed(block) && (!scope || !this.current(scope) || !active())) return;
    if (this.height.toggle(block) && scope) this.load(scope, cx);
  }

  render(t, narrow) {
    const block = findNode(layout(), BLOCK);
    this.height.observe(block);
    const collapsed = this.height.collapsed(block);
    // A layout change can precede the next timer tick. Do not render old rows during that gap.
    if (this.scope && !sameService(this.scope.authority, layoutService())) {
      this.scope = null;
      this.authority = null;
    }
    const scope = this.scope && this.current(this.scope) ? this.scope : null;
    const label = `${collapsed ? "Expand" : "Collapse"} ${TITLE}`;
    const enabled = !collapsed || Boolean(scope) && this.height.canExpand(block);
    const header = button(t, "wick-fold", label, cx => this.toggle(cx)).flex_1()
      .p(0).px(narrow ? 0 : 7).gap(7).justify_center()
      .disabled(!enabled).tab_stop(enabled)
      .tooltip(enabled ? label : !scope ? "Recommendations aren’t enabled on this device." : "The layout leaves no room for recommendations.")
      .when(!narrow, el => el.child(sectionIcon("compass-star", t.ansi3)).child(sectionTitle(t, TITLE)))
      .child(icon(collapsed ? "chevron-right" : "chevron-down", narrow ? 9 : 11).text_color(t.muted));
    const linux = window()?.platform === "linux";
    const magazineEnabled = linux || readySpace() !== null;
    const magazine = button(t, "wick-open-magazine", MAGAZINE_TITLE, cx => this.openMagazine(cx))
      .p(0).w(narrow ? 15 : 26).justify_center()
      .disabled(!magazineEnabled).tab_stop(magazineEnabled)
      .tooltip("Read Wick")
      .child(sectionIcon("book-open", magazineEnabled ? t.foreground : t.muted, narrow ? 13 : 16));
    const panel = v_flex().size_full().min_h(0).bg(t.chrome)
      .child(h_flex().h(PANEL_HEADER).flex_none().px(narrow ? 0 : 8).items_center()
        .child(header).child(magazine)
        .when(linux && !narrow, el => el.child(
          button(t, "wick-open-archive", ARCHIVE_TITLE, () => this.openArchive())
            .p(0).w(26).justify_center().tooltip(ARCHIVE_TITLE).child(icon("clock", 15)))));
    if (collapsed) return panel;

    const list = v_flex().id("wick-previews").flex_1().min_h(0)
      .px(narrow ? 0 : 8).pb(LIST_BOTTOM).overflow_y_scrollbar().mode("hover");
    if (narrow) list.items_center();
    const projectIcon = cachedProjectIcons(scope?.authority);
    for (const [index, row] of (scope?.rows ?? []).entries()) {
      const project = row.projectName ?? row.project;
      const art = projectIcon(row.iconProject);
      const label = `${project}: ${row.preview.text}`;
      const item = button(t, `wick-preview-${row.project}`, label, () => this.open(scope, row)).tooltip(label);
      if (index && !narrow) list.child(div().h(1).mx(7).flex_none().bg(t.border));
      list.child(narrow ? item.w(36).justify_center().child(art ? previewArt(art) : [...project][0].toUpperCase()) :
        item.w_full().h(PREVIEW_HEIGHT).px(7)
          .when(Boolean(art), el => el.gap(6).child(previewArtSlot(art)))
          .child(v_flex().min_w(0).flex_1()
          .child(text(t, project).text_size(13).font_semibold().truncate())
          .child(div().min_w(0).h(17).text_size(12).line_height("17px").text_color(t.muted).truncate()
            .child(TextView.html(`wick-preview-text-${row.project}`, row.preview.html)
              .selectable(false).scrollable(false).truncate()))));
    }
    if (!narrow) {
      const message = !this.preferenceReady() ? "Reading Waystation settings…" :
        !scope ? "Recommendations aren’t enabled on this device." :
        scope.failed ? "Couldn’t read some recommendations." :
        !scope.rows ? "Loading recommendations…" : !scope.rows.length ? "No recommendations yet." : null;
      if (message) list.child(text(t, message, t.muted).px(6).py(3));
    }
    return panel.child(list);
  }
}

export class WickArchive {
  constructor(overlay, cx) {
    this.overlay = overlay;
    this.directory = `${home()}/.local/share/wick/editions`;
    cx.spawn(async cx => {
      try {
        this.days = await listLocalEditions(this.directory);
      } catch (error) {
        this.loadFailed = true;
        console.warn(`[Wick archive] ${error.message}`);
      }
      if (!this.closed) cx.notify();
    });
  }

  open(day, cx) {
    if (this.closed || this.opening || !this.days?.includes(day)) return;
    this.opening = true;
    cx.spawn(async () => {
      try {
        await openLocalEdition(`${this.directory}/${day}.html`);
      } catch (error) {
        if (!this.closed) reportMagazineFailure(error.message);
        return;
      } finally {
        this.opening = false;
      }
      this.dismiss();
    });
  }

  dismiss() {
    if (this.closed) return;
    this.cancel();
    if (typeof this.overlay === "string") closeOverlay(this.overlay);
  }

  cancel() {
    this.closed = true;
  }

  render(t) {
    const header = h_flex().flex_none().items_center().justify_between()
      .child(div().font_semibold().child(ARCHIVE_TITLE))
      .child(button(t, "wick-archive-close", "Close", () => this.dismiss()).px(8).child("Close"));
    const list = v_flex().id("wick-archive-editions").flex_1().min_h(0)
      .overflow_y_scrollbar().mode("hover").role("scroll_view").accessibility_label("Wick editions");
    if (this.days?.length) {
      for (const day of this.days) {
        list.child(button(t, `wick-edition-${day}`, `Read Wick edition ${day}`, cx => this.open(day, cx)).px(8).child(day));
      }
    } else {
      list.child(text(t, this.loadFailed ? "Could not read the local Wick archive. It may not exist yet." :
        this.days ? "No local Wick editions have been published yet." : "Loading Wick editions…", t.muted)
        .whitespace_normal());
    }
    return v_flex().size_full().min_h(0).px(16).py(12).gap(8).bg(t.background)
      .child(header).child(list);
  }
}

export class WickDetail {
  constructor(options, cx) {
    this.project = options.project;
    this.overlay = options.overlay;
    this.scrollFocus = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    const authority = layoutService();
    // The client verifies the project (including an alias) before loading data.
    if (!authority || !projectSlug(this.project) || !sameService(authority, options.waystationService)) return;
    this.authority = authority;
    this.projectLabel = displayProjectName(options.projectName) ?? this.project;
    this.cli = wickClient(authority, () => this.current());
    this.timer = cx.timer.every(1_000, cx => {
      if (this.current()) return;
      this.cancel();
      cx.notify();
    });
    cx.spawn(async cx => {
      try {
        const answer = await this.cli.latest(this.project);
        if (!this.current()) return;
        this.answer = answer;
      } catch {
        if (!this.current()) return;
        this.loadFailed = true;
      }
      cx.notify();
      if (this.answer) this.scheduleInitialFocus(cx);
    });
  }

  scheduleInitialFocus(cx) {
    // The native dialog frame claims focus as it opens. Use a foreground timer
    // to hand it to the answer after the scroll region has been described.
    this.initialFocus = cx.timer.every(INITIAL_FOCUS_INTERVAL, () => {
      if (!this.current() || !active() || this.selected) {
        this.cancelInitialFocus();
        return;
      }
      if (!this.answerRendered) return;
      this.cancelInitialFocus();
      if (!this.scrollFocus.is_focused()) this.scrollFocus.focus();
    });
  }

  cancelInitialFocus() {
    this.initialFocus?.cancel();
    this.initialFocus = null;
  }

  current() {
    if (this.closed || !this.authority) return false;
    if (visible() && sameService(this.authority, layoutService())) return true;
    this.closed = true;
    this.answer = null;
    this.selected = null;
    this.scrollTarget = undefined;
    return false;
  }

  cancel() {
    this.closed = true;
    this.answer = null;
    this.selected = null;
    this.timer?.cancel();
    this.cancelInitialFocus();
  }

  openIssue(id, cx) {
    if (!this.current() || !this.answer?.issueIds.includes(id) || this.selected) return;
    this.cancelInitialFocus();
    const selection = { id };
    this.selected = selection;
    this.scrollTarget = undefined;
    cx.notify();
    cx.spawn(async cx => {
      let issue;
      try { issue = await this.cli.issue(this.project, id); } catch {}
      if (this.selected !== selection || !this.current()) return;
      selection.issue = issue ?? null;
      cx.notify();
    });
  }

  scrollByKey(event, cx) {
    // Avoid consuming shortcuts or arrow keys on focused issue links.
    if (!this.scrollFocus.is_focused()) return;
    const key = event.keystroke;
    const up = key === "up" || key === "pageup";
    if (!up && key !== "down" && key !== "pagedown") return;
    const { height: viewport } = this.scroll.viewport_size();
    if (!viewport) return;
    const offset = this.scroll.offset().y;
    const maxOffset = Math.max(0, this.scroll.content_size().height - viewport);
    const step = key.startsWith("page") ? viewport : SCROLL_LINE;
    const target = Math.max(0, Math.min(maxOffset, offset + (up ? -step : step)));
    if (target !== offset) {
      // Plain scroll handles expose minimal reveal, not a writable offset. Put the
      // direct, out-of-flow target at the requested leading or trailing edge.
      this.scrollTarget = up ? target : target + viewport - 1;
      this.scroll.scroll_to_item(0);
      cx.notify();
    }
    cx.stop_propagation();
  }

  render(t) {
    const current = this.current();
    const selected = current ? this.selected : null;
    const title = selected?.id ?? (current && this.answer ? `${TITLE} · ${this.projectLabel}` : TITLE);
    const header = h_flex().flex_none().items_center().justify_between()
      .child(div().min_w(0).truncate().font_semibold().tooltip(title).child(title));
    if (typeof this.overlay === "string") {
      header.child(button(t, "wick-close", "Close", () => {
        this.cancelInitialFocus();
        closeOverlay(this.overlay);
      }).px(8).child("Close"));
    }
    const body = v_flex().id(selected ? "wick-issue-detail" : "wick-answer").flex_1().min_h(0)
      .relative().overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
      .track_focus(this.scrollFocus).tab_stop(true).role("scroll_view")
      .accessibility_label(selected ? "Issue details" : "Recommendation")
      .border(1).border_color("#00000000").focus(s => s.border_color(t.accent))
      .on_mouse_down("left", () => this.cancelInitialFocus())
      .on_size_change((_size, cx) => {
        if (this.scrollTarget === undefined) return;
        this.scrollTarget = undefined;
        cx.notify();
      })
      .on_key_down((event, cx) => this.scrollByKey(event, cx));
    body.child(div().id("wick-scroll-target").absolute().left(0).top(this.scrollTarget ?? 0).size(1));
    if (selected) {
      if (selected.issue) {
        const { name, status, priority, blocked, description, notes } = selected.issue;
        body.child(text(t, displayText(name)).font_semibold().whitespace_normal())
          .child(text(t, [status, priority, blocked ? "Blocked" : null].filter(Boolean).join(" · "), t.muted))
          .children(prose(t, description));
        if (notes) body.children(prose(t, notes));
      } else body.child(text(t, selected.issue === null ? "Couldn’t read this issue." : "Loading issue…", t.muted));
    } else if (current && this.answer) {
      this.answerRendered = true;
      body.child(selectableReason(t, this.answer.text));
      if (this.answer.issueIds.length) body.child(text(t, "Issues", t.muted).mt(8).font_semibold());
      for (const id of this.answer.issueIds) {
        body.child(h_flex().flex_none().items_center()
          .child(button(t, `wick-link-${id}`, `Open issue ${id}`,
            cx => this.openIssue(id, cx)).px(8).text_color(t.accent).child(id))
          .child(button(t, `wick-copy-${id}`, `Copy reference for ${id}`, cx => {
            if (this.current() && !this.selected && this.answer?.issueIds.includes(id)) {
              cx.write_to_clipboard(`Read Waystation issue ${id}`);
            }
          }).px(8).child("Copy reference")));
      }
    } else {
      body.child(text(t, !current ? "This recommendation is no longer available." :
        this.loadFailed ? "Couldn’t read the recommendation." :
        this.answer === null ? "No recommendation yet." : "Loading recommendation…", t.muted));
    }
    const panel = v_flex().size_full().min_h(0).px(16).py(12).gap(8).bg(t.background)
      .child(header).child(body);
    if (selected) panel.child(button(t, "wick-back", "Back to recommendation", cx => {
      this.selected = null;
      this.scrollTarget = undefined;
      cx.notify();
    }).px(8).child("Back to recommendation"));
    return panel;
  }
}
