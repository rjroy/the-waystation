import { View, div, image, svg } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { agents, focused, layout, machines, run, setAgentOrder, shared, spaces, terminals, theme } from "herdr";
import { activityRows } from "./activity.js";

const SIDEBAR = "sidebar";
const RAIL_LIMIT = 160;
const DEFAULT_WIDTH = 268;
const ICONS = "mods/workspace-chrome";

function findSidebar(node) {
  if (node?.id === SIDEBAR) return node;
  for (const child of node?.children ?? []) {
    const found = findSidebar(child);
    if (found) return found;
  }
  return null;
}

function expandSidebar() {
  const root = layout();
  const sidebar = findSidebar(root);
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

function sidebarWidth() {
  return findSidebar(layout())?.size?.px ?? DEFAULT_WIDTH;
}

function snapshot(folded) {
  return activityRows(agents(), terminals(), spaces(), machines(), focused()?.agent, folded);
}

function activate(address, pinned) {
  // The model may have changed since paint (including a remote disconnect).
  const current = snapshot(sidebarWidth() < RAIL_LIMIT).find(row => row.address === address);
  if (!current) return;
  if (pinned !== undefined) {
    if (current.pane && current.pinned !== pinned) run("terminal.pin", { terminal: address, pinned });
    return;
  }
  run(current.pane ? "pane.focus" : "terminal.peek", { terminal: address });
}

function statusColor(t, status) {
  return (status === "blocked" ? t.blocked : status === "done" ? t.done : t.working) ?? t.accent;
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

function button(t, id, label, action, selected = false) {
  return Button.new(id).flex().items_center().rounded(6).cursor_pointer().tab_stop(true)
    .border(1).border_color("#00000000").bg(selected ? t.selected : t.chrome)
    .hover(el => el.bg(t.hover)).focus(el => el.border_color(t.accent))
    .accessibility_label(label).tooltip(label).on_click(action);
}

function expandedRow(t, row, narrow) {
  const subtitle = h_flex().w_full().min_w(0).gap(4).text_size(11.5).line_height("15px").text_color(t.muted);
  if (row.status === "working") {
    const context = narrow ? [row.spaceName, row.harness].filter(Boolean).join(" · ") : row.context;
    subtitle.child(div().min_w(0).truncate().child(context || "Working"));
  } else {
    subtitle
      .when(Boolean(row.spaceName), el => el.child(div().min_w(0).truncate().child(row.spaceName)))
      .child(div().flex_none().child(row.spaceName ? `· ${row.reason}` : row.reason));
  }
  const title = h_flex().w_full().min_w(0).gap(5).items_center()
    .child(div().flex_1().min_w(0).truncate().text_size(13.5).line_height("17px")
      .font_semibold().text_color(t.foreground).child(row.title))
    .when(Boolean(row.detail), el => el.child(div().max_w(narrow ? 32 : 58).flex_none()
      .truncate().text_size(10.5).text_color(t.muted).child(row.detail)));
  const open = button(t, `waystation-agent-${row.address}`, row.label, () => activate(row.address), row.focused)
    .flex_1().min_w(0).h_full().px(narrow ? 4 : 7).gap(6).justify_start()
    .child(marker(t, row.status))
    .child(v_flex().flex_1().min_w(0).child(title).child(subtitle));

  const line = h_flex().w_full().h(40).gap(1).flex_none().items_center().child(open);
  if (row.pane) {
    const label = row.pinned ? "Unpin" : "Pin";
    line.child(button(t, `waystation-pin-${row.address}`, `${label}: ${row.title}`, () => activate(row.address, !row.pinned))
      .w(narrow ? 22 : 25).h(28).flex_none().justify_center()
      .text_color(row.pinned ? t.accent : t.muted)
      .child(svg(`${ICONS}/${row.pinned ? "pin-off" : "pin"}.svg`).size(13)));
  }
  return line;
}

function railRow(t, row, index) {
  const program = row.program;
  const icon = program?.icon
    ? (program.tint ? svg(program.icon).size(14).text_color(t.foreground) : image(program.icon).size(14))
    : div().text_color(t.muted).text_size(11).child(String(index + 1));
  const open = button(t, `waystation-agent-${row.address}`, row.label, () => activate(row.address), row.focused)
    .h(28).justify_center();
  const line = h_flex().flex_none().items_center().justify_center();
  if (row.pinned) {
    return line.gap(1)
      .child(open.w(21).p(0).gap(0).flex_col().child(icon).child(marker(t, row.status, true)))
      .child(button(t, `waystation-pin-${row.address}`, `Unpin: ${row.title} · ${row.address}`,
        () => activate(row.address, false))
        .w(18).h(28).p(0).justify_center().text_color(t.accent)
        .child(svg(`${ICONS}/pin-off.svg`).size(12)));
  }
  return line.child(open.w(36).px(2).gap(2)
    .child(h_flex().w(14).flex_none().justify_center().child(icon))
    .child(marker(t, row.status)));
}

function section(t, title, rows, empty, narrow) {
  return v_flex().flex_none()
    .child(h_flex().h(25).px(narrow ? 5 : 8).items_center().justify_between()
      .child(div().text_size(12).font_semibold().text_color(t.foreground).child(title))
      .child(div().text_size(11.5).text_color(t.muted).child(String(rows.length))))
    .when(rows.length === 0, el => el.child(div().px(narrow ? 5 : 8).pb(5)
      .text_size(11.5).line_height("16px").text_color(t.muted).child(empty)))
    .children(rows.map(row => expandedRow(t, row, narrow)));
}

export default class WaystationActivity extends View {
  render() {
    const t = theme();
    const width = sidebarWidth();
    const folded = width < RAIL_LIMIT;
    const rows = snapshot(folded);
    setAgentOrder(rows.map(row => row.address));

    const ready = rows.filter(row => row.status === "blocked" || row.status === "done");
    const working = rows.filter(row => row.status === "working");
    const scroll = v_flex().id("waystation-activity-scroll").flex_1().min_h(0)
      .overflow_y_scrollbar().mode("hover");
    const root = v_flex().size_full().min_h(0).bg(t.chrome);
    if (folded) {
      const background = rows.slice(ready.length);
      scroll.pt(4).children(ready.map((row, index) => railRow(t, row, index)))
        .when(ready.length > 0 && background.length > 0,
          el => el.child(div().h(1).mx(9).my(4).flex_none().bg(t.border)))
        .children(background.map((row, index) => railRow(t, row, ready.length + index)));
      return root.child(scroll).child(h_flex().h(29).flex_none().items_center().justify_center().child(
        button(t, "waystation-expand-sidebar", "Expand sidebar", expandSidebar)
          .size(24).justify_center().text_color(t.muted).child(svg(`${ICONS}/sidebar.svg`).size(14))));
    }

    const narrow = width < 210;
    scroll.px(narrow ? 5 : 8).pt(5).pb(8).gap(7)
      .child(section(t, "Ready for you", ready, "Nothing needs your attention.", narrow))
      .child(section(t, "Possibilities", working, "No agents working.", narrow));
    return root.child(scroll);
  }
}
