import { Effect, Schema, Stream } from "effect"
import { Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { NewTab, Note } from "./resources.ts"

const M = UiSchema.TaggedEnum({
  ChangedNote: { state: Note.State },
  FailedNote: { reason: Schema.String },
  Clicked: { choice: Schema.Literals(["mine", "theirs", "both", "retry"]) },
  Settled: {},
})

const commands = NewTab.commands(
  M,
  {
    Choose: {
      uses: { note: Note.session },
      args: { choice: Schema.Literals(["mine", "theirs", "both", "retry"]) },
      run: ({ note }, { choice }) =>
        Effect.as(
          choice === "retry"
            ? note.retry()
            : note.resolve(choice === "both" ? (mine, theirs) => `${theirs}\n${mine}` : choice),
          M.Settled(),
        ),
    },
  },
  {
    onDefect: () => M.FailedNote({ reason: "Defect" }),
    services: { Note: Note.editor },
    subscriptions: {
      Follow: {
        uses: { note: Note.session },
        stream: ({ note }) =>
          note
            .open({
              initial: "Welcome",
              writeInitial: true,
              isEmpty: (stored) => stored === "",
              merge: (stored, recovered) => `${stored}\n${recovered}`,
            })
            .pipe(
              Stream.map((state) => M.ChangedNote({ state })),
              Stream.catch(({ reason }) => Stream.succeed(M.FailedNote({ reason }))),
            ),
      },
    },
  },
)

/** A plain text editor that owns its element, as a rich text editor does. */
export const Editor = Mount.make(
  "Editor",
  { args: { content: Schema.String } },
  (area: HTMLTextAreaElement, { content }) =>
    Effect.gen(function* () {
      const note = yield* commands.Note
      area.value = content
      // Lets a browser test change storage after rendering and before attaching.
      if (location.hash === "#late") yield* Effect.sleep("500 millis")
      const { edit } = yield* note.attach({
        content,
        replace: (content) => {
          area.value = content
          return true
        },
      })
      const report = () => Effect.runSync(edit(area.value))
      area.addEventListener("input", report)
      yield* Effect.addFinalizer(() => Effect.sync(() => area.removeEventListener("input", report)))
      return Component.noop
    }),
)

const component = Html.component({
  name: "Note",
  model: Schema.Struct({
    opened: Schema.NullOr(Schema.String),
    state: Schema.NullOr(Note.State),
    failure: Schema.NullOr(Schema.String),
  }),
  message: M,
}).make({
  init: () => ({ opened: null, state: null, failure: null }),
  update: {
    ChangedNote: ($, { state }) => $.evolve({ state, opened: (opened) => opened ?? state.content }),
    FailedNote: ($, { reason }) => $.evolve({ failure: reason }),
    Clicked: ($, { choice }) => $.run(commands.Choose.make({ choice })),
    Settled: ($) => $.model,
  },
  view: (h, { opened, state, failure }) =>
    h.main.children(
      h.output.id("state").children(failure ?? state?._tag ?? "Loading"),
      h.output.id("recoverable").children(String(state?.recoverable)),
      h.output
        .id("limit")
        .children(state?._tag === "Failed" ? (state.failure.limit ?? "none") : ""),
      ...(["mine", "theirs", "both", "retry"] as const).map((choice) =>
        h.button.id(choice).on("click", M.Clicked({ choice })).children(choice),
      ),
      opened !== null && h.textarea.onMount(Editor({ content: opened })),
    ),
  subscriptions: () => [commands.Follow],
})

export default NewTab.implement({ component, commands, prepare: [Note.session] })
