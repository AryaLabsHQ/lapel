import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

export const Panel = Chrome.Popup("Panel", {
  title: "Notebook",
  entry: import.meta.url,
  styles: ["./popup.css"],
})
const Notes = Chrome.Storage.record("Notes", {
  area: "local",
  fields: { note: Schema.String },
})
const Message = UiSchema.TaggedEnum({ Save: {}, Saved: {}, Failed: {} })
export const Commands = Panel.commands(
  Message,
  {
    Save: {
      uses: { write: Notes.write },
      run: ({ write }) =>
        write({ note: "PRIVATE_BODY" }).pipe(Effect.orDie, Effect.as(Message.Saved())),
    },
  },
  { onDefect: () => Message.Failed() },
)

const component = Html.component({ name: "Notebook", message: Message, model: Schema.String }).make(
  {
    init: () => "PRIVATE_DRAFT",
    update: {
      Save: ($) => $.run(Commands.Save.make()),
      Saved: () => "PRIVATE_SAVED",
      Failed: () => "PRIVATE_FAILED",
    },
    view: (h, status) =>
      h.div(
        h.p.class(status === "PRIVATE_SAVED" ? "saved" : "draft").children(status),
        h.button.on("click", Message.Save()).children("PRIVATE_SAVE"),
      ),
  },
)

export default Panel.implement({ commands: Commands, component })
