import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import Clicks from "./click.ts"
import { count } from "./mark.ts"
import { Reader, Visits } from "./resources.ts"

if (globalThis.document) count("readerModule")

export default Reader.implement({
  uses: { clicks: Chrome.activated(Clicks), save: Visits.write },
  run: ({ clicks, save }) =>
    Effect.gen(function* () {
      const marks = document.documentElement.dataset
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          marks.reader = "closed"
        }),
      )
      marks.reader = "open"
      clicks.follow((label) => {
        marks.seen = `${marks.seen ?? ""} ${label}`.trim()
      })
      yield* Effect.forkScoped(
        save({ opened: 1 }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              marks.saved = "yes"
            }),
          ),
          Effect.catch(() => Effect.logError("Could not save the visit")),
        ),
      )
    }),
})
