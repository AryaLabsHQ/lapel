import { Effect } from "effect"
import { Background, commands } from "./shared.ts"

export default Background.implement(
  Effect.sync(() => {
    Reflect.set(globalThis, "ready", commands.Read.make().name)
  }),
)
