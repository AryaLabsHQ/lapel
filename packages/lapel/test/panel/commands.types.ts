import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Panel } from "./fixture.ts"

const Message = UiSchema.TaggedEnum({ Saved: {}, Failed: {} })
const onDefect = () => Message.Failed()
const store = Chrome.Storage("flag", { version: 1, schema: Schema.Boolean })
const commands = Panel.commands(
  Message,
  {
    Save: {
      args: { flag: Schema.Boolean },
      uses: { save: store.write },
      run: ({ save }, { flag }) =>
        save(flag).pipe(
          Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
        ),
    },
  },
  { onDefect },
)
commands.Save.make({ flag: true })
// @ts-expect-error The named command must have its declared args.
commands.Save.make()
// @ts-expect-error The decoded flag is boolean.
commands.Save.make({ flag: "true" })
// @ts-expect-error A misspelled command has no service.
commands.Missing.make()

Panel.commands(
  Message,
  {
    Save: {
      uses: { save: store.write },
      // @ts-expect-error Handle the StorageError before returning a message.
      run: ({ save }) => save(false).pipe(Effect.as(Message.Saved())),
    },
  },
  { onDefect },
)
Panel.commands(
  Message,
  {
    Read: {
      uses: {},
      // @ts-expect-error The command must return a message of this panel.
      run: () => Effect.succeed({ _tag: "Other" } as const),
    },
  },
  { onDefect },
)
// @ts-expect-error Command defects require a message mapping.
Panel.commands(Message, { Read: { uses: {}, run: () => Effect.never } })
// Without commands there is no defect to report.
Panel.commands(Message, {})
Panel.commands(Message)

const Other = Chrome.Popup("Other", { title: "Other", entry: import.meta.url })
const view = Html.component({
  name: "Save",
  message: Message,
  model: Schema.Struct({}),
}).make({
  init: ($) => $.set({}).run(commands.Save.make({ flag: true })),
  update: ($) => $.model,
  view: (h) => h.p("Title"),
})
Panel.implement({ component: view, commands })
// @ts-expect-error Command services belong to their popup declaration.
Other.implement({ component: view, commands })
const empty = Panel.commands(Message, {}, { onDefect })
// @ts-expect-error No services declared.
empty.Save.make()
// @ts-expect-error The command Layer must cover the component's requirements.
Panel.implement({ component: view, commands: empty })
Panel.commands(
  Message,
  {
    Read: {
      // @ts-expect-error A popup command cannot read a content-only document directly.
      uses: { doc: Chrome.document },
      run: () => Effect.succeed(Message.Saved()),
    },
  },
  { onDefect },
)

const changes = { uses: { changes: store.changes }, stream: () => Stream.succeed(Message.Saved()) }
const following = Panel.commands(Message, {}, { onDefect, subscriptions: { Follow: changes } })
following.Follow.toString()
// @ts-expect-error A misspelled subscription has no service.
following.Missing.toString()
Panel.commands(
  Message,
  {},
  {
    onDefect,
    subscriptions: {
      Follow: {
        uses: { changes: store.changes },
        stream: ({ changes }) =>
          changes.pipe(
            Stream.map((field) => (field._tag === "Present" ? Message.Saved() : Message.Failed())),
          ),
      },
    },
  },
)
Panel.commands(
  Message,
  {},
  {
    onDefect,
    subscriptions: {
      Follow: {
        uses: {},
        // @ts-expect-error A subscription must produce this panel's messages.
        stream: () => Stream.succeed({ _tag: "Other" } as const),
      },
    },
  },
)
Panel.commands(
  Message,
  {},
  {
    onDefect,
    subscriptions: {
      Follow: {
        uses: {},
        // @ts-expect-error Stream failures must be handled before they reach the component.
        stream: () => Stream.fail("offline"),
      },
    },
  },
)
Panel.commands(
  Message,
  {},
  {
    onDefect,
    subscriptions: {
      Follow: {
        // @ts-expect-error A popup cannot follow a content-only document directly.
        uses: { doc: Chrome.document },
        stream: () => Stream.empty,
      },
    },
  },
)
// @ts-expect-error Subscription defects require a message mapping.
Panel.commands(Message, {}, { subscriptions: { Follow: changes } })
