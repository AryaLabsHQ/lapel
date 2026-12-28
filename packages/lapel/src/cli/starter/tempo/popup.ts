import "@ui-sdk/web/button"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Panel, Preferences, Speed, speeds } from "./resources.ts"

const Message = UiSchema.TaggedEnum({
  Refresh: {},
  Choose: { wpm: Speed },
  Ready: { wpm: Speed },
  Failed: {},
})
const result = {
  onSuccess: (wpm: typeof Speed.Type) => Message.Ready({ wpm }),
  onFailure: () => Message.Failed(),
}
export const commands = Panel.commands(
  Message,
  {
    Load: {
      uses: { read: Preferences.Read },
      run: ({ read }) => read().pipe(Effect.match(result)),
    },
    Save: {
      args: { wpm: Speed },
      uses: { save: Preferences.Save },
      run: ({ save }, { wpm }) => save(wpm).pipe(Effect.match(result)),
    },
  },
  { onDefect: () => Message.Failed() },
)

const Button = Html.customElement({ tag: "ui-button" })
const component = Html.component({
  name: "Tempo",
  message: Message,
  model: Schema.Struct({ wpm: Schema.NullOr(Speed), busy: Schema.Boolean }),
}).make({
  init: ($) => $.set({ wpm: null, busy: true }).run(commands.Load.make()),
  update: {
    Refresh: ($) => ($.model.busy ? $.model : $.evolve({ busy: true }).run(commands.Load.make())),
    Choose: ($, { wpm }) =>
      $.model.busy || $.model.wpm === wpm
        ? $.model
        : $.evolve({ busy: true }).run(commands.Save.make({ wpm })),
    Ready: ($, { wpm }) => $.set({ wpm, busy: false }),
    Failed: ($) => $.set({ wpm: null, busy: false }),
  },
  view: (h, { wpm, busy }) => {
    const control = () => Button(h).attr("focusable-when-disabled", "").disabled(busy)
    return h.main(
      h.header(
        h.h1("Tempo"),
        control().children(h.button.on("click", Message.Refresh()).children("Refresh")),
      ),
      h.h2("Reading pace"),
      h.div.class("scale").children(
        ...speeds.map((speed) =>
          control().children(
            h.button
              .attrs({
                "aria-pressed": wpm === speed ? "true" : "false",
                "aria-label": `${speed} words per minute`,
              })
              .on("click", Message.Choose({ wpm: speed }))
              .children(String(speed)),
          ),
        ),
      ),
      h.p("Words per minute"),
      h.footer
        .attr("role", "status")
        .children(
          busy
            ? "Checking pace…"
            : wpm
              ? `900 words in ${Math.ceil(900 / wpm)} min`
              : "Couldn’t confirm pace. Refresh to check.",
        ),
    )
  },
})

export default Panel.implement({ commands, component })
