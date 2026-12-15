import { div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { layout, openOverlay, shared, window } from "herdr";
import { cachedProjectIcons } from "./cached-icons.js";
import { creationClient, layoutService, projectName, sameService, supportedPlatform } from "./creation-cli.js";
import { focusedCheckout, verifyObservationCheckout } from "./linked-projects.js";
import { icon } from "./menus.js";
import { observationClient, observationDiagnostic, observationFailure } from "./observation-cli.js";
import { displayText, OBSERVATIONS_CHANGED } from "./observations.js";
import { findNode, PANEL_HEADER, previewArt, previewArtSlot, sectionIcon, sectionTitle, SidebarPanelHeight } from "./sidebar.js";

const BLOCK = "observations";
const DEFAULT_HEIGHT = 168;
const ROW_HEIGHT = 32;
const LIST_BOTTOM = 4;
const REFRESH_INTERVAL = 30_000;

const visible = root => !findNode(root, "sidebar")?.hidden && !findNode(root, BLOCK)?.hidden;
const active = win => supportedPlatform(win?.platform) && win.active !== false && win.visible !== false;

function button(t, id, label, handler) {
  return Button.new(id).flex().h(25).flex_none().min_w(0).items_center().rounded(6).border(1)
    .border_color("#00000000").text_color(t.muted).accessibility_label(label).tooltip(label)
    .disabled(!handler).tab_stop(Boolean(handler))
    .when(Boolean(handler), el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
      .focus(s => s.border_color(t.accent)).on_click((_e, cx) => handler(cx)));
}

export class ObservationSidebar {
  constructor(cx, preferenceReady = () => true) {
    this.height = new SidebarPanelHeight(BLOCK, DEFAULT_HEIGHT, ROW_HEIGHT + LIST_BOTTOM);
    this.authority = null;
    this.preferenceReady = preferenceReady;
    this.visit(cx);
    // The shared marker handles writes from the dialog. A low-rate refresh
    // also picks up authority changes made outside this window.
    this.timer = cx.timer.every(1_000, cx => this.visit(cx));
  }

  visit(cx) {
    if (this.closed) return;
    if (!active(window())) { this.wasActive = false; return; }
    const root = layout();
    if (!visible(root)) { this.wasActive = false; return; }
    this.height.sync(findNode(root, BLOCK));
    if (!this.preferenceReady()) return;
    const authority = layoutService(root);
    if (!sameService(authority, this.authority)) {
      this.authority = authority;
      this.scope = null;
      if (authority) {
        const scope = { authority };
        scope.cli = observationClient(authority, () => this.isCurrent(scope));
        this.scope = scope;
      }
      if (this.capture) {
        this.capture.deadline.cancel();
        observationDiagnostic("add", "checkout.verify", "scope-changed", this.capture.started, "info");
      }
      this.capture = null;
      cx.notify();
    }
    const visiting = !this.wasActive;
    this.wasActive = true;
    const scope = this.scope;
    if (scope && (visiting || scope.marker !== shared(OBSERVATIONS_CHANGED) ||
        scope.lastRead === undefined || Date.now() - scope.lastRead >= REFRESH_INTERVAL)) this.refresh(scope, cx);
  }

  isCurrent(scope, root = layout()) {
    return !this.closed && this.scope === scope && visible(root) &&
      sameService(scope.authority, layoutService(root));
  }

  reportDiscard(action, operation, scope, started, root) {
    if (this.closed) return;
    const category = this.scope === scope && sameService(scope.authority, layoutService(root))
      ? "panel-hidden" : "scope-changed";
    observationDiagnostic(action, operation, category, started, "info");
  }

  refresh(scope, cx, action = "refresh") {
    if (scope.loading || !this.isCurrent(scope) || !active(window())) return;
    const marker = shared(OBSERVATIONS_CHANGED);
    const started = Date.now();
    const hadError = scope.error;
    scope.loading = true;
    scope.error = false;
    cx.notify();
    cx.spawn(async cx => {
      let result, failure;
      try { result = await scope.cli.overviewWithNames(); }
      catch (error) { failure = observationFailure(error, "observation.overview"); }
      scope.loading = false;
      const root = layout();
      if (!this.isCurrent(scope, root)) {
        this.reportDiscard(action, "observation.overview", scope, started, root);
        return;
      }
      if (marker !== shared(OBSERVATIONS_CHANGED) && active(window())) {
        if (failure) observationDiagnostic(action, failure.operation, failure.category, started);
        else observationDiagnostic(action, "observation.overview", "superseded", started, "info");
        this.refresh(scope, cx);
        return;
      }
      scope.marker = marker;
      scope.lastRead = Date.now();
      if (!failure) {
        if (result.total === 0 && (scope.result?.total !== 0 || hadError)) {
          observationDiagnostic(action, "observation.overview", "empty", started, "info");
        }
        scope.result = { total: result.total, rows: result.rows.map(row => ({
          ...row, projectName: projectName(result.projectNames, row.project),
          title: displayText(row.name).replaceAll("\n", " · ").trim(),
        })) };
      } else {
        scope.error = true;
        observationDiagnostic(action, failure.operation, failure.category, started);
      }
      cx.notify();
    });
  }

  open(scope, target = {}) {
    if (!this.isCurrent(scope) || !active(window()) || this.capture) return;
    // Keep Herdr from closing on backdrop presses before the dialog can check its draft.
    openOverlay({ mod: "waystation-creations", kind: "dialog", modal: true, width: 560, height: 440,
      props: { observationDialog: true, waystationService: scope.authority, ...target } });
  }

  add(scope, cx) {
    if (!this.isCurrent(scope) || !active(window()) || this.capture) return;
    if (scope.authority.project) { this.open(scope); return; }
    const choice = focusedCheckout();
    if (!choice) { this.open(scope); return; }
    const request = { started: Date.now() };
    this.capture = request;
    const finish = ({ project, operation, category, level }, cx) => {
      if (this.capture !== request) return;
      this.capture = null;
      request.deadline.cancel();
      cx.notify();
      const root = layout();
      if (!this.isCurrent(scope, root)) {
        this.reportDiscard("add", "checkout.verify", scope, request.started, root);
        return;
      }
      if (category) observationDiagnostic("add", operation, category, request.started, level);
      this.open(scope, project ? { defaultProject: project } : {});
    };
    request.deadline = cx.timer.after(3_500, cx => finish({ operation: "checkout.verify", category: "deadline" }, cx));
    cx.notify();
    const pending = () => this.capture === request && this.isCurrent(scope);
    cx.spawn(async cx => {
      let outcome;
      try {
        const cli = creationClient(scope.authority, pending);
        outcome = await verifyObservationCheckout(cli, choice, pending);
      } catch (error) {
        outcome = observationFailure(error, "checkout.verify");
      }
      finish(outcome, cx);
    });
  }

  cancel() {
    this.closed = true;
    this.timer.cancel();
    this.height.persist();
    this.capture?.deadline.cancel();
    this.capture = null;
  }

  toggleHeight() {
    const root = layout();
    if (visible(root)) this.height.toggle(findNode(root, BLOCK));
  }

  row(t, scope, row, narrow, art) {
    const { title, project, projectName, id } = row;
    const creation = projectName ?? project;
    const label = `${title} · ${creation}`;
    const item = button(t, `observation-preview-${row.id}`, label, () => {
      if (scope.result?.rows.includes(row)) this.open(scope, { project, id, ...(projectName ? { projectName } : {}) });
    }).on_mouse_down("right", (_e, cx) => {
      if (!this.isCurrent(scope) || !active(window()) || !scope.result?.rows.includes(row)) return;
      cx.stop_propagation();
      openOverlay({ mod: "waystation-creations", kind: "popup", width: 216, height: 41,
        props: { menu: "observation", id: row.id, waystationService: scope.authority } });
    });
    if (narrow) return item.w(36).h(28).justify_center()
      .when(Boolean(art), el => el.child(previewArt(art)))
      .when(!art, el => el.gap(4).child(icon("file-text", 13))
        .child(div().text_size(10.5).child([...creation][0].toUpperCase())));
    return item.h(ROW_HEIGHT).w_full().px(7).justify_start()
      .when(Boolean(art), el => el.gap(6).child(previewArtSlot(art)))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(13).line_height("16px").text_color(t.foreground).child(title))
        .child(div().truncate().text_size(11.5).line_height("14px").text_color(t.muted).child(creation)));
  }

  render(t, root, narrow) {
    // Drop cached rows even if the timer has not visited the changed layout.
    if (this.scope && !sameService(this.scope.authority, layoutService(root))) {
      this.scope = null;
      this.authority = null;
    }
    const block = findNode(root, BLOCK);
    this.height.observe(block);
    const collapsed = this.height.collapsed(block);
    const scope = this.scope && this.isCurrent(this.scope, root) ? this.scope : null;
    const foldLabel = collapsed ? "Expand observations" : "Collapse observations";
    const fold = button(t, "observations-fold", foldLabel,
      !collapsed || this.height.canExpand(block) ? () => this.toggleHeight() : null)
      .justify_center().p(0).gap(narrow ? 1 : 7)
      .child(sectionIcon("binoculars", t.ansi14, narrow ? 12 : 16))
      .when(narrow, el => el.w(scope ? 23 : 36))
      .when(!narrow, el => el.flex_1().px(7)
        .child(sectionTitle(t, "Observations"))
        .when(scope?.result !== undefined, el => el.child(div().flex_none().text_size(12)
          .text_color(t.muted).child(String(scope.result.total)))))
      .child(icon(collapsed ? "chevron-right" : "chevron-down", narrow ? 8 : 11));
    const header = h_flex().h(PANEL_HEADER).flex_none().gap(narrow ? 0 : 1)
      .items_center().justify_center().px(narrow ? 0 : 8).child(fold);
    if (scope) {
      const add = button(t, "observations-add", "+ Observation", this.capture ? null : cx => this.add(scope, cx))
        .w(narrow ? 20 : 27).p(0).justify_center().child(icon("plus", narrow ? 13 : 15));
      if (this.capture) add.tooltip("Checking current checkout…");
      header.child(add);
    }

    const panel = v_flex().size_full().min_h(0).bg(t.chrome).child(header);
    if (collapsed) return panel;
    const list = v_flex().id("observations-overview").flex_1().min_h(0)
      .px(narrow ? 0 : 8).pb(LIST_BOTTOM).overflow_y_scrollbar().mode("hover");
    const message = (text, color = t.muted) => div().px(6).py(3)
      .text_size(11.5).line_height("16px").text_color(color).child(text);
    if (narrow) list.items_center();
    if (!scope) {
      if (!narrow) list.child(message(this.preferenceReady()
        ? "Observations aren’t enabled on this device." : "Reading Waystation settings…"));
    } else {
      if (scope.error) {
        if (!narrow) list.child(message(scope.result ? "Couldn’t refresh observations." : "Couldn’t load observations.", t.blocked));
        const retry = button(t, "observations-retry", "Retry observations", cx => this.refresh(scope, cx, "refresh-retry"));
        list.child(narrow ? retry.w(36).justify_center().text_size(10.5).child("Retry") : retry.px(6).child("Retry"));
      } else if (!scope.result) {
        if (!narrow) list.child(message("Loading observations…"));
      } else if (scope.result.total === 0 && !narrow) list.child(message("No unresolved observations."));
      if (scope.result) {
        const projectIcon = cachedProjectIcons(scope.authority);
        for (const [index, row] of scope.result.rows.entries()) {
          if (index && !narrow) list.child(div().h(1).mx(7).flex_none().bg(t.border));
          list.child(this.row(t, scope, row, narrow, projectIcon(row.project)));
        }
      }
    }
    if (scope?.result && scope.result.total > scope.result.rows.length) {
      const all = button(t, "observations-browse", "Browse all observations", () => this.open(scope))
        .h(24).justify_center().px(4).text_size(11.5)
        .child(narrow ? icon("file-text", 13) : `Browse all ${scope.result.total}`);
      list.child(h_flex().flex_none().justify_center().child(all));
    }
    return panel.child(list);
  }
}
