import * as Chrome from "@lapeljs/core/chrome"
import { Context, Effect, FiberSet, Layer } from "effect"
import { Draft, History, Notes } from "./resources.ts"

class Background extends Context.Service<
  Background,
  { readonly fork: (task: Effect.Effect<void>) => Effect.Effect<void> }
>()("Background") {
  static readonly layer = Layer.effect(
    Background,
    Effect.gen(function* () {
      const run = yield* FiberSet.makeRuntime()
      return Background.of({ fork: (task) => Effect.sync(() => void run(task)) })
    }),
  )
}

export default Notes.implement({
  layer: Background.layer,
  events: { Wake: { source: Chrome.Navigation.committed, uses: {}, run: () => Effect.void } },
  actions: {
    Save: {
      uses: { write: Draft.write, read: History.read, count: History.write },
      run: ({ write, read, count }, value) =>
        Effect.gen(function* () {
          yield* write(value)
          const { privateSaves } = yield* read()
          const saves = privateSaves._tag === "Present" ? privateSaves.value : 0
          yield* count({ privateSaves: saves + 1 })
        }).pipe(Effect.mapError(() => "NotSaved" as const)),
    },
    SaveLater: {
      uses: { write: Draft.write },
      run: ({ write }, value) =>
        Effect.gen(function* () {
          const { fork } = yield* Background
          yield* fork(Effect.sleep("30 seconds").pipe(Effect.andThen(write(value)), Effect.ignore))
        }),
    },
    Online: { uses: {}, run: () => Effect.sync(() => navigator.onLine) },
    Read: {
      uses: { read: Draft.read },
      run: ({ read }) =>
        read().pipe(
          Effect.mapError(({ reason }) =>
            reason === "Missing" ? "Empty" : reason === "ReadFailed" ? "Unavailable" : "Damaged",
          ),
        ),
    },
  },
})
