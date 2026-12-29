import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Highlighter, Panel } from "./resources.ts"

const Exporter = Browser.lazy("Exporter", () => import("./exporter.ts"))
const Message = UiSchema.TaggedEnum({ Checked: { result: Schema.String } })

const commands = Panel.commands(
  Message,
  {
    Check: {
      uses: { highlight: Highlighter.highlight, fail: Highlighter.fail },
      run: ({ highlight, fail }) =>
        Effect.gen(function* () {
          const first = yield* highlight({ code: "const a" })
          const crash = yield* Effect.orDie(Effect.flip(fail("crash")))
          const next = yield* highlight({ code: 'const a = "b"' })
          const { exportNote } = yield* Exporter
          const exported = yield* exportNote("two words", () => Effect.void)
          return [first.length, crash._tag, next.length, exported].join(", ")
        }).pipe(
          Effect.match({
            onSuccess: (result) => Message.Checked({ result }),
            onFailure: ({ _tag }) => Message.Checked({ result: _tag }),
          }),
        ),
    },
  },
  { onDefect: () => Message.Checked({ result: "defect" }) },
)
const component = Html.component({ name: "Check", model: Schema.String, message: Message }).make({
  init: ($) => $.set("checking").run(commands.Check.make()),
  update: { Checked: (_, { result }) => result },
  view: (h, result) => h.output.id("result").children(result),
})

export default Panel.implement({ component, commands })
