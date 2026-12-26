import { Effect, Schema } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { Action } from "../../src/index.ts"

class AlreadyRead extends Schema.TaggedError<AlreadyRead>()("AlreadyRead", {
  index: Schema.NumberFromString,
}) {}

const result = { success: Schema.NumberFromString, error: AlreadyRead }
export const Page = Chrome.ContentScript("Article", {
  entry: "./methods.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    Read: Action.make({ ...result, payload: Schema.NumberFromString }),
    Next: Action.make(result),
    Unused: Action.make({ error: Chrome.ClipboardError }),
  },
})

export default Page.implement({
  Read: {
    uses: { doc: Chrome.document },
    run: ({ doc }, index) =>
      Effect.gen(function* () {
        if (doc.title) return yield* new AlreadyRead({ index })
        doc.title = "read"
        return index
      }),
  },
  Next: {
    uses: { read: Page.Read },
    run: ({ read }) =>
      read(4).pipe(
        Effect.map((index) => index + 1),
        Effect.mapError(({ index }) => new AlreadyRead({ index: index + 2 })),
      ),
  },
  Unused: {
    uses: { copy: Chrome.Clipboard.write },
    run: ({ copy }) => copy("unused"),
  },
})
