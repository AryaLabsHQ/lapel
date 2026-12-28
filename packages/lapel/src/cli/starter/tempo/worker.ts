import * as Chrome from "@lapeljs/core/chrome"
import { Context, Effect, Layer } from "effect"
import { Preferences, Speed } from "./resources.ts"

const Local = Chrome.Storage.record("Local", { area: "local", fields: { wpm: Speed } })

class Pace extends Context.Service<
  Pace,
  {
    readonly read: () => Effect.Effect<typeof Speed.Type, "ReadFailed">
    readonly save: (wpm: typeof Speed.Type) => Effect.Effect<typeof Speed.Type, "SaveFailed">
  }
>()("Tempo/Pace") {}

export default Preferences.implement({
  uses: { read: Local.read, write: Local.write },
  layer: ({ read, write }) =>
    Layer.succeed(Pace, {
      read: () =>
        Effect.gen(function* () {
          const { wpm } = yield* read().pipe(Effect.mapError(() => "ReadFailed" as const))
          if (wpm._tag === "Malformed") return yield* Effect.fail("ReadFailed" as const)
          return wpm._tag === "Present" ? wpm.value : 240
        }),
      save: (wpm) =>
        write({ wpm }).pipe(
          Effect.as(wpm),
          Effect.mapError(() => "SaveFailed" as const),
        ),
    }),
  actions: {
    Read: Chrome.Worker.action(Pace, (pace) => pace.read),
    Save: Chrome.Worker.action(Pace, (pace) => pace.save),
  },
})
