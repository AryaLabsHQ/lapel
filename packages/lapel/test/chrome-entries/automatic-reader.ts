import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Ref, Schema } from "effect"
import { automatic } from "./resources.ts"

export const Reader = Chrome.ContentScript("PageReader", {
  ...automatic,
  entry: "./automatic-reader.ts",
  actions: {
    SetReading: Action.make({
      payload: Schema.Struct({ read: Schema.Boolean }),
      success: Schema.Boolean,
    }),
    Current: Action.make({ success: Schema.Boolean }),
    Pause: Action.make({ error: Schema.Literal("Offline") }),
  },
})

export const Capture = Chrome.Worker("Recorder", {
  entry: "./automatic-worker.ts",
  actions: { Pause: Action.make({ from: [Reader], error: Schema.Literal("Offline") }) },
})

export default Reader.implement({
  uses: { pause: Capture.Pause },
  run: ({ pause }) =>
    Effect.gen(function* () {
      const reading = yield* Ref.make(true)
      return {
        SetReading: ({ read }) => Ref.getAndSet(reading, read),
        Current: () => Ref.get(reading),
        Pause: () => pause().pipe(Effect.mapError(() => "Offline" as const)),
      }
    }),
})
