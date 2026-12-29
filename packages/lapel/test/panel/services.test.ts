import { expect, test } from "bun:test"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { Effect, Schema } from "effect"
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Binding from "../../src/binding.ts"
import * as Chrome from "../../src/chrome/index.ts"
import { panelDefinition } from "../../src/chrome/panel.ts"

const page = Chrome.NewTab("Notes", { title: "Notes", entry: "./notes.ts" })
const Message = UiSchema.TaggedEnum({ Ready: {} })
const onDefect = () => Message.Ready()

const Editor = Object.assign(
  Binding.compose("Notes/editor", ["newtab"], {}, () => ({ open: Effect.succeed("open") })),
  { [Binding.mountable]: true as const },
)

const commands = page.commands(Message, {}, { onDefect, services: { Editor } })

const Attach = Mount.make("Attach", {}, (_: unknown) =>
  Effect.gen(function* () {
    const editor = yield* commands.Editor
    return yield* editor.open
  }),
)

test("a mount gets the binding through the page's table", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const component = Html.component({
          name: "Notes",
          model: Schema.String,
          message: Message,
        }).make({
          init: () => "",
          update: { Ready: ($) => $.model },
          view: (h) => h.div.onMount(Attach().pipe(Mount.map(() => Message.Ready()))),
        })
        const app = yield* BrowserTest.newTab(page.implement({ component, commands }), {
          bindings: [],
        })
        expect(app.play.root.model()).toBe("")
      }),
    ),
  ))

test("its bindings are planned under their own id", () => {
  const definition = panelDefinition(commands, "Notes/Editor")
  expect(definition?.service).toBe(true)
  expect(definition?.uses).toHaveProperty("Editor", Editor)
})

test("only a mountable binding with a free name is accepted", () => {
  const plain = Binding.compose("Notes/plain", ["newtab"], {}, () => ({}))
  expect(() =>
    // @ts-expect-error Other bindings go through commands.
    page.commands(Message, {}, { onDefect, services: { Editor: plain } }),
  ).toThrow("Invalid mount service: Notes/Editor")
  expect(() =>
    page.commands(
      Message,
      { Editor: { uses: {}, run: () => Effect.succeed(Message.Ready()) } },
      { onDefect, services: { Editor } },
    ),
  ).toThrow("Duplicate panel service: Notes/Editor")
  const popup = Chrome.Popup("Panel", { title: "Panel", entry: "./popup.ts" })
  // @ts-expect-error This editor is for new tabs.
  popup.commands(Message, {}, { onDefect, services: { Editor } })
})
