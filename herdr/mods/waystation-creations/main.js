// Modified for Waystation: local overlay target and Creations heading/action label.
import { randomUUID } from "crypto";
import { View, div, image } from "gpui-kit";
import { Button, Input, InputState, h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, appHome, checking, closeOverlay, keys, layout, machines, openOverlay, props, readTextFile, run,
  setShared, shared, spaces, theme, updates, window, writeTextFile } from "herdr";
import { AgentList, groupedBySpace } from "./agents.js";
import { iconScope } from "./cached-icons.js";
import { creationClient, decodeServicePreference, httpsOrigin, layoutAdapter, layoutService, sameService,
  serviceRequest, ServiceRejection, SERVICE_PREFERENCE, SERVICE_PREFERENCE_LIMIT } from "./creation-cli.js";
import { LinkedProjects, RememberGuards } from "./linked-projects.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { observationClient } from "./observation-cli.js";
import { ObservationSidebar } from "./observation-sidebar.js";
import { Observations } from "./observations.js";
import { SpaceList } from "./spaces.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sectionIcon, sectionTitle, sidebarMode, rememberWidth, toggleSidebar } from "./sidebar.js";
import { WickArchive, WickDetail, WickSidebar } from "./wick-sidebar.js";

const SETTINGS = "Waystation settings";
const SERVICE_URL = "Waystation service URL";
const WICK_MODEL = "Wick model";
const ORIGIN_HELP = "Enter an HTTPS origin without credentials, a path, a query, or a fragment. Omit the port or enter a number from 1 to 65535.";
const MODEL_HELP = "Enter a model as provider/model[#variant], up to 256 characters.";
// Match the service's model selector grammar.
const validModel = value => typeof value === "string" && value.length <= 256 &&
  /^[a-z0-9_.-]+\/[a-z0-9_.:/-]+(?:#[a-z0-9_.-]+)?(?![\s\S])/i.test(value);
const profilePreference = () => shared(SERVICE_PREFERENCE) ?? null;
let profileLoad;
let profileLoaded = false;
const preferenceReady = () => profileLoaded;

async function readProfilePreference() {
  const previous = profilePreference();
  let raw, path;
  try {
    path = `${appHome().replace(/[\\/]+$/, "")}/waystation-local-service.json`;
    raw = await readTextFile(path, { on: null });
  } catch {
    console.warn("[Waystation settings] Could not read the local service URL preference.");
  }
  // Native readTextFile returns null only for an absent file. A rejected read
  // or present but invalid text must not enable the layout default.
  const preference = raw === undefined ? false : decodeServicePreference(raw);
  if (raw !== undefined && preference === false && previous !== false) {
    console.warn("[Waystation settings] The local service URL preference is invalid.");
  }
  const published = preference === false ? false : raw;
  // Do not replace a value published by a Save while this read was in flight.
  if (previous === profilePreference() && previous !== published) setShared(SERVICE_PREFERENCE, published);
  profileLoaded = true;
  return { path, raw, preference, published };
}

function settingsButton(t, id, label, enabled, action) {
  return Button.new(id).flex().h(26).px(8).items_center().justify_center().rounded(6)
    .border(1).border_color("#00000000").text_color(enabled ? t.foreground : t.dim)
    .accessibility_label(label).disabled(!enabled).tab_stop(enabled)
    .when(enabled, el => el.cursor_pointer().focus(s => s.border_color(t.accent))
      .hover(s => s.bg(t.hover)).on_click((_e, cx) => action(cx)));
}

const settingsNote = (t, value) => div().flex_none().text_size(12).line_height("17px")
  .whitespace_normal().text_color(t.muted).child(value);

function readModelReply(reply, expected) {
  if (!reply || Object.keys(reply).length !== 2 || !validModel(reply.wickModel) ||
      typeof reply.canWrite !== "boolean" ||
      (expected !== undefined && (!reply.canWrite || reply.wickModel !== expected))) {
    throw new Error("Invalid Wick settings reply.");
  }
  return reply;
}

class WickModelSettings {
  constructor(dialog) {
    this.dialog = dialog;
    this.input = InputState.new({ placeholder: "provider/model[#variant]" });
    this.input.on("change", (_e, cx) => {
      if (!this.uncertain) this.message = null;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.save(cx));
  }

  start(service, cx) {
    if (!service) return;
    this.authority = service;
    this.ask = serviceRequest(service, () => this.current());
    this.load(cx);
  }

  current() {
    if (!this.authority || this.stale || this.dialog.closed) return false;
    if (sameService(this.authority, layoutService())) return true;
    this.stale = true;
    return false;
  }

  load(cx) {
    if (!this.current() || this.loading || this.saving) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const reply = readModelReply(await this.ask("settings.get", {}));
        if (!this.current()) return;
        this.value = reply;
        this.input.set_value(reply.wickModel);
        this.message = this.uncertain ? "Showing the current model reported by the service." : null;
        this.uncertain = false;
      } catch {
        if (!this.current()) return;
        this.message = this.uncertain ? "Save not confirmed. The current model could not be checked." :
          "Could not read the shared Wick model.";
        console.warn("[Waystation settings] Could not read the shared Wick model.");
      } finally {
        this.loading = false;
        if (!this.dialog.closed) cx.notify();
      }
    });
  }

  editable() {
    return this.current() && this.value?.canWrite === true && !this.uncertain &&
      !this.loading && !this.saving && !this.dialog.saving;
  }

  save(cx) {
    if (!this.editable()) return;
    const wickModel = this.input.value().trim();
    if (!validModel(wickModel) || wickModel === this.value.wickModel) return;
    this.saving = true;
    this.message = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const reply = readModelReply(await this.ask("settings.update", { wickModel }, { write: true }), wickModel);
        if (!this.current()) return;
        this.value = reply;
        this.input.set_value(wickModel);
        this.message = "Shared Wick model saved.";
      } catch (error) {
        if (!this.current()) return;
        switch (error instanceof ServiceRejection ? error.code : null) {
          case "writes_disabled":
            this.value = { ...this.value, canWrite: false };
            this.input.set_value(this.value.wickModel);
            this.message = "The service does not permit changing the model. It is read-only.";
            break;
          case "invalid_request": this.message = MODEL_HELP; break;
          case "service_busy": this.message = "The service is busy. The model was not saved."; break;
          case "service_unreachable": this.message = "Could not reach the service. The model was not saved."; break;
          default:
            this.uncertain = true;
            this.message = "Save not confirmed. Check the current model before trying again.";
        }
        console.warn("[Waystation settings] Shared Wick model save failed or was not confirmed.");
      } finally {
        this.saving = false;
        if (!this.dialog.closed) cx.notify();
      }
    });
  }

  render(t) {
    const panel = v_flex().flex_none().min_w(0).gap(5).pt(9).border_t(1).border_color(t.border)
      .child(div().font_semibold().child(WICK_MODEL))
      .child(settingsNote(t, "Shared setting for future Wick recommendations."));
    if (!this.current()) {
      return panel.child(settingsNote(t, this.stale ? "The service changed. Reopen Waystation settings to continue." :
        this.dialog.snapshot ? "No Waystation service is configured." : "Waiting for the local service configuration…"));
    }
    const model = this.input.value().trim();
    const editable = this.editable();
    const valid = validModel(model);
    const message = this.loading ? "Reading the shared model…" : this.saving ? "Saving the shared model…" :
      this.message ?? (this.value && !this.value.canWrite ? "Read-only on this service." : editable && !valid ? MODEL_HELP : null);
    return panel.child(settingsNote(t, `Service: ${this.authority.url}`))
      .when(Boolean(this.value), el => el.child(Input.new(this.input).accessibility_label(WICK_MODEL).disabled(!editable)))
      .when(Boolean(message), el => el.child(settingsNote(t, message)))
      .child(h_flex().gap(6).justify_end()
        .when((!this.value || this.uncertain) && !this.loading, el => el.child(
          settingsButton(t, "waystation-model-check", "Check model", !this.saving, cx => this.load(cx)).child("Check model")))
        .child(settingsButton(t, "waystation-model-save", "Save model",
          editable && valid && model !== this.value?.wickModel, cx => this.save(cx)).child("Save model")));
  }
}

class ServiceSettings {
  constructor(overlay, cx) {
    this.overlay = overlay;
    this.adapter = layoutAdapter();
    this.wickModel = new WickModelSettings(this);
    this.input = InputState.new({ placeholder: "https://waystation.example.com" });
    this.input.on("change", (_e, cx) => {
      this.error = null;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.save(cx));
    cx.spawn(async cx => {
      const snapshot = await readProfilePreference();
      if (this.closed) return;
      this.snapshot = snapshot;
      const url = snapshot.preference?.url ?? (snapshot.preference === null ? this.adapter?.url : null);
      if (httpsOrigin(url, snapshot.preference === null)) this.input.set_value(url);
      if (this.current()) this.wickModel.start(layoutService(), cx);
      cx.notify();
    });
  }

  current() {
    return !this.closed && this.adapter && sameService(this.adapter, layoutAdapter()) &&
      this.snapshot && this.snapshot.published === profilePreference();
  }

  save(cx) {
    if (!this.current() || this.saving || this.wickModel.saving || this.stale || this.snapshot.raw === undefined) return;
    const url = this.input.value().trim();
    const origin = httpsOrigin(url);
    if (!origin) return;
    const service = layoutService();
    const unchanged = origin === httpsOrigin(service?.url, true);
    if (unchanged && this.snapshot.preference) { this.dismiss(); return; }
    const { path, raw } = this.snapshot;
    // Keep the effective default's spelling when the preference format allows
    // it. An installer-only empty port must not be written to the profile.
    const saved = unchanged ? JSON.stringify([httpsOrigin(service.url) ? service.url : url, service.revision ?? null]) :
      JSON.stringify([url, randomUUID()]);
    if (saved.length > SERVICE_PREFERENCE_LIMIT) {
      this.error = "The HTTPS origin is too long to save.";
      cx.notify();
      return;
    }
    this.saving = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        await writeTextFile(path, saved, raw);
      } catch {
        console.warn("[Waystation settings] Could not confirm a local service URL save.");
        const snapshot = await readProfilePreference();
        if (this.closed) return;
        // A competing write wins. Keep the draft visible but require reopening
        // before writing over a different disk snapshot.
        this.error = "Could not save the local URL.";
        if (snapshot.raw !== raw || snapshot.published !== this.snapshot.published) this.stale = true;
        this.saving = false;
        cx.notify();
        return;
      }
      const mirrored = profilePreference();
      if (mirrored === this.snapshot.published) {
        setShared(SERVICE_PREFERENCE, saved);
      } else if (mirrored !== saved && (await readProfilePreference()).raw !== saved) {
        this.stale = true;
        this.saving = false;
        if (!this.closed) cx.notify();
        return;
      }
      this.saving = false;
      this.dismiss();
    });
  }

  dismiss() {
    if (this.closed || this.saving || this.wickModel.saving) return;
    this.closed = true;
    if (typeof this.overlay === "string") closeOverlay(this.overlay);
  }

  close() {
    this.closed = true;
    this.input.release();
    this.wickModel.input.release();
  }

  render(t) {
    const valid = Boolean(httpsOrigin(this.input.value().trim()));
    const stale = this.stale || (this.snapshot && !this.current());
    const busy = this.saving || this.wickModel.saving;
    const editable = Boolean(this.snapshot && this.snapshot.raw !== undefined && !stale && !busy);
    const message = this.saving ? "Saving the local URL…" :
      stale ? "The configuration changed. Reopen Waystation settings to continue." :
      !this.snapshot ? "Reading this profile’s setting…" :
      this.snapshot.raw === undefined ? "Could not read this profile’s setting. Reopen Waystation settings to try again." :
      this.error ?? (!valid ? ORIGIN_HELP : null);
    return v_flex().id("waystation-settings-dialog").size_full().min_h(0).p(16).gap(9)
      .bg(t.popover).text_color(t.foreground).overflow_y_scrollbar().mode("hover")
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        this.dismiss();
      })
      .child(div().flex_none().font_semibold().text_size(15).child(SETTINGS))
      .child(settingsNote(t, "This URL applies only to this local Herdr profile."))
      .child(div().text_size(13).child(SERVICE_URL))
      .child(Input.new(this.input).accessibility_label(SERVICE_URL).disabled(!editable))
      .when(Boolean(message), el => el.child(settingsNote(t, message)))
      .child(h_flex().flex_none().gap(6).justify_end()
        .child(settingsButton(t, "waystation-settings-save", "Save URL", editable && valid, cx => this.save(cx)).child("Save URL")))
      .child(this.wickModel.render(t))
      .child(h_flex().flex_none().justify_end()
        .child(settingsButton(t, "waystation-settings-cancel", "Cancel", !busy, () => this.dismiss()).child("Cancel")));
  }
}

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    const persist = !checking();
    if (options?.serviceSettings === true) {
      if (persist) this.serviceSettings = new ServiceSettings(options.overlay, cx);
      return;
    }
    if (options?.wickArchive === true) {
      if (persist) this.wickArchive = new WickArchive(options.overlay, cx);
      return;
    }
    if (options?.wickDialog === true) {
      if (persist) this.afterPreference(cx, cx => { this.wickDetail = new WickDetail(options, cx); });
      return;
    }
    if (options?.observationDialog === true) {
      this.part = "observations";
      if (persist) this.afterPreference(cx, cx => {
        const service = layoutService();
        if (!service || !sameService(service, options.waystationService)) return;
        const current = () => sameService(service, layoutService());
        this.observations = new Observations(observationClient(service, current), {
          ...options, pinnedProject: service.project, authorityCurrent: current,
        }, cx);
      });
      return;
    }
    this.part = options?.part ?? "spaces";
    if (this.part === "observation-sidebar") {
      if (persist) {
        this.observationSidebar = new ObservationSidebar(cx, preferenceReady);
        if (!profileLoaded) this.afterPreference(cx, cx => this.observationSidebar.visit(cx));
      }
    } else if (this.part === "wick-sidebar") {
      if (persist) {
        this.wickSidebar = new WickSidebar(cx, preferenceReady);
        if (!profileLoaded) this.afterPreference(cx, cx => this.wickSidebar.visit(cx));
      }
    } else if (this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist, known => this.creationScope?.projects?.invalidateUnavailableRoutes(known));
      this.rememberGuards = new RememberGuards();
      this.scroll = ScrollHandle.new();
      this.foldedSections = new Set();
      if (persist) {
        this.waitForCreationWindow(cx);
        this.afterPreference(cx, cx => this.startCreations(cx));
      }
    } else if (this.part === "agents") {
      this.agents = new AgentList(cx, persist);
    }
  }

  afterPreference(cx, ready) {
    if (profileLoaded) { ready(cx); return; }
    cx.spawn(async cx => {
      await (profileLoad ??= readProfilePreference());
      profileLoad = undefined;
      if (this.closed) return;
      ready(cx);
      cx.notify();
    });
  }

  waitForCreationWindow(cx) {
    this.creationTimer = cx.timer.after(150, cx => {
      if (!window()?.platform) {
        this.waitForCreationWindow(cx);
        return;
      }
      this.creationWindowReady = true;
      this.startCreations(cx);
    });
  }

  startCreations(cx) {
    // The foreground window and the preference can become ready in either
    // order. Start once at the second prerequisite, not a poll later.
    if (!this.creationWindowReady || !profileLoaded || this.creationPoll) return;
    this.visitCreations(cx);
    this.creationPoll = cx.timer.every(1_000, cx => this.visitCreations(cx));
  }

  visitCreations(cx) {
    if (!profileLoaded) return;
    this.rememberGuards.observeSpaces(spaces());
    const service = layoutService();
    const previous = this.creationScope;
    if (previous?.current()) {
      previous.projects.publishIcons();
      return;
    }
    if (!previous && !service) return;
    previous?.projects.cancel();
    this.creationScope = null;
    if (service) {
      const scope = {};
      scope.current = () => this.creationScope === scope && !scope.invalid &&
        sameService(service, layoutService());
      this.creationScope = scope;
      scope.projects = new LinkedProjects(creationClient(service, scope.current), scope.current, () => iconScope(service),
        this.rememberGuards.forOrigin(httpsOrigin(service.url, true)), cx);
      scope.projects.clearIconSnapshot();
    }
    cx.notify();
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 15));
  }

  search(t, mac, width) {
    const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
    return h_flex().id("sheet-search").h(28).flex_1().min_w(0).items_center().px(9).gap(8).rounded(7)
      .bg(t.hover).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("app.palette"))
      .child(image("frame/welcome/herdr.png").size(16).rounded(4).flex_none())
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child("Search or run"))
      .when(Boolean(hint) && width >= 210, el => el.child(div().flex_none().text_size(11).child(hint)));
  }

  top(t, narrow, mac, width) {
    const label = narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar";
    const toggle = this.button(t, "sheet-sidebar-toggle", "sidebar", label,
      toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    if (narrow) {
      // The bottom expand button stays clear of the native title bar at any zoom.
      const rail = h_flex().size_full().justify_center();
      return hasLights && window()?.titlebar === "none" ? rail : rail.pt(11).items_center().child(toggle);
    }

    // The window buttons take this row's left side, so the search field sits under them.
    // pt(11): the row's middle meets the tab labels' (46 - 35/2), one line across the top.
    if (hasLights) return h_flex().size_full().pt(11).pr(8).items_center().justify_end().child(toggle);
    return h_flex().size_full().pt(11).pl(10).pr(8).gap(3).items_center().child(this.search(t, mac, width)).child(toggle);
  }

  // "Agents 12": the window has no status row to count them. Grouped by space, no
  // "Needs you" group says how many need you, so the heading does.
  agentsTitle(t) {
    const list = agents();
    const needs = groupedBySpace() ? list.filter(a => a.status === "blocked").length : 0;
    return h_flex().gap(6).items_center().child("Agents")
      .when(list.length > 0, el => el.child(div().text_color(t.dim).opacity(0.8).child(String(list.length))))
      .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`)));
  }

  heading(t, title) {
    return h_flex().h(30).flex_none().px(8).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title);
  }

  sectionHeading(t, section, title) {
    const folded = this.foldedSections.has(section);
    const label = `${folded ? "Expand" : "Collapse"} ${title} Creations`;
    return Button.new(`sheet-creations-${section}`).flex().w_full().h(25).flex_none()
      .px(8).items_center().justify_between().rounded(6).border(1).border_color("#00000000")
      .text_size(11.5).font_medium().text_color(t.muted).cursor_pointer().tab_stop(true)
      .accessibility_label(label).tooltip(label)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.border_color(t.accent))
      .on_click((_e, cx) => {
        if (this.foldedSections.has(section)) this.foldedSections.delete(section);
        else this.foldedSections.add(section);
        cx.notify();
      })
      .child(title).child(icon(folded ? "chevron-right" : "chevron-down", 11));
  }

  footer(t, narrow) {
    const machine = spaces().find(s => s.active)?.machine ?? null;
    const label = machine ?? "This computer";
    const openMachines = () => openOverlay({ mod: "waystation-creations", kind: "popup", width: 220, height: 320,
      props: { menu: "machines" } });
    const { app, mode } = updates();
    const settings = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    if (narrow) return h_flex().size_full().items_center().justify_center()
      .child(this.button(t, "sheet-machines", machine ? "server" : "monitor", label, openMachines).w(22))
      .child(settings.w(22));

    // A hairline like the one over Agents: a long list ends here instead of running into the footer.
    return h_flex().size_full().px(8).items_center().justify_between().border_t(1).border_color(t.border)
      .child(h_flex().id("sheet-machines").h(28).min_w(0).px(8).gap(9).items_center().rounded(7)
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().on_click(openMachines)
        .child(icon(machine ? "server" : "monitor", 15))
        .child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", 13)))
      .child(settings);
  }

  revealSpace() {
    if (this.revealedAt >= 0) this.scroll.scroll_to_item(this.revealedAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) return;
    this.spaces.pressed = this.spaces.over = null;
    cx.notify();
  }

  spaceList(t, narrow, mac, width) {
    const searchRow = mac && !narrow && !window()?.fullscreen;
    const allSpaces = spaces();
    const slots = machines();
    const colors = this.spaces.colors(allSpaces, slots);
    const scope = this.creationScope;
    const settingsEnabled = Boolean(layoutAdapter());
    if (scope && !scope.current()) scope.invalid = true;
    const linked = scope && !scope.invalid ? scope.projects.rows(t, narrow, allSpaces, colors) : null;
    const { notices = [], dormant = [], live } = linked ?? {};
    const spaceRows = this.spaces.rows(t, narrow, allSpaces, live, slots, colors);
    const openHeading = !narrow && spaceRows.length > 0;
    const closedHeading = !narrow && dormant.length > 0;
    const showOpenRows = narrow || !this.foldedSections.has("open");
    const showClosedRows = narrow || !this.foldedSections.has("closed");
    const active = allSpaces.find(s => s.active)?.id;
    const activeAt = showOpenRows && this.spaces.activeAt >= 0 ? this.spaces.activeAt + Number(openHeading) : -1;
    if (active !== this.revealed || activeAt !== this.revealedAt || this.narrow !== narrow) {
      this.revealed = active;
      this.revealedAt = activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    return v_flex().size_full().min_h(0).text_size(13)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
      })
      .when(searchRow, el => el.child(h_flex().flex_none().px(8).child(this.search(t, mac, width))))
      .child(h_flex().h(32).flex_none().items_center().gap(narrow ? 2 : 7).px(narrow ? 0 : 16)
        .when(narrow, el => el.justify_center())
        .when(!narrow || !settingsEnabled, el => el.child(sectionIcon("cube", t.ansi3, narrow ? 13 : 16)))
        .when(!narrow, el => el.child(sectionTitle(t, "Creations")))
        .when(settingsEnabled, el => el.child(settingsButton(t, "sheet-waystation-settings", SETTINGS, true, () => {
          if (!layoutAdapter()) return;
          openOverlay({ mod: "waystation-creations", kind: "dialog", modal: true, width: 500, height: 410,
            props: { serviceSettings: true } });
        }).w(narrow ? 19 : 26).p(0).flex_none().tooltip(SETTINGS).child(icon("settings", 15))))
        .child(Button.new("sheet-new-space").flex().flex_none().size(narrow ? 23 : 26)
          .p(0).items_center().justify_center().rounded(6).border(1).border_color("#00000000")
          .text_color(t.muted).cursor_pointer().tab_stop(true).tooltip("New creation").accessibility_label("New creation")
          .hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.border_color(t.accent))
          .on_click(() => run("space.new")).child(icon("plus", 15))))
      .child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          if (this.revealedAt < 0) return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .when(openHeading, el => el.child(this.sectionHeading(t, "open", "Open")))
        .when(showOpenRows, el => el.children(spaceRows))
        .children(notices)
        .when(closedHeading, el => el.child(div().flex_none()
          .when(openHeading, head => head.mt(7).border_t(1).border_color(t.border))
          .child(this.sectionHeading(t, "closed", "Closed"))))
        .when(showClosedRows, el => el.children(dormant)));
  }

  agentList(t, narrow) {
    const grouped = groupedBySpace();
    const sort = this.button(t, "sheet-agent-sort", grouped ? "layers" : "clock",
      `Sort agents: ${grouped ? "Grouped by space" : "Priority"}`,
      () => openOverlay({ mod: "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }));
    return v_flex().size_full().min_h(0).text_size(13)
      .when(!narrow, el => el.child(this.heading(t, this.agentsTitle(t)).mx(8).mt(6).child(sort)))
      .when(!narrow && agents().length === 0, el => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
        .tooltip("Older versions and agents inside tmux may not report it.")
        .child("Agents show up here once they report their status.")))
      .child(v_flex().id("sheet-agents").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").children(this.agents.rows(t, narrow)))
      .when(narrow, el => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("sheet-agents-expand").text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }

  render() {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    if (this.serviceSettings) return this.serviceSettings.render(t);
    if (this.wickArchive) return this.wickArchive.render(t);
    if (this.wickDetail) return this.wickDetail.render(t);
    if (this.part === "observations") return this.observations?.render(t) ?? div().size_full();
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    switch (this.part) {
      case "observation-sidebar": return this.observationSidebar?.render(t, root, narrow) ?? div().size_full();
      case "wick-sidebar": return this.wickSidebar?.render(t, narrow) ?? div().size_full();
      case "top": return this.top(t, narrow, window()?.platform === "macos", width);
      case "foot": return this.footer(t, narrow);
      case "agents": return this.agents ? this.agentList(t, narrow) : div().size_full();
      default: return this.spaces ? this.spaceList(t, narrow, window()?.platform === "macos", width) : div().size_full();
    }
  }

  close() {
    this.closed = true;
    this.serviceSettings?.close();
    this.creationTimer?.cancel();
    this.creationPoll?.cancel();
    this.creationScope?.projects.cancel();
    this.creationScope = null;
    this.observationSidebar?.cancel();
    this.observations?.cancel();
    this.wickSidebar?.cancel();
    this.wickArchive?.cancel();
    this.wickDetail?.cancel();
  }
}
