import { Effect } from "effect"
import * as Binding from "../../src/binding.ts"
import { legacyScript } from "../../src/chrome/script.ts"

const Page = legacyScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
})

const write = Binding.define("test.write", {
  permissions: ["storage"],
  run: () => Effect.die(new Error("Planning ran a handler")),
})

export const Save = Page.action(
  "Save",
  {},
  Effect.gen(function* () {
    const store = yield* write
    return () => store()
  }),
)

export const Bad = Page.action(
  "Bad",
  {},
  Effect.gen(function* () {
    const store = yield* write
    yield* store()
    return () => Effect.void
  }),
)

export const Ambiguous = Page.action(
  "Alias",
  {},
  Effect.succeed(() => Effect.void),
)
export { Ambiguous as AnotherName }

export const PrivateAction = () =>
  Page.action(
    "Private",
    {},
    Effect.succeed(() => Effect.void),
  )
