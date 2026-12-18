import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, exec, home, notify, props, theme } from "herdr";

function reportOpenFailure(label, body) {
  const title = `Could not open Wick: ${label}`;
  console.warn(`[Wick Reader] ${title}. ${body}`);
  notify({ title, body, level: "error" });
}

function openEdition(cx, label, target) {
  if (checking()) return;
  const overlay = props()?.overlay;
  cx.spawn(async () => {
    let result;
    try {
      result = await exec("/usr/bin/xdg-open", [`${home()}/.local/share/wick/${target}`]);
    } catch {
      reportOpenFailure(label, "The desktop opener could not start or did not respond.");
      return;
    }
    if (result.code !== 0) {
      reportOpenFailure(label, result.code === 2
        ? "This item has not been published locally."
        : `The desktop opener exited with code ${result.code}.`);
      return;
    }
    if (overlay) closeOverlay(overlay);
  });
}

export default class WickReader extends View {
  render() {
    const t = theme();
    const button = (id, label, target, primary) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8)
        .border_1().border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .cursor_pointer().hover((s) => s.opacity(0.88))
        .on_click((_event, cx) => openEdition(cx, label, target))
        .child(label);

    return v_flex().size_full().p(18).gap(12).rounded(8).bg(t.popover)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("Wick Magazine"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().flex_1().text_size(13).text_color(t.muted)
        .child("Read in your browser or browse past editions."))
      .child(h_flex().justify_end().gap(8).text_size(12)
        .child(button("wick-archive", "Archive", "editions", false))
        .child(button("wick-latest", "Read latest", "latest.html", true)));
  }
}
