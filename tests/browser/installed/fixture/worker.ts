import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema } from "effect"
import { Capture } from "./resources.ts"

const Queue = Chrome.Storage.record("Queue", {
  area: "local",
  fields: {
    paused: Schema.Boolean,
    privateQueue: Schema.Array(Schema.String),
    woke: Schema.Boolean,
  },
})

export default Capture.implement({
  actions: {
    Add: {
      uses: { read: Queue.read, write: Queue.write },
      run: ({ read, write }, value) =>
        Effect.gen(function* () {
          const { paused, privateQueue } = yield* read().pipe(Effect.orDie)
          if (paused._tag !== "Present" || privateQueue._tag !== "Present")
            return yield* Effect.die("Missing queue state")
          const items = privateQueue.value
          if (paused.value) return items.length
          if (items.includes(value)) return yield* Effect.fail("PRIVATE_DUPLICATE" as const)
          yield* write({ privateQueue: [...items, value] }).pipe(Effect.orDie)
          return items.length + 1
        }),
    },
    Resume: {
      uses: { read: Queue.read, write: Queue.write },
      run: ({ read, write }) =>
        Effect.gen(function* () {
          const { paused } = yield* read().pipe(Effect.orDie)
          if (paused._tag !== "Present") return yield* Effect.fail("PRIVATE_NO_QUEUE")
          yield* write({ paused: false }).pipe(Effect.orDie)
          return true
        }),
    },
  },
  events: {
    Wake: {
      source: Chrome.Navigation.committed,
      uses: { write: Queue.write },
      run: ({ write }, event) =>
        event.url === "https://collector.test/neutral"
          ? write({ woke: true }).pipe(Effect.orDie)
          : Effect.void,
    },
  },
})
