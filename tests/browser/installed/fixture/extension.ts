import { Extension } from "@lapeljs/core"
import { Effect } from "effect"
import { Capture, Panel, Reader } from "./resources.ts"

export default Extension.make(
  "Collector",
  { name: "Offline collector", version: "1" },
  Effect.gen(function* () {
    yield* Capture
    yield* Reader
    yield* Panel
  }),
)
