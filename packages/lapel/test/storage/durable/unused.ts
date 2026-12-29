import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { SettingsStore } from "./resources.ts"

/** Prepares a read that none of its commands make. */
export const Unused = Browser.Popup("Unused", { title: "Unused", entry: "./unused.ts" })

const Message = UiSchema.TaggedEnum({ Save: {}, Done: {} })
export const commands = Unused.commands(
  Message,
  {
    Save: {
      uses: { write: SettingsStore.write },
      run: ({ write }) =>
        Effect.match(write({ size: 2 }), {
          onSuccess: () => Message.Done(),
          onFailure: () => Message.Done(),
        }),
    },
  },
  { onDefect: () => Message.Done() },
)
export const component = Html.component({
  name: "Unused",
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: () => ({}),
  update: { Save: ($) => $.run(commands.Save.make()), Done: ($) => $.model },
  view: (h) => h.button.on("click", Message.Save()).children("Save"),
})

export default Unused.implement({ component, commands, prepare: [SettingsStore.read] })
