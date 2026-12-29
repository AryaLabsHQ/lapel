import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import Keys from "./keys.ts"
import { count } from "./mark.ts"
import { Lens } from "./resources.ts"

if (globalThis.document) count("lensModule")

export default Lens.implement({
  uses: { keys: Chrome.activated(Keys), context: Chrome.context },
  run: ({ keys, context }) =>
    Effect.gen(function* () {
      const marks = document.documentElement.dataset
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          marks.lens = "closed"
        }),
      )
      marks.lens = context.active() ? "open" : "inactive"
      keys.follow((event) => {
        marks.lensKeys = `${marks.lensKeys ?? ""} ${event.type}:${event.code}`.trim()
        event.stopImmediatePropagation()
      })
    }),
})
