import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, layoutOptions, run, setShared, shared, window } from "herdr";

export const SIDEBAR = { id: "sidebar" };
export const DEFAULT_SIDEBAR_WIDTH = 268;
export const expanded = width => typeof width === "number" && width >= 160;
export const railWidth = () => window()?.platform === "macos" ? 76 : 44;
export const sidebarMode = () => layoutOptions().sidebar_button === "hide" ? "hide" : "rail";
export const sidebarWidthKey = (name = shared("layout")) => JSON.stringify(["sidebar.width", name]);
export const resizeSidebar = px => run("layout.resize", { ...SIDEBAR, px });
// A hidden sidebar leaves the sheet at the window's edge, so a margin takes its place.
// Both changes go out together: one resize for the terminals, not two.
const MARGIN = { id: "sheet-left-margin" };
export const hideSidebar = () => { run("layout.hide", SIDEBAR); run("layout.show", MARGIN); };
export const showSidebar = () => { run("layout.show", SIDEBAR); run("layout.hide", MARGIN); };

export function rememberWidth(root, sidebar) {
  if (!sidebar || (!sidebar.hidden && expanded(sidebar.size?.px))) return;
  const key = sidebarWidthKey();
  if (expanded(shared(key))) return;
  const source = root?.cloned_from?.name;
  const inherited = [
    sidebar.size?.px,
    source ? shared(sidebarWidthKey(source)) : null,
    shared("sidebar.width"),
  ].find(expanded);
  if (inherited !== undefined) setShared(key, inherited);
}

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export const sectionIcon = (name, color, size = 16) =>
  svg(`mods/waystation-creations/icons/${name}.svg`).size(size).flex_none().text_color(color);

export const sectionTitle = (t, title) => div().flex_1().min_w(0).truncate()
  .text_size(14).font_bold().text_color(t.foreground).child(title);

export const previewArt = path => image(path).size(16).flex_none();
export const previewArtSlot = path => h_flex().size(18).flex_none()
  .items_center().justify_center().child(previewArt(path));

export const PANEL_HEADER = 32;

export class SidebarPanelHeight {
  constructor(id, defaultHeight, minBodyHeight) {
    this.id = id;
    this.defaultHeight = defaultHeight;
    this.minBodyHeight = minBodyHeight;
    this.pending = new Map();
  }

  bounds(node) {
    const folded = node?.min ?? PANEL_HEADER;
    return { folded, expanded: PANEL_HEADER + this.minBodyHeight, max: node?.max ?? 340 };
  }

  height(node) {
    const { folded, expanded, max } = this.bounds(node);
    const px = Math.min(node?.size?.px ?? this.defaultHeight, max);
    return px > folded && px >= expanded ? px : folded;
  }

  collapsed(node) {
    return this.height(node) === this.bounds(node).folded;
  }

  canExpand(node) {
    const { folded, expanded, max } = this.bounds(node);
    return max > folded && max >= expanded;
  }

  key() {
    return JSON.stringify(["sidebar.expanded-height", shared("layout") ?? "waystation", this.id]);
  }

  observe(node) {
    const px = this.height(node);
    if (!node || node.hidden) return px;
    // A settled snapshot ends deduplication, even when only render sees it.
    if (typeof node.size?.px !== "number" || node.size.px === px) this.correction = null;
    // Record committed layout snapshots in memory, even between timer polls.
    // Rendering must not write storage or issue a layout command.
    if (px > this.bounds(node).folded) this.pending.set(this.key(), px);
    return px;
  }

  persist() {
    for (const [key, px] of this.pending) {
      if (localStorage.getItem(key) !== String(px)) localStorage.setItem(key, String(px));
    }
    this.pending.clear();
  }

  resize(px) {
    run("layout.resize", { id: this.id, px });
  }

  sync(node) {
    if (!node || node.hidden) return;
    const px = this.observe(node);
    this.persist();
    // The divider commits its raw drag distance, not its clamped preview.
    // Snap slivers closed rather than remembering a height that can't fit a row.
    if (typeof node.size?.px === "number" && node.size.px !== px) {
      const correction = JSON.stringify([this.key(), node.size.px, px]);
      if (this.correction === correction) return;
      this.correction = correction;
      this.resize(px);
    }
  }

  toggle(node) {
    if (!node || node.hidden) return false;
    const { folded, expanded, max } = this.bounds(node);
    const px = this.observe(node);
    this.persist();
    if (px > folded) {
      this.resize(folded);
      return false;
    }
    if (!this.canExpand(node)) return false;
    const saved = Number(localStorage.getItem(this.key()));
    // Keep the preferred opening height when possible. The native folded
    // height need not match the actual header height.
    const fallback = Math.min(max, Math.max(expanded, folded + this.minBodyHeight, this.defaultHeight));
    this.resize(saved > folded && saved >= expanded && saved <= max ? saved : fallback);
    return true;
  }
}

export function toggleSidebar() {
  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  if (!sidebar) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
  if (sidebar.hidden || !expanded(width)) {
    rememberWidth(root, sidebar);
    const remembered = shared(sidebarWidthKey());
    resizeSidebar(expanded(width) ? width : expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    if (sidebar.hidden) showSidebar();
    return;
  }
  setShared(sidebarWidthKey(), width);
  if (sidebarMode() === "hide") hideSidebar();
  else resizeSidebar(railWidth());
}
