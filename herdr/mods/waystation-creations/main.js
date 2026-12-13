// Modified for Waystation: local overlay target and Creations heading/action label.
import { View, div, image } from "gpui-kit";
import { Button, h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, keys, layout, machines, openOverlay, props, run, spaces, theme, updates, window } from "herdr";
import { AgentList, groupedBySpace } from "./agents.js";
import { iconScope } from "./cached-icons.js";
import { creationClient, layoutService, sameService } from "./creation-cli.js";
import { LinkedProjects } from "./linked-projects.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { observationClient } from "./observation-cli.js";
import { ObservationSidebar } from "./observation-sidebar.js";
import { Observations } from "./observations.js";
import { SpaceList } from "./spaces.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sectionIcon, sectionTitle, sidebarMode, rememberWidth, toggleSidebar } from "./sidebar.js";
import { WickDetail, WickSidebar } from "./wick-sidebar.js";

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    const persist = !checking();
    if (options?.wickDialog === true) {
      if (persist) this.wickDetail = new WickDetail(options, cx);
      return;
    }
    if (options?.observationDialog === true) {
      this.part = "observations";
      const service = persist && layoutService();
      const current = () => sameService(service, layoutService());
      if (service && sameService(service, options.waystationService)) {
        this.observations = new Observations(observationClient(service, current), {
          ...options, defaultProject: service.project ?? options.defaultProject, authorityCurrent: current,
        }, cx);
      }
      return;
    }
    this.part = options?.part ?? "spaces";
    if (this.part === "observation-sidebar") {
      if (persist) this.observationSidebar = new ObservationSidebar(cx);
    } else if (this.part === "wick-sidebar") {
      if (persist) this.wickSidebar = new WickSidebar(cx);
    } else if (this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist, known => this.creationScope?.projects?.invalidateUnavailableRoutes(known));
      this.scroll = ScrollHandle.new();
      this.foldedSections = new Set();
      if (persist) this.waitForCreationWindow(cx);
    } else if (this.part === "agents") {
      this.agents = new AgentList(cx, persist);
    }
  }

  waitForCreationWindow(cx) {
    this.creationTimer = cx.timer.after(150, cx => {
      if (!window()?.platform) {
        this.waitForCreationWindow(cx);
        return;
      }
      this.visitCreations(cx);
      this.creationTimer = cx.timer.every(1_000, cx => this.visitCreations(cx));
    });
  }

  visitCreations(cx) {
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
      scope.projects = new LinkedProjects(creationClient(service, scope.current), scope.current, () => iconScope(service), cx);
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
        .child(sectionIcon("cube", t.ansi3, narrow ? 13 : 16))
        .when(!narrow, el => el.child(sectionTitle(t, "Creations")))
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
    this.creationTimer?.cancel();
    this.creationScope?.projects.cancel();
    this.creationScope = null;
    this.observationSidebar?.cancel();
    this.observations?.cancel();
    this.wickSidebar?.cancel();
    this.wickDetail?.cancel();
  }
}
