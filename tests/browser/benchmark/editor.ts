import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Editor, Notes } from "./resources.ts"

const Message = UiSchema.TaggedEnum({
  Loaded: { paragraphs: Schema.Array(Schema.String) },
  Failed: {},
})

const Commands = Editor.commands(
  Message,
  {
    Load: {
      uses: { notes: Notes.read },
      run: ({ notes }) =>
        notes().pipe(
          Effect.match({
            onSuccess: ({ paragraphs }) =>
              Message.Loaded({
                paragraphs: paragraphs._tag === "Present" ? paragraphs.value : [],
              }),
            onFailure: () => Message.Failed(),
          }),
        ),
    },
  },
  { onDefect: () => Message.Failed() },
)

const Page = Html.component({
  name: "Editor",
  model: Schema.NullOr(Schema.Array(Schema.String)),
  message: Message,
}).make({
  init: ($) => $.set(null).run(Commands.Load.make()),
  update: {
    Loaded: (_, { paragraphs }) => paragraphs,
    Failed: () => [],
  },
  view: (h, paragraphs) =>
    h.main.children(
      h.h1("Notes"),
      ...(paragraphs
        ? [
            h.div
              .id("editor")
              .attr("contenteditable", "true")
              .attr("autofocus", "")
              .children(...paragraphs.map((text) => h.p(text))),
          ]
        : []),
    ),
})

export default Editor.implement({ component: Page, commands: Commands })
