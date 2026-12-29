import { Effect } from "effect"
import { tokens } from "./grammar.ts"
import { Highlighter, TooLong } from "./resources.ts"

const limit = 1_000_000
let interruptions = 0

export default Highlighter.implement({
  highlight: ({ code }) =>
    code.length > limit ? Effect.fail(TooLong.make({ limit })) : Effect.sync(() => tokens(code)),
  wait: () =>
    Effect.never.pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          interruptions++
        }),
      ),
    ),
  interruptions: () => Effect.sync(() => interruptions),
  fail: (how) =>
    how === "die"
      ? Effect.die(new Error("private detail"))
      : Effect.suspend(() => {
          // Outside the handler, so only the worker itself can report it.
          setTimeout(() => {
            throw new Error("The worker crashed")
          })
          return Effect.never
        }),
})
