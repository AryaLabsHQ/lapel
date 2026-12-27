import * as Browser from "@lapeljs/core/browser"
import { Effect, Schedule, Schema } from "effect"

const Preferences = Browser.Storage.record("Preferences", {
  area: "local",
  fields: { paused: Schema.Boolean },
})

Effect.gen(function* () {
  const read = yield* Preferences.read
  const write = yield* Preferences.write
  const cell = yield* Browser.Storage.persistent({
    cold: { paused: true },
    read: read().pipe(
      Effect.map(({ paused }) => ({
        paused: paused._tag === "Present" ? paused.value : paused._tag === "Malformed",
      })),
    ),
    write: (state) => write(state).pipe(Effect.mapError((error) => error.reason)),
    retryIdempotentWrite: {
      schedule: Schedule.recurs(1),
      while: (reason) => reason === "WriteFailed",
    },
  })
  const restore: Effect.Effect<void, Browser.StorageError> = cell.restore
  const save: Effect.Effect<boolean, Browser.StorageError["reason"]> = cell.save({ paused: true })
  yield* restore
  yield* save
  // @ts-expect-error The application must change the record through the cell.
  cell.current().paused = false
  // @ts-expect-error Edits only touch decoded fields.
  cell.change({ paused: "yes" })
  // @ts-expect-error A save cannot stage undeclared fields.
  yield* cell.save({ other: true })
})
