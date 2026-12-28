import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Notes, Panel } from "./resources.ts"

const Message = UiSchema.TaggedEnum({ Save: {}, Finished: { status: Schema.String } })
export const Commands = Panel.commands(
  Message,
  {
    Save: {
      uses: { save: Notes.Save },
      // Only the popup's wait ends here. The write may still have happened.
      run: ({ save }) =>
        save("PRIVATE_NOTE").pipe(
          Effect.as("PRIVATE_SAVED"),
          Effect.timeout("1 second"),
          Effect.catch((error) =>
            Effect.succeed(error === "NotSaved" ? "PRIVATE_FAILED" : "PRIVATE_UNKNOWN"),
          ),
          Effect.map((status) => Message.Finished({ status })),
        ),
    },
  },
  { onDefect: () => Message.Finished({ status: "PRIVATE_DEFECT" }) },
)

const component = Html.component({ name: "Notebook", message: Message, model: Schema.String }).make(
  {
    init: () => "PRIVATE_DRAFT",
    update: {
      Save: ($) => $.set("PRIVATE_SAVING").run(Commands.Save.make()),
      Finished: (_, { status }) => status,
    },
    view: (h, status) =>
      h.div(h.p.children(status), h.button.on("click", Message.Save()).children("PRIVATE_SAVE")),
  },
)

export default Panel.implement({ commands: Commands, component })
