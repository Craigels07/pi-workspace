// The live call panel in Herdr. Draws nothing while no call is on.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, home, readTextFile, theme, watchFolder } from "herdr";
import { act, listen, view } from "./state.js";

export default class PiVoice extends View {
  init(_props, cx) {
    this.state = null;
    this.link = null;
    if (checking()) return;
    const folder = `${home()}/.local/state/pi-workspace/voice/run`;
    cx.spawn((cx) =>
      listen(folder, { fetch, readTextFile, watchFolder, sleep: (ms) => cx.sleep(ms) }, (state, link) => {
        this.state = state;
        this.link = link;
        cx.notify();
      }),
    );
  }

  buttons(list, colors) {
    return h_flex().gap(6).flex_wrap().children(
      list.map(({ label, action }) =>
        div().id(label).px(10).py(5).rounded(6).bg(colors.raised).cursor_pointer().hover((style) => style.bg(colors.hover))
          .on_click((_event, cx) => {
            const link = this.link;
            if (link) cx.spawn(() => act(link, fetch, action).catch(() => {})); // a bridge that is gone shows by itself
          })
          .child(label)),
    );
  }

  render() {
    const seen = view(this.state);
    // Herdr's guide says "render nothing to hide it", but Herdr refuses null here. An empty element is the nearest.
    if (!seen) return div();
    const colors = theme();
    const small = (text) => div().text_size(12).text_color(colors.muted).child(text);
    const panel = v_flex().w(330).px(14).py(8).gap(7).text_size(13).text_color(colors.foreground)
      .child(h_flex().gap(8).items_center()
        .child(div().text_color(seen.active ? colors.accent : colors.muted).child("●"))
        .child(div().font_semibold().child(seen.status))
        .child(div().flex_1())
        .child(small(seen.project)))
      .child(div().child(seen.pi));
    if (seen.result) panel.child(seen.finished ? div().p(8).rounded(6).border_1().border_color(colors.done).child(seen.result) : small(seen.result));
    if (seen.ask) {
      panel.child(v_flex().gap(6).p(8).rounded(6).border_1().border_color(colors.blocked)
        .child(div().font_semibold().child(seen.ask.title))
        .child(div().child(seen.ask.text))
        .children(seen.ask.note ? [div().font_semibold().child(seen.ask.note)] : [])
        .child(this.buttons(seen.ask.buttons, colors)));
    }
    return panel.child(this.buttons(seen.buttons, colors)).child(small(seen.screen)).child(small(seen.cost));
  }
}
