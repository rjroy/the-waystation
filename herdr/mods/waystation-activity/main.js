import { View, div, image, svg } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { agents, focused, layout, machines, run, setAgentOrder, shared, spaces, terminals, theme } from "herdr";
import { activityRows, inPossibilities } from "./activity.js";
import { cachedSpaceIcons } from "./cached-icons.js";

const SIDEBAR = "sidebar";
const ACTIVITY = "agents";
const RAIL_LIMIT = 160;
const DEFAULT_WIDTH = 268;
const ICONS = "mods/workspace-chrome";
const SECTION_ICONS = "mods/waystation-activity/icons";
const HEADING_HEIGHT = 28;
const RAIL_ROW_HEIGHT = 28;
const RAIL_FOOTER_HEIGHT = 29;
const RAIL_TOP = 4;
const RAIL_SEPARATOR_MARGIN = 4;
const LIST_TOP = 5;
const LIST_BOTTOM = 8;
const SECTION_GAP = 7;
const SECTION_INSET = 5;
const SECTION_BORDER = 1;
const EMPTY_LINE_HEIGHT = 16;
const EMPTY_BOTTOM = 5;

const attention = row => row.status === "blocked" || row.status === "done";
const expandedRowHeight = row => attention(row) ? 40 : 36;
const foldKey = () => JSON.stringify(["activity.folded", shared("layout") ?? "waystation"]);

function layoutWeight(node) {
  if (!node || node.hidden || node.size?.px !== undefined) return null;
  const weight = node.size?.weight ?? 1;
  return Number.isFinite(weight) && weight > 0 ? weight : null;
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function expandSidebar() {
  const root = layout();
  const sidebar = findNode(root, SIDEBAR);
  if (!sidebar || sidebar.hidden || (sidebar.size?.px ?? DEFAULT_WIDTH) >= RAIL_LIMIT) return;
  // sheet-side owns the fold and saves expanded widths per layout.
  const widthKey = name => JSON.stringify(["sidebar.width", name]);
  const source = root.cloned_from?.name;
  const width = [
    shared(widthKey(shared("layout") ?? "waystation")),
    source ? shared(widthKey(source)) : null,
    shared("sidebar.width"),
  ].find(value => typeof value === "number" && value >= RAIL_LIMIT);
  run("layout.resize", { id: SIDEBAR, px: width ?? DEFAULT_WIDTH });
}

function sidebarWidth(root = layout()) {
  return findNode(root, SIDEBAR)?.size?.px ?? DEFAULT_WIDTH;
}

function fixedNeighborHeight(root) {
  return ["observations", "wick"].reduce((height, id) => {
    const panel = findNode(root, id);
    return height + (panel?.hidden ? 0 : panel?.size?.px ?? 0);
  }, 0);
}

function snapshot(folded, allSpaces = spaces()) {
  return activityRows(agents(), terminals(), allSpaces, machines(), focused()?.agent, folded);
}

function activate(address, pinned) {
  // The model may have changed since paint (including a remote disconnect).
  const current = snapshot(sidebarWidth() < RAIL_LIMIT).find(row => row.address === address);
  if (!current) return;
  if (pinned !== undefined) {
    if ((current.pane || current.pinned) && current.pinned !== pinned) run("terminal.pin", { terminal: address, pinned });
    return;
  }
  run(current.pane ? "pane.focus" : "terminal.peek", { terminal: address });
}

function statusColor(t, status) {
  return (status === "blocked" ? t.blocked : status === "done" ? t.done :
    status === "idle" ? t.idle ?? t.muted : t.working) ?? t.accent;
}

function marker(t, status, compact = false) {
  const color = statusColor(t, status);
  const mark = status === "blocked"
    ? div().w(3).h(compact ? 8 : 11).rounded(2).bg(color)
    : div().size(7).rounded_full()
      .when(status === "done", el => el.bg(color))
      .when(status === "working", el => el.border(1.5).border_color(color))
      .when(status === "idle", el => el.border(1.5).border_color(t.idle ?? t.muted));
  return h_flex().w(10).h(compact ? 8 : 16).flex_none().items_center().justify_center().child(mark);
}

function projectMarker(t, status, path, rail = false) {
  return h_flex().size(rail ? 18 : 20).rounded(5).flex_none()
    .items_center().justify_center().border(1).border_color(statusColor(t, status))
    .child(image(path).size(rail ? 14 : 16).flex_none());
}

function button(t, id, label, action, selected = false) {
  return Button.new(id).flex().items_center().rounded(6).cursor_pointer().tab_stop(true)
    .border(1).border_color("#00000000").bg(selected ? t.selected : t.chrome)
    .hover(el => el.bg(t.hover)).focus(el => el.border_color(t.accent))
    .accessibility_label(label).tooltip(label).on_click(action);
}

function expandedRow(t, row, narrow, art) {
  const subtitle = h_flex().w_full().min_w(0).gap(4).text_size(11.5).line_height("15px").text_color(t.muted);
  if (row.status === "working") {
    const context = narrow ? [row.spaceName, row.harness].filter(Boolean).join(" · ") : row.context;
    subtitle.child(div().min_w(0).truncate().child(context || "Working"));
  } else {
    subtitle
      .child(div().flex_none().child(row.reason))
      .when(Boolean(row.spaceName), el => el.child(div().min_w(0).truncate().child(`· ${row.spaceName}`)));
  }
  const title = h_flex().w_full().min_w(0).gap(5).items_center()
    .child(div().flex_1().min_w(0).truncate().text_size(13.5).line_height("17px")
      .font_semibold().text_color(t.foreground).child(row.title))
    .when(Boolean(row.detail), el => el.child(div().max_w(narrow ? 32 : 58).flex_none()
      .truncate().text_size(10.5).text_color(t.muted).child(row.detail)));
  const open = button(t, `waystation-agent-${row.address}`, row.label, () => activate(row.address), row.focused)
    .flex_1().min_w(0).h_full().px(narrow ? 4 : 7).gap(6).justify_start()
    .child(art ? projectMarker(t, row.status, art) : marker(t, row.status))
    .child(v_flex().flex_1().min_w(0).child(title).child(subtitle));

  const line = h_flex().w_full().h(expandedRowHeight(row)).gap(1).flex_none().items_center().child(open);
  if (row.pane || row.pinned) {
    const label = row.pinned ? "Unpin" : "Pin";
    line.child(button(t, `waystation-pin-${row.address}`, `${label}: ${row.title}`, () => activate(row.address, !row.pinned))
      .w(narrow ? 22 : 25).h(28).flex_none().justify_center()
      .text_color(row.pinned ? t.accent : t.muted)
      .child(svg(`${ICONS}/${row.pinned ? "pin-off" : "pin"}.svg`).size(13)));
  }
  return line;
}

function railRow(t, row, index, art) {
  const program = row.program;
  const icon = art ? null : program?.icon
    ? (program.tint ? svg(program.icon).size(14).text_color(t.foreground) : image(program.icon).size(14))
    : div().text_color(t.muted).text_size(11).child(String(index + 1));
  const open = button(t, `waystation-agent-${row.address}`, row.label, () => activate(row.address), row.focused)
    .h(RAIL_ROW_HEIGHT).justify_center();
  const line = h_flex().flex_none().items_center().justify_center();
  if (row.pinned) {
    open.w(21).p(0).gap(0).flex_col();
    if (art) open.child(projectMarker(t, row.status, art, true));
    else open.child(icon).child(marker(t, row.status, true));
    return line.gap(1)
      .child(open)
      .child(button(t, `waystation-pin-${row.address}`, `Unpin: ${row.title} · ${row.address}`,
        () => activate(row.address, false))
        .w(18).h(RAIL_ROW_HEIGHT).p(0).justify_center().text_color(t.accent)
        .child(svg(`${ICONS}/pin-off.svg`).size(12)));
  }
  if (art) return line.child(open.w(36).p(0).child(projectMarker(t, row.status, art, true)));
  return line.child(open.w(36).px(2).gap(2)
    .child(h_flex().w(14).flex_none().justify_center().child(icon))
    .child(marker(t, row.status)));
}

function sectionControl(t, group, collapsed, toggle, rail, narrow) {
  const { id, title, rows, glyph, accent } = group;
  const count = rows.length;
  const label = `${collapsed ? "Expand" : "Collapse"} ${title} · ${count}`;
  const chevron = svg(`${ICONS}/chevron-${collapsed ? "right" : "down"}.svg`).size(rail ? 9 : 11)
    .flex_none().text_color(t.dim);
  const sectionIcon = svg(`${SECTION_ICONS}/${glyph}.svg`).size(rail ? 11 : 16).flex_none().text_color(accent);
  const control = button(t, `waystation-activity-fold-${id}`, label, toggle).flex_none().h(HEADING_HEIGHT);
  if (rail) {
    return h_flex().flex_none().justify_center().child(control.w(40).p(0).gap(1).justify_center()
      .child(sectionIcon)
      .child(div().text_size(10).text_color(t.muted).child(count > 99 ? "99+" : String(count)))
      .child(chevron));
  }
  return control.w_full().min_w(0).px(narrow ? 5 : 8).gap(6)
    .child(sectionIcon)
    .child(div().flex_1().min_w(0).truncate().text_size(14).font_bold().text_color(t.foreground).child(title))
    .child(div().flex_none().text_size(12).text_color(t.muted).child(String(count)))
    .child(chevron);
}

function sectionRows(rows, collapsed, renderRow) {
  return rows.flatMap((row, index) => collapsed && !row.pinned ? [] : [renderRow(row, index)]);
}

function section(t, group, collapsed, toggle, narrow, iconFor) {
  const { rows, empty } = group;
  return v_flex().flex_none()
    .when(group.id === "possibilities", el => el.border_t(SECTION_BORDER).border_color(t.border).pt(SECTION_INSET))
    .child(sectionControl(t, group, collapsed, toggle, false, narrow))
    .when(!collapsed && rows.length === 0, el => el.child(div().px(narrow ? 5 : 8).pb(EMPTY_BOTTOM)
      .text_size(11.5).line_height(`${EMPTY_LINE_HEIGHT}px`).text_color(t.muted).child(empty)))
    .children(sectionRows(rows, collapsed, row => expandedRow(t, row, narrow, iconFor(row))));
}

function listHeights(sections, rail, idleCount) {
  const rowHeight = rail ? () => RAIL_ROW_HEIGHT : expandedRowHeight;
  let compact = sections.length * HEADING_HEIGHT + (rail
    ? RAIL_TOP + RAIL_FOOTER_HEIGHT + idleCount * RAIL_ROW_HEIGHT + (idleCount ? 1 + 2 * RAIL_SEPARATOR_MARGIN : 0)
    : LIST_TOP + LIST_BOTTOM + SECTION_GAP + SECTION_INSET + SECTION_BORDER);
  const bodies = sections.map(({ id, rows }) => {
    let body = !rail && !rows.length ? EMPTY_LINE_HEIGHT + EMPTY_BOTTOM : 0;
    for (const row of rows) {
      if (row.pinned) compact += rowHeight(row);
      else body += rowHeight(row);
    }
    return { id, body };
  });
  return { compact, bodies };
}

function foldedHeight(model, folds, expanded, min) {
  const compact = Math.max(min, model.compact);
  const total = model.bodies.reduce((height, { body }) => height + body, 0);
  const open = model.bodies.filter(({ id }) => !folds.has(id));
  const openHeight = open.reduce((height, { body }) => height + body, 0);
  // Reserve the visible rows before dividing any original spare height
  // between the lists. If they do not all fit, keep the original scroll area.
  const spare = Math.max(0, expanded - compact - total);
  const share = open.length / model.bodies.length;
  return Math.min(expanded, compact + openHeight + spare * share);
}

export default class WaystationActivity extends View {
  sectionFolds() {
    const key = foldKey();
    if (key !== this.foldKey) {
      this.foldKey = key;
      this.heightKey = JSON.stringify(["activity.expanded-weight", key]);
      this.measurement = undefined;
      this.appliedGeometry = undefined;
      this.lastResize = undefined;
      let saved;
      try { saved = JSON.parse(localStorage.getItem(key) ?? "[]"); } catch {}
      this.foldedSections = new Set(Array.isArray(saved) ? saved : []);
      let weight;
      try { weight = Number(localStorage.getItem(this.heightKey)); } catch {}
      this.expandedWeight = Number.isFinite(weight) && weight > 0 ? weight : null;
    }
    return this.foldedSections;
  }

  rememberWeight(weight) {
    this.expandedWeight = weight;
    try {
      if (weight) localStorage.setItem(this.heightKey, String(weight));
      else localStorage.removeItem(this.heightKey);
    } catch {}
  }

  measure(key, height, activityWeight, spacesWeight, fixedHeight) {
    if (key !== this.foldKey || !activityWeight || !spacesWeight || height <= 0) return;
    const viewport = globalThis.window?.viewport_size?.()?.height;
    const previous = this.measurement;
    this.measurement = { height, activityWeight, spacesWeight, viewport, fixedHeight };
    // The fixed panels can change the pair's budget without a window resize.
    // A drag between Activity and Creations only changes their relative share.
    const budgetChanged = !previous || previous.viewport !== viewport || previous.fixedHeight !== fixedHeight ||
      (viewport === undefined && previous.activityWeight === activityWeight && previous.spacesWeight === spacesWeight);
    if (budgetChanged || !this.foldedSections.size) this.syncHeight();
  }

  syncHeight() {
    const model = this.heightModel;
    if (!model || model.key !== this.foldKey || model.key !== foldKey()) return;
    const folded = model.bodies.some(({ id }) => this.foldedSections.has(id));
    if (!folded && !this.expandedWeight) return;
    const root = layout();
    if (findNode(root, SIDEBAR)?.hidden || model.rail !== (sidebarWidth(root) < RAIL_LIMIT)) return;
    const panel = findNode(root, ACTIVITY);
    const current = layoutWeight(panel);
    const above = layoutWeight(findNode(root, "spaces"));
    if (!current || !above) return;
    let weight;
    if (folded) {
      const measured = this.measurement;
      if (!measured) return;
      if (!this.expandedWeight) this.rememberWeight(current);
      // Both blocks must stay weighted. With fixed Activity, Herdr would
      // move the wrong block when dragging the divider above Observations.
      const budget = measured.height * (measured.activityWeight + measured.spacesWeight) / measured.activityWeight;
      const expanded = budget * this.expandedWeight / (this.expandedWeight + above);
      const px = foldedHeight(model, this.foldedSections, expanded, panel.min ?? 0);
      weight = px === expanded ? this.expandedWeight : above * px / (budget - px);
      this.appliedGeometry = model.geometry;
      // Native measurement may be rounded to a pixel.
      const currentHeight = budget * current / (current + above);
      if (Math.abs(px - currentHeight) < 1 && current <= this.expandedWeight) return;
    } else {
      weight = this.expandedWeight;
      if (current === weight) {
        this.rememberWeight(null);
        this.lastResize = undefined;
        return;
      }
    }

    if (current === weight || this.lastResize === weight) return;
    this.lastResize = weight;
    run("layout.resize", { id: ACTIVITY, weight });
  }

  toggleSection(id, cx) {
    const sections = this.sectionFolds();
    if (sections.has(id)) sections.delete(id);
    else sections.add(id);
    try { localStorage.setItem(this.foldKey, JSON.stringify([...sections])); } catch {}
    this.lastResize = undefined;
    this.syncHeight();
    cx.notify();
  }

  render() {
    const t = theme();
    const layoutRoot = layout();
    const width = sidebarWidth(layoutRoot);
    const folded = width < RAIL_LIMIT;
    const allSpaces = spaces();
    const rows = snapshot(folded, allSpaces);
    const spaceIcon = cachedSpaceIcons(layoutRoot, allSpaces, findNode);
    const iconFor = row => spaceIcon(row.ownerSpace, row.ownerMachine);
    setAgentOrder(rows.map(row => row.address));

    const ready = rows.filter(attention);
    const possibilities = rows.filter(inPossibilities);
    const sections = [
      { id: "ready", title: "Ready for you", rows: ready, glyph: "inbox", accent: t.ansi4,
        empty: "Nothing needs your attention.", start: 0 },
      { id: "possibilities", title: "Possibilities", rows: possibilities, glyph: "play", accent: t.ansi5,
        empty: "No agents working.", start: ready.length },
    ];
    const collapsed = this.sectionFolds();
    const key = this.foldKey;
    const idleStart = ready.length + possibilities.length;
    const heights = listHeights(sections, folded, rows.length - idleStart);
    const geometry = JSON.stringify([folded, heights, sections.map(({ id }) => collapsed.has(id))]);
    this.heightModel = { key, rail: folded, geometry, ...heights };
    const toggle = id => (_e, cx) => this.toggleSection(id, cx);
    const scroll = v_flex().id("waystation-activity-scroll").flex_1().min_h(0)
      .overflow_y_scrollbar().mode("hover");
    const content = v_flex().id("waystation-activity-content").flex_none()
      .on_size_change(() => {
        if (key === this.foldKey && this.appliedGeometry !== geometry) this.syncHeight();
      });
    const activityWeight = layoutWeight(findNode(layoutRoot, ACTIVITY));
    const spacesWeight = layoutWeight(findNode(layoutRoot, "spaces"));
    const fixedHeight = fixedNeighborHeight(layoutRoot);
    const root = v_flex().id(key).size_full().min_h(0).bg(t.chrome)
      .on_size_change(({ height }) => this.measure(key, height, activityWeight, spacesWeight, fixedHeight));
    if (folded) {
      const activity = sections.flatMap(group => {
        const closed = collapsed.has(group.id);
        if (!group.rows.length && !closed) return [];
        const head = sectionControl(t, group, closed, toggle(group.id), true, true);
        return [head, ...sectionRows(group.rows, closed, (row, index) => railRow(t, row, group.start + index, iconFor(row)))];
      });
      const idle = rows.slice(idleStart);
      content.pt(RAIL_TOP).children(activity)
        .when(activity.length > 0 && idle.length > 0,
          el => el.child(div().h(1).mx(9).my(RAIL_SEPARATOR_MARGIN).flex_none().bg(t.border)))
        .children(idle.map((row, index) => railRow(t, row, idleStart + index, iconFor(row))));
      return root.child(scroll.child(content)).child(h_flex().h(RAIL_FOOTER_HEIGHT).flex_none().items_center().justify_center().child(
        button(t, "waystation-expand-sidebar", "Expand sidebar", expandSidebar)
          .size(24).justify_center().text_color(t.muted).child(svg(`${ICONS}/sidebar.svg`).size(14))));
    }

    const narrow = width < 210;
    content.px(narrow ? 5 : 8).pt(LIST_TOP).pb(LIST_BOTTOM).gap(SECTION_GAP)
      .children(sections.map(group => section(t, group, collapsed.has(group.id), toggle(group.id), narrow, iconFor)));
    return root.child(scroll.child(content));
  }
}
