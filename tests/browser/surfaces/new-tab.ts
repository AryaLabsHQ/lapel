import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { NewTab, Notes, Settings, Theme } from "./resources.ts"

const Message = UiSchema.TaggedEnum({
  Loaded: { note: Schema.String, theme: Theme },
  Followed: { theme: Theme },
  Typed: { note: Schema.String },
  Toggled: {},
  Saved: {},
  Failed: {},
})

const Commands = NewTab.commands(
  Message,
  {
    Load: {
      uses: { notes: Notes.read, settings: Settings.read },
      run: ({ notes, settings }) =>
        Effect.all([notes(), settings()]).pipe(
          Effect.match({
            onSuccess: ([{ note }, { theme }]) =>
              Message.Loaded({
                note: note._tag === "Present" ? note.value : "",
                theme: theme._tag === "Present" ? theme.value : "dark",
              }),
            onFailure: () => Message.Failed(),
          }),
        ),
    },
    SaveNote: {
      uses: { save: Notes.write },
      args: { note: Schema.String },
      mode: "queue",
      run: ({ save }, { note }) =>
        save({ note }).pipe(
          Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
        ),
    },
    SaveTheme: {
      uses: { save: Settings.write },
      args: { theme: Theme },
      run: ({ save }, { theme }) =>
        save({ theme }).pipe(
          Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
        ),
    },
  },
  {
    onDefect: () => Message.Failed(),
    subscriptions: {
      FollowTheme: {
        uses: { changes: Settings.changes },
        stream: ({ changes }) =>
          changes.pipe(
            Stream.flatMap(({ theme }) =>
              theme?._tag === "Present"
                ? Stream.succeed(Message.Followed({ theme: theme.value }))
                : Stream.empty,
            ),
          ),
      },
    },
  },
)

const Page = Html.component({
  name: "NewTab",
  model: Schema.Struct({ note: Schema.String, theme: Theme, status: Schema.String }),
  message: Message,
}).make({
  init: ($) => $.set({ note: "", theme: "dark", status: "loading" }).run(Commands.Load.make()),
  update: {
    Loaded: ($, { note, theme }) => $.evolve({ note, theme, status: "ready" }),
    Followed: ($, { theme }) => $.evolve({ theme }),
    Typed: ($, { note }) => $.evolve({ note }).run(Commands.SaveNote.make({ note })),
    Toggled: ($) => {
      const theme = $.model.theme === "dark" ? "light" : "dark"
      return $.evolve({ theme }).run(Commands.SaveTheme.make({ theme }))
    },
    Saved: ($) => $.evolve({ status: "saved" }),
    Failed: ($) => $.evolve({ status: "failed" }),
  },
  view: (h, model) =>
    h.main.children(
      h.textarea
        .attr("aria-label", "Note")
        .value(model.note)
        .on("input", ({ value }) => Message.Typed({ note: value })),
      h.button.on("click", Message.Toggled()).children("Theme"),
      h.output.id("theme").children(model.theme),
      h.output.id("status").children(model.status),
    ),
  subscriptions: () => [Commands.FollowTheme],
})

export default NewTab.implement({ component: Page, commands: Commands })
