// Living Studio sidebar header (Slice 1).
//
// Composition only: this mod draws the branded header in its own layout
// block above the shipped `sheet-side` search/toggle row. It does not
// replace any shipped mod, and it owns no interaction: search, sidebar
// collapse, Spaces, Agents, and the footer all stay in the shipped mods.
//
// The sidebar-width threshold below mirrors the shipped sheet-side mod
// (narrower than 160px draws the compact rail). Layout/mod source derived
// from Herdr's shipped `main` layout and `sheet-side` patterns is covered
// by the Apache-2.0 attribution notice in herdr/README.md.

import { View, div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { layout, theme, window } from "herdr";

const MARK = "mods/living-studio-chrome/approved-a5.svg";
const DISPLAY_FONT = "IM FELL English SC";
const UI_FONT = "Source Sans 3";
const SIDEBAR_ID = "sidebar";
const DEFAULT_SIDEBAR_WIDTH = 268;
const EXPANDED_MIN = 160;

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export default class LivingStudioChrome extends View {
  render() {
    const t = theme();
    const width = findNode(layout(), SIDEBAR_ID)?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = width < EXPANDED_MIN;
    const w = window();
    // macOS traffic lights sit over the layout's top-left corner; leave
    // them the top strip instead of drawing the mark under them.
    const hasLights = w?.platform === "macos" && !w.fullscreen && w.titlebar === "none";

    if (narrow) {
      return h_flex().id("living-studio-chrome").size_full().items_center().justify_center()
        .when(hasLights, el => el.pt(30))
        .border_b(1).border_color(t.border)
        .child(h_flex().flex_none().tooltip("The Living Studio")
          .child(image(MARK).size(32).rounded(7).flex_none()));
    }

    return h_flex().id("living-studio-chrome").size_full().items_center().px(12).gap(10)
      .when(hasLights, el => el.pt(30))
      .border_b(1).border_color(t.border)
      .child(image(MARK).size(36).rounded(7).flex_none())
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().font_family(DISPLAY_FONT).text_size(20).line_height("23px")
          .text_color(t.foreground).child("The Living Studio"))
        .child(div().truncate().font_family(UI_FONT).text_size(12.5).line_height("16px")
          .text_color(t.muted).child("Assume the Possible")));
  }
}
